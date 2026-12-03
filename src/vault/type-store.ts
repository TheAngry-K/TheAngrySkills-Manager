import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { categoryIds, unclassified } from "./categories.js";
import { prepareGatewayDir } from "../gateway/registry.js";
import { lockFile } from "../gateway/lock.js";
import { folderNamePattern } from "./names.js";
import { unique } from "../gateway/owned-file.js";

/**
 * Where classifications that did not come from the skill itself or from the keyword rules are kept: a model's answer, or
 * the operator's override. One private file in the gateway folder, keyed by a hash of the skill's text, so a skill that has
 * not changed is never classified twice and a changed one is looked at again. Skill files are never touched.
 */
export const typesSchema = "theangryskills.skill-types.v1";
export const typesFileName = "types.json";

/** `vault` names the vault a model answer was made for (a hash of its root), so pruning never touches another vault's answers. */
export type TypeEntry = { category: string; source: "model" | "operator"; model: string | null; at: number; vault?: string };
export type TypeStore = Map<string, TypeEntry>;

/** Twice the vault's own cap, so answers for skills that changed or went away can wait to be pruned. */
export const storeCapacity = 4000;
/** The reader's limit, and the writer's: a store the writer publishes is always one the reader accepts. */
export const maxStoreBytes = 1024 * 1024;
/**
 * A store key is the hash of a skill's text (what a model answered about, which changes when the skill does) or, for an
 * operator override only, `folder:<vault folder>`: the operator's say-so about a skill outlives an update to it.
 */
const hashKeyPattern = /^[0-9a-f]{32}$/;
const validKey = (key: string) => hashKeyPattern.test(key) || (key.startsWith("folder:") && folderNamePattern.test(key.slice("folder:".length)));
export const overrideKey = (folder: string) => `folder:${folder}`;
export const isOverrideKey = (key: string) => key.startsWith("folder:");
const vaultPattern = /^[0-9a-f]{16}$/;
const allowed = new Set<string>([...categoryIds, unclassified]);

export const typesPath = (gatewayDir: string) => path.join(gatewayDir, typesFileName);

/** Strict: anything unexpected makes the whole file invalid rather than half trusted. */
export function parseStore(text: string): TypeStore {
  const row = JSON.parse(text) as { schema_version?: unknown; entries?: unknown };
  if (row.schema_version !== typesSchema || !row.entries || typeof row.entries !== "object" || Array.isArray(row.entries)) throw new Error("types_store_invalid");
  const pairs = Object.entries(row.entries as Record<string, unknown>);
  if (pairs.length > storeCapacity) throw new Error("types_store_invalid");
  const store: TypeStore = new Map();
  for (const [hash, value] of pairs) {
    const entry = value as Partial<TypeEntry> | null;
    if (!validKey(hash) || !entry || typeof entry !== "object") throw new Error("types_store_invalid");
    if (isOverrideKey(hash) && entry.source !== "operator") throw new Error("types_store_invalid"); // only the operator names a folder
    if (typeof entry.category !== "string" || !allowed.has(entry.category)) throw new Error("types_store_invalid");
    if (entry.source !== "model" && entry.source !== "operator") throw new Error("types_store_invalid");
    if (entry.model !== null && (typeof entry.model !== "string" || entry.model.length > 100)) throw new Error("types_store_invalid");
    if (typeof entry.at !== "number" || !Number.isFinite(entry.at)) throw new Error("types_store_invalid");
    if (entry.vault !== undefined && (typeof entry.vault !== "string" || !vaultPattern.test(entry.vault))) throw new Error("types_store_invalid");
    store.set(hash, { category: entry.category, source: entry.source, model: entry.model, at: entry.at, ...(entry.vault ? { vault: entry.vault } : {}) });
  }
  return store;
}

