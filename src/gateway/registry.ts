import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";

export const registrySchema = "theangryskills.gateway-harness.v1";

/**
 * One enrolled harness: which owner vault it may reach and the hash of the token that proves it.
 * The token itself is shown once at enrolment and lives in the harness's own MCP config; only its hash is kept.
 */
type EntryBase = { id: string; host: string; token_sha256: string; created_at: number };
/** A harness bound to the operator's own skill folder: read-only, ungoverned, uncertified. */
export type VaultEntry = EntryBase & { mode: "owner_vault"; vault_root: string };

const hostPattern = /^[a-z][a-z0-9-]{0,31}$/;
const entryFile = /^[0-9a-f]{64}\.json$/;
const entriesDirName = "harnesses";
const maxEntryBytes = 16 * 1024;
const maxHarnesses = 256;

export function hashToken(token: string | Buffer): string {
  return createHash("sha256").update(token).digest("hex");
}

function entriesDir(gatewayDir: string): string {
  return path.join(gatewayDir, entriesDirName);
}

function ownedByUsOrRoot(uid: number): boolean {
  return uid === 0 || uid === process.getuid?.();
}

async function assertPrivateDir(dir: string): Promise<void> {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error("gateway_dir_untrusted");
  }
}

/**
 * The registry decides who may reach which context, so the directory holding it is checked on every read and write:
 * it is ours and private; every directory on the path as written, and every ancestor of where it really ends up, is
 * owned by us or root and not writable by anyone else (a sticky root-owned directory such as /tmp is fine); and the only
 * symlinks allowed on the path are root's (macOS /var, /tmp), so no one else can redirect it and no hop can hide a
 * writable directory. A missing directory throws an ENOENT error; callers decide whether that means "empty".
 */
export async function assertTrustedGatewayDir(gatewayDir: string): Promise<void> {
  const resolved = path.resolve(gatewayDir);
  await assertPrivateDir(resolved);
  const untrustedDirectory = (stat: Stats) => {
    const sticky = (stat.mode & 0o1000) !== 0;
    return !ownedByUsOrRoot(stat.uid) || ((stat.mode & 0o022) !== 0 && !(sticky && stat.uid === 0));
  };
  let prefix = path.parse(resolved).root;
  for (const part of ["", ...resolved.slice(prefix.length).split(path.sep).filter(Boolean)]) {
    prefix = path.join(prefix, part);
    const stat = await fs.lstat(prefix);
    if (stat.isSymbolicLink() ? stat.uid !== 0 : untrustedDirectory(stat)) throw new Error("gateway_dir_untrusted");
  }
  for (let current = await fs.realpath(resolved); ; current = path.dirname(current)) {
    if (untrustedDirectory(await fs.lstat(current))) throw new Error("gateway_dir_untrusted");
    if (current === path.dirname(current)) break;
  }
}

/** Creates the gateway directory if needed and proves it is trusted; other gateway files (install receipts) live under it. */
export async function prepareGatewayDir(gatewayDir: string): Promise<string> {
  await fs.mkdir(gatewayDir, { recursive: true, mode: 0o700 });
  await assertTrustedGatewayDir(gatewayDir);
  return path.resolve(gatewayDir);
}

async function ensureEntriesDir(gatewayDir: string): Promise<string> {
  await prepareGatewayDir(gatewayDir);
  const dir = entriesDir(gatewayDir);
  await fs.mkdir(dir, { mode: 0o700 }).catch((error) => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
  await assertPrivateDir(dir);
  return dir;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function parseEntry(raw: Buffer, expectedHash: string): VaultEntry | null {
  const row: unknown = JSON.parse(raw.toString("utf8"));
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("registry_entry_invalid");
  const { schema_version, id, host, token_sha256, created_at, mode, vault_root, config_path, state_dir, session_id } = row as Record<string, unknown>;
  if (schema_version !== registrySchema || typeof id !== "string" || typeof host !== "string"
      || token_sha256 !== expectedHash || typeof created_at !== "number") throw new Error("registry_entry_invalid");
  if (mode === "owner_vault" && typeof vault_root === "string") return { id, host, token_sha256, created_at, mode, vault_root };
  if ((mode === "governed" || mode === undefined) && typeof config_path === "string"
      && typeof state_dir === "string" && typeof session_id === "string") return null;
  throw new Error("registry_entry_invalid");
}

/**
 * Opens first and judges the open handle. An entry unlinked after it was opened has no links left; that is the same as
 * not existing (revocation won the race), not an unreadable entry, so it reports ENOENT like a missing file would.
 */
async function readEntryFile(dir: string, name: string, expectedHash: string): Promise<VaultEntry | null> {
  const file = await fs.open(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (stat.nlink === 0) throw Object.assign(new Error("entry_gone"), { code: "ENOENT" });
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > maxEntryBytes) {
      throw new Error("registry_entry_untrusted");
    }
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, stat.size, 0);
    return parseEntry(buffer.subarray(0, bytesRead), expectedHash);
  } finally {
    await file.close();
  }
}

