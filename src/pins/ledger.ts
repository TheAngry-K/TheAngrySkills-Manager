import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { unique } from "../gateway/owned-file.js";
import { folderNamePattern as namePattern } from "../vault/names.js";
import { prepareGatewayDir } from "../gateway/registry.js";

/**
 * What the app has done to one harness's skills folder: exactly the links it created or was told to adopt, and a journal of
 * the changes so they can be undone. The ledger is the whole of the app's claim on that folder; anything not in it is
 * native and is never changed. One private file per harness in the gateway folder.
 */
export const pinsSchema = "theangryskills.pins.v1";
export const harnessPattern = /^[a-z][a-z0-9-]{0,31}$/;
export { folderNamePattern as namePattern } from "../vault/names.js";

export type LinkRecord = { link: string; adopted: boolean; at: number };
export type Change = { name: string; op: "create" | "remove" | "adopt" | "forget"; link: string; adopted?: boolean };
/** `target` is, for an undo, the journal entry it reverses, so a run that dies half way can still be settled against it. */
export type JournalEntry = { id: string; at: number; action: "pin" | "unpin" | "adopt" | "undo"; state: "applying" | "done" | "undone"; changes: Change[]; target?: string };
export type Ledger = { harness: string; skillsDir: string; vaultRoot: string; links: Map<string, LinkRecord>; journal: JournalEntry[] };

export const maxLedgerBytes = 1024 * 1024;
const maxBytes = maxLedgerBytes;
export const maxLinks = 2000;
export const maxJournal = 50;
const ops = new Set(["create", "remove", "adopt", "forget"]);

export const pinsDir = (gatewayDir: string) => path.join(gatewayDir, "pins");
export const ledgerPath = (gatewayDir: string, harness: string) => path.join(pinsDir(gatewayDir), `${harness}.json`);

export function emptyLedger(harness: string, skillsDir: string, vaultRoot: string): Ledger {
  return { harness, skillsDir, vaultRoot, links: new Map(), journal: [] };
}

const bad = () => new Error("pins_ledger_invalid");

/**
 * The only two ways a link to a vault entry may be written: relative to the skills folder as the existing ones are, or
 * absolutely. Exactly these, not "anything that resolves there": resolving is lexical, and a link such as
 * `vault/portal/../foo` is `vault/foo` to path.resolve but wherever `portal` points to the filesystem. A ledger (hand-edited
 * or hostile) therefore cannot make the app create a link anywhere else.
 */
export const canonicalLinks = (skillsDir: string, vaultRoot: string, name: string): string[] => [path.relative(skillsDir, path.join(vaultRoot, name)), path.join(vaultRoot, name)];
const leadsToVaultEntry = (skillsDir: string, vaultRoot: string, name: string, link: string) => canonicalLinks(skillsDir, vaultRoot, name).includes(link);

function parseChange(value: unknown, skillsDir: string, vaultRoot: string): Change {
  const row = value as Partial<Change> | null;
  if (!row || typeof row !== "object" || typeof row.name !== "string" || !namePattern.test(row.name)) throw bad();
  if (typeof row.op !== "string" || !ops.has(row.op) || typeof row.link !== "string" || row.link.length > 1024) throw bad();
  if (row.adopted !== undefined && typeof row.adopted !== "boolean") throw bad();
  if (!leadsToVaultEntry(skillsDir, vaultRoot, row.name, row.link)) throw bad();
  return { name: row.name, op: row.op as Change["op"], link: row.link, ...(row.adopted === undefined ? {} : { adopted: row.adopted }) };
}