/** One entry per line, sorted: small, diffable, and the byte size is exactly what gets measured against the limit. */
export function serialize(store: TypeStore): string {
  const lines = [...store.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([hash, entry]) =>
    `${JSON.stringify(hash)}:${JSON.stringify({ category: entry.category, source: entry.source, model: entry.model, at: entry.at, ...(entry.vault ? { vault: entry.vault } : {}) })}`);
  return `{"schema_version":${JSON.stringify(typesSchema)},"entries":{${lines.length ? `\n${lines.join(",\n")}\n` : ""}}}\n`;
}

export const storeBytes = (store: TypeStore) => Buffer.byteLength(serialize(store));

/** The most one new answer can add to the file: the longest category, this model id, and the widest timestamp. */
export function worstEntryBytes(model: string): number {
  const longest = [...allowed].reduce((a, b) => (b.length > a.length ? b : a));
  const sample = new Map<string, TypeEntry>([["0".repeat(32), { category: longest, source: "model", model, at: Number.MAX_SAFE_INTEGER, vault: "0".repeat(16) }]]);
  return storeBytes(sample) - storeBytes(new Map()) + 2;
}

/**
 * What a file held when it was read: a digest of its bytes. Sizes, timestamps and inodes are deliberately not part of it: an
 * edit in place can keep the first two and a swapped-in file has a new inode, but either way different content has a
 * different digest, and a file with identical content has nothing in it that publishing over could lose.
 */
export type Identity = { digest: string };
export const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
export type Snapshot = { store: TypeStore; identity: Identity | null };

/** Reads the store with the identity of the file it came from; a missing file is an empty store with no identity. */
export async function readSnapshot(gatewayDir: string): Promise<Snapshot> {
  const handle = await fs.open(typesPath(gatewayDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return { store: new Map(), identity: null };
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > maxStoreBytes) throw new Error("types_store_untrusted");
    const text = await handle.readFile("utf8");
    return { store: parseStore(text), identity: { digest: digestOf(text) } };
  } finally {
    await handle.close();
  }
}

/** The identity of whatever is at the store path right now (null if nothing is), read the same way as readSnapshot. */
async function currentIdentity(gatewayDir: string): Promise<Identity | null | "unreadable"> {
  const handle = await fs.open(typesPath(gatewayDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : "unreadable" as const));
  if (handle === null || handle === "unreadable") return handle;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxStoreBytes) return "unreadable";
    return { digest: digestOf(await handle.readFile("utf8")) };
  } finally {
    await handle.close();
  }
}

/** Reads the store; a missing file is an empty store, a file that is not ours, not private or not valid is an error. */
export async function readStore(gatewayDir: string): Promise<TypeStore> {
  return (await readSnapshot(gatewayDir)).store;
}

/**
 * Takes the write lock for the store, or throws `types_store_locked`. Never taken over: a lock left by a crashed run is
 * reported with its path and removed by the operator, because guessing a lock is stale is how two writers end up both
 * believing they hold it. The returned function releases it, and only if it is still ours. Anything that edits the store
 * (an override command included) is expected to hold this lock; an editor that does not is caught by the identity check in
 * `writeStore`, which narrows the window to the moment between that check and the rename but cannot close it.
 */
export async function lockStore(gatewayDir: string): Promise<() => Promise<void>> {
  try {
    return (await lockFile(gatewayDir, "types.lock")).release;
  } catch (error) {
    if ((error as Error).message === "locked") throw Object.assign(new Error("types_store_locked"), { lock: (error as { lock?: string }).lock });
    throw error;
  }
}

export type RoomOptions = {
  /** What one more entry can add to the file, in bytes (see worstEntryBytes). */
  entryBytes: number;
  /** Whether a model answer may be dropped to make room: true only with proof its skill is gone from the vault it was made for. */
  droppable?: (hash: string, entry: TypeEntry) => boolean;
};

/**
 * Makes room for `extra` more entries within both limits, the entry count and the file size. Only a model answer that
 * `droppable` vouches for is ever dropped; an operator's override is never discarded to fit something else in. Throws
 * `types_store_full` when that is not enough.
 */