/**
 * Entries are one file each, named by the token hash, created whole and never rewritten: enrolling one harness cannot
 * touch another's entry, and revoking deletes a file. There is no shared file to update and so nothing to lock.
 * No registry yet is an empty list; an untrusted directory or an unreadable or malformed entry is an error.
 */
async function scanRegistry(gatewayDir: string): Promise<(VaultEntry | null)[]> {
  let dir: string;
  let names: string[];
  try {
    await assertTrustedGatewayDir(gatewayDir);
    dir = entriesDir(gatewayDir);
    await assertPrivateDir(dir);
    names = (await fs.readdir(dir)).filter((name) => entryFile.test(name));
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  // An entry revoked between readdir and open is simply gone; a malformed or unreadable one is still an error.
  const entries = await Promise.all(names.map((name) =>
    readEntryFile(dir, name, name.slice(0, 64)).catch((error) => { if (missing(error)) return undefined; throw error; })));
  return entries.filter((entry) => entry !== undefined);
}

export async function readRegistry(gatewayDir: string): Promise<VaultEntry[]> {
  return (await scanRegistry(gatewayDir)).filter((entry) => entry !== null);
}

export async function hasRegistryEntries(gatewayDir: string): Promise<boolean> {
  return (await scanRegistry(gatewayDir)).length > 0;
}

async function countEntries(dir: string): Promise<number> {
  return (await fs.readdir(dir)).filter((name) => entryFile.test(name)).length;
}

/** An identity and token chosen ahead of enrolment, so a caller can write a recovery record before the entry exists. */
export type Reserved = { id: string; token: string };

export function reserveIdentity(host: string): Reserved {
  if (!hostPattern.test(host)) throw new Error("host_invalid");
  return { id: `${host}-${randomBytes(8).toString("hex")}`, token: randomBytes(32).toString("hex") };
}

export type EnrollInput = { mode: "owner_vault"; host: string; vaultRoot: string };

export async function enrollHarness(gatewayDir: string, input: EnrollInput, reserved?: Reserved): Promise<{ entry: VaultEntry; token: string }> {
  if (!hostPattern.test(input.host)) throw new Error("host_invalid");
  const dir = await ensureEntriesDir(gatewayDir);
  if (await countEntries(dir) >= maxHarnesses) throw new Error("registry_full");
  const identity = reserved ?? reserveIdentity(input.host);
  const token = identity.token;
  const base = {
    id: identity.id,
    host: input.host,
    token_sha256: hashToken(token),
    created_at: Date.now(),
  };
  const entry: VaultEntry = { ...base, mode: "owner_vault", vault_root: path.resolve(input.vaultRoot) };
  const text = `${JSON.stringify({ schema_version: registrySchema, ...entry })}\n`;
  if (Buffer.byteLength(text) > maxEntryBytes) throw new Error("registry_entry_too_large");
  // Written under a private name and renamed into place whole, so a reader never sees half an entry and the file
  // never has two names. The name is the hash of a fresh 256-bit token, so it cannot collide with another entry.
  const temporary = path.join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  const final = path.join(dir, `${entry.token_sha256}.json`);
  let created = false;
  try {
    const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    created = true;
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, final);
  } catch (error) {
    // Only a file this call created is this call's to remove.
    if (created) await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
  // Admission is optimistic: publish, then count. Whoever finds the registry over its cap withdraws its own entry, so
  // concurrent enrolments can all be refused near the cap but never leave it exceeded.
  let over: boolean;
  try {
    over = await countEntries(dir) > maxHarnesses;
  } catch (error) {
    await fs.unlink(final).catch(() => undefined);
    throw error;
  }
  if (over) {
    // If withdrawing fails for any reason but "already gone", say so rather than report a clean refusal.
    await fs.unlink(final).catch((error) => { if (!missing(error)) throw error; });
    throw new Error("registry_full");
  }
  return { entry, token };
}

export async function revokeHarness(gatewayDir: string, id: string): Promise<boolean> {
  const dir = await ensureEntriesDir(gatewayDir);
  for (const entry of await readRegistry(gatewayDir)) {
    if (entry.id !== id) continue;
    return fs.unlink(path.join(dir, `${entry.token_sha256}.json`)).then(() => true, (error) => {
      if (missing(error)) return false;
      throw error;
    });
  }
  return false;
}

/** Finds the entry for a presented token by the hash of it; no entry for that hash is simply "not enrolled". */
export async function findHarness(gatewayDir: string, token: string): Promise<VaultEntry | null> {
  const presented = hashToken(token);
  try {
    await assertTrustedGatewayDir(gatewayDir);
    const dir = entriesDir(gatewayDir);
    await assertPrivateDir(dir);
    return await readEntryFile(dir, `${presented}.json`, presented);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}