/** Strict: anything unexpected makes the whole ledger invalid rather than half trusted. */
export function parseLedger(text: string): Ledger {
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw bad();
  }
  if (!row || typeof row !== "object" || Array.isArray(row)) throw bad();
  if (row.schema_version !== pinsSchema || typeof row.harness !== "string" || !harnessPattern.test(row.harness)) throw bad();
  if (typeof row.skills_dir !== "string" || !path.isAbsolute(row.skills_dir) || typeof row.vault_root !== "string" || !path.isAbsolute(row.vault_root)) throw bad();
  if (!row.links || typeof row.links !== "object" || Array.isArray(row.links) || !Array.isArray(row.journal)) throw bad();
  const links = new Map<string, LinkRecord>();
  const pairs = Object.entries(row.links as Record<string, unknown>);
  if (pairs.length > maxLinks) throw bad();
  for (const [name, value] of pairs) {
    const record = value as Partial<LinkRecord> | null;
    if (!namePattern.test(name) || !record || typeof record.link !== "string" || record.link.length > 1024 || typeof record.adopted !== "boolean" || typeof record.at !== "number") throw bad();
    if (!leadsToVaultEntry(row.skills_dir, row.vault_root, name, record.link)) throw bad();
    links.set(name, { link: record.link, adopted: record.adopted, at: record.at });
  }
  if (row.journal.length > maxJournal) throw bad();
  const journal = row.journal.map((entry): JournalEntry => {
    const e = entry as Partial<JournalEntry> | null;
    if (!e || typeof e !== "object" || typeof e.id !== "string" || e.id.length > 100 || typeof e.at !== "number" || !Array.isArray(e.changes) || e.changes.length > maxLinks) throw bad();
    if (!["pin", "unpin", "adopt", "undo"].includes(e.action as string) || !["applying", "done", "undone"].includes(e.state as string)) throw bad();
    if (e.target !== undefined && (typeof e.target !== "string" || e.target.length > 100)) throw bad();
    return {
      id: e.id, at: e.at, action: e.action as JournalEntry["action"], state: e.state as JournalEntry["state"],
      changes: e.changes.map((change) => parseChange(change, row.skills_dir as string, row.vault_root as string)), ...(e.target === undefined ? {} : { target: e.target }),
    };
  });
  return { harness: row.harness, skillsDir: row.skills_dir, vaultRoot: row.vault_root, links, journal };
}

export function serializeLedger(ledger: Ledger): string {
  return `${JSON.stringify({
    schema_version: pinsSchema, harness: ledger.harness, skills_dir: ledger.skillsDir, vault_root: ledger.vaultRoot,
    links: Object.fromEntries([...ledger.links.entries()].sort(([a], [b]) => a.localeCompare(b))), journal: ledger.journal,
  }, null, 1)}\n`;
}

/** Throws `pins_ledger_full` unless this ledger would be published and read back: within the size limit and passing the reader's own checks. */
export function assertFits(ledger: Ledger): void {
  const text = serializeLedger(ledger);
  if (Buffer.byteLength(text) > maxLedgerBytes) throw new Error("pins_ledger_full");
  try {
    parseLedger(text);
  } catch {
    throw new Error("pins_ledger_full");
  }
}

/** Reads a harness's ledger; none yet is null; a file that is not ours, not private or not valid is an error. */
export async function readLedger(gatewayDir: string, harness: string): Promise<Ledger | null> {
  const handle = await fs.open(ledgerPath(gatewayDir, harness), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > maxBytes) throw new Error("pins_ledger_untrusted");
    const ledger = parseLedger(await handle.readFile("utf8"));
    if (ledger.harness !== harness) throw bad();
    return ledger;
  } finally {
    await handle.close();
  }
}

/** Writes the whole ledger privately and publishes it by rename, so a reader never sees half a file. */
export async function writeLedger(gatewayDir: string, ledger: Ledger): Promise<void> {
  const dir = await prepareGatewayDir(gatewayDir);
  await fs.mkdir(pinsDir(dir), { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  assertFits(ledger); // what is published must be something the reader accepts, whatever put it together
  const text = serializeLedger(ledger);
  const temporary = path.join(pinsDir(dir), `.${ledger.harness}.${unique()}.tmp`);
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, ledgerPath(dir, ledger.harness)).catch(async (error) => { await fs.unlink(temporary).catch(() => undefined); throw error; });
}