export function makeRoom(store: TypeStore, extra: number, options: RoomOptions): TypeStore {
  const fits = (candidate: TypeStore) => candidate.size + extra <= storeCapacity && storeBytes(candidate) + extra * options.entryBytes <= maxStoreBytes;
  if (fits(store)) return store;
  const kept: TypeStore = new Map();
  for (const [hash, entry] of store) if (!(entry.source === "model" && options.droppable?.(hash, entry))) kept.set(hash, entry);
  if (!fits(kept)) throw new Error("types_store_full");
  return kept;
}

/**
 * Sets (a category) or clears (null) operator overrides, keyed by `folder:<name>`, on whatever is on disk NOW, publishing
 * only if the file is unchanged since it was read and merging again if not. `writeStore` refuses a store over either limit, so
 * they either fit or this throws `types_store_full`; nothing is ever dropped to make room for them.
 */
export async function saveOperatorOverrides(gatewayDir: string, changes: ReadonlyMap<string, string | null>): Promise<TypeStore> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const snapshot = await readSnapshot(gatewayDir);
    const next: TypeStore = new Map(snapshot.store);
    for (const [key, category] of changes) {
      if (!isOverrideKey(key)) throw new Error("types_store_invalid");
      if (category === null) next.delete(key);
      else next.set(key, { category, source: "operator", model: null, at: Date.now() });
    }
    if (await writeStore(gatewayDir, next, snapshot.identity)) return next;
  }
  throw new Error("types_store_busy");
}

export type Prune = { vault: string; absent: (hash: string) => boolean };
const attempts = 8;

/**
 * Adds model answers to whatever is on disk NOW, never to a snapshot taken earlier, and publishes only if the file is still
 * the one that was read; if someone wrote it in between, it reads again and merges again. An operator's entry is never
 * replaced by a model answer. `prune` says which stale model answers may be dropped if the store is full: only this vault's.
 */
export async function saveModelAnswers(gatewayDir: string, answers: ReadonlyMap<string, string>, model: string, vault: string, prune: Prune | null): Promise<TypeStore> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const snapshot = await readSnapshot(gatewayDir);
    const added = [...answers.keys()].filter((hash) => !snapshot.store.has(hash)).length;
    const room = makeRoom(snapshot.store, added, {
      entryBytes: worstEntryBytes(model),
      droppable: prune ? (hash, entry) => entry.vault === prune.vault && prune.absent(hash) : undefined,
    });
    const next: TypeStore = new Map(room);
    for (const [hash, category] of answers) {
      if (next.get(hash)?.source === "operator") continue;
      next.set(hash, { category, source: "model", model, at: Date.now(), vault });
    }
    if (await writeStore(gatewayDir, next, snapshot.identity)) return next;
  }
  throw new Error("types_store_busy");
}

/**
 * Writes the whole store privately and publishes it by rename, so a reader never sees half a file. With `expected` (what
 * readSnapshot returned) it publishes only if the file on disk is still that file, and returns false if not. A store over
 * either limit is refused, so what is published is always something the reader accepts.
 */
export async function writeStore(gatewayDir: string, store: TypeStore, expected?: Identity | null): Promise<boolean> {
  const text = serialize(store);
  if (store.size > storeCapacity || Buffer.byteLength(text) > maxStoreBytes) throw new Error("types_store_full");
  const dir = await prepareGatewayDir(gatewayDir);
  const temporary = path.join(dir, `.${typesFileName}.${unique()}.tmp`);
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (expected !== undefined) {
      const now = await currentIdentity(dir);
      const same = expected === null ? now === null
        : now !== null && now !== "unreadable" && now.digest === expected.digest;
      if (!same) { await fs.unlink(temporary).catch(() => undefined); return false; }
    }
    await fs.rename(temporary, typesPath(dir));
    return true;
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}
