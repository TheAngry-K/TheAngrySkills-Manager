import { constants, promises as fs } from "node:fs";
import { resolveRequested, vaultNames, type Resolution } from "../vault/names.js";
import path from "node:path";
import { lockFile } from "../gateway/lock.js";
import { claimSymlink, claimedFrom, isClaimName, restore, unique } from "../gateway/owned-file.js";
import { assertFits, canonicalLinks, emptyLedger, harnessPattern, maxJournal, maxLinks, namePattern, readLedger, writeLedger, type Change, type JournalEntry, type Ledger } from "./ledger.js";

/**
 * Hot-set pins: which vault skills a harness lists natively. A pinned skill is a symlink in the harness's skills folder
 * pointing at the vault entry; everything else in the vault is still reachable through the router. The app only ever
 * creates, or removes, a link that is in its ledger (created by it, or adopted by the operator), and only while it is still
 * exactly the link it recorded. Real folders, files and links of any other kind are native and are never touched.
 */
export type Context = { gatewayDir: string; harness: string; skillsDir: string; vaultRoot: string };
/** `name` is the folder the decision is about; `requested` is what the operator typed when that was a skill's own name instead. */
export type Decision = { name: string; requested?: string; op: Change["op"] | null; reason: string | null; link: string; adopted?: boolean };
export type Action = "pin" | "unpin" | "adopt" | "undo";
export type Outcome = { decisions: Decision[]; applied: number; refused: number; recovered: number; journalId: string | null };

type Entry = { kind: "missing" } | { kind: "vault_link"; text: string } | { kind: "foreign_link"; text: string } | { kind: "other" } | { kind: "unreadable" };

const maxNames = 500;
export const lockName = (harness: string) => `pins-${harness}.lock`;

/** Where a link to `name` points, written relative to the skills folder as the existing ones are, so it survives a move of the home folder. */
export const linkText = (ctx: Context, name: string) => path.relative(ctx.skillsDir, path.join(ctx.vaultRoot, name));

export async function inspectEntry(ctx: Context, name: string): Promise<Entry> {
  const file = path.join(ctx.skillsDir, name);
  let stat;
  try {
    stat = await fs.lstat(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  if (!stat.isSymbolicLink()) return { kind: "other" };
  const text = await fs.readlink(file).catch(() => null);
  if (text === null) return { kind: "unreadable" };
  // Exactly the forms the app writes (see canonicalLinks): a link that merely resolves into the vault lexically, through a
  // symlink or a `..`, is somebody else's and is left alone.
  return canonicalLinks(ctx.skillsDir, ctx.vaultRoot, name).includes(text) ? { kind: "vault_link", text } : { kind: "foreign_link", text };
}

/** Resolves and checks the two folders: real, owned by us, not symlinks, and not inside one another. */
export async function resolveContext(gatewayDir: string, harness: string, skillsDir: string, vaultRoot: string): Promise<Context> {
  if (!harnessPattern.test(harness)) throw new Error("harness_invalid");
  if (!path.isAbsolute(skillsDir)) throw new Error("skills_dir_invalid");
  const lstat = await fs.lstat(skillsDir).catch(() => null);
  if (!lstat) throw new Error("skills_dir_missing");
  if (!lstat.isDirectory() || lstat.uid !== process.getuid?.()) throw new Error("skills_dir_untrusted");
  const vault = await fs.realpath(vaultRoot).catch(() => null);
  if (!vault || !(await fs.stat(vault)).isDirectory()) throw new Error("vault_root_not_a_directory");
  const skills = await fs.realpath(skillsDir);
  const inside = (a: string, b: string) => a === b || a.startsWith(b + path.sep);
  if (inside(skills, vault) || inside(vault, skills)) throw new Error("folders_overlap");
  return { gatewayDir, harness, skillsDir: skills, vaultRoot: vault };
}

const named = (folder: string, requested: string) => (folder === requested ? { name: folder } : { name: folder, requested });

export function planPin(ctx: Context, ledger: Ledger, resolved: ReadonlyMap<string, Resolution>, entries: ReadonlyMap<string, Entry>): Decision[] {
  return [...resolved].map(([requested, resolution]): Decision => {
    if ("problem" in resolution) return { name: requested, op: null, reason: resolution.problem, link: "" };
    const folder = resolution.folder;
    const link = linkText(ctx, folder);
    const base = named(folder, requested);
    const entry = entries.get(folder)!;
    if (entry.kind === "missing") return { ...base, op: "create", reason: ledger.links.has(folder) ? "link_was_removed" : null, link };
    if (entry.kind === "vault_link") {
      const known = ledger.links.get(folder);
      if (known && known.link === entry.text) return { ...base, op: null, reason: "already_pinned", link };
      return { ...base, op: "adopt", reason: "already_linked", link: entry.text, adopted: true };
    }
    return { ...base, op: null, reason: "name_taken_by_native", link };
  });
}

export function planUnpin(ctx: Context, ledger: Ledger, resolved: ReadonlyMap<string, Resolution>, entries: ReadonlyMap<string, Entry>): Decision[] {
  return [...resolved].map(([requested, resolution]): Decision => {
    // a name that is not in the ledger is simply not ours, whether or not it is a skill at all
    if ("problem" in resolution) return { name: requested, op: null, reason: resolution.problem === "unknown_skill" ? "not_managed" : resolution.problem, link: "" };
    const folder = resolution.folder;
    const known = ledger.links.get(folder);
    const base = named(folder, requested);
    if (!known) return { ...base, op: null, reason: "not_managed", link: linkText(ctx, folder) };
    const entry = entries.get(folder)!;
    if (entry.kind === "missing") return { ...base, op: "forget", reason: "link_already_gone", link: known.link, adopted: known.adopted };
    if (entry.kind === "vault_link" && entry.text === known.link) return { ...base, op: "remove", reason: null, link: known.link, adopted: known.adopted };
    return { ...base, op: null, reason: "changed_since_pinned", link: known.link };
  });
}

/** Every link into the vault the ledger does not know about yet. */
export async function planAdopt(ctx: Context, ledger: Ledger): Promise<Decision[]> {
  const decisions: Decision[] = [];
  for (const name of (await fs.readdir(ctx.skillsDir)).sort()) {
    if (!namePattern.test(name) || ledger.links.has(name)) continue;
    const entry = await inspectEntry(ctx, name);
    if (entry.kind === "vault_link") decisions.push({ name, op: "adopt", reason: null, link: entry.text, adopted: true });
  }
  return decisions;
}

/** What it takes to reverse one journal entry, change by change, checking the folder is still as that entry left it. */
export function planUndo(ctx: Context, target: JournalEntry, entries: ReadonlyMap<string, Entry>): Decision[] {
  return [...target.changes].reverse().map((change): Decision => {
    const entry = entries.get(change.name)!;
    const base = { name: change.name, link: change.link, adopted: change.adopted };
    const refuse = (reason: string): Decision => ({ ...base, op: null, reason });
    if (change.op === "create") {
      if (entry.kind === "missing") return { ...base, op: "forget", reason: "link_already_gone" };
      return entry.kind === "vault_link" && entry.text === change.link ? { ...base, op: "remove", reason: null } : refuse("changed_since_pinned");
    }
    if (change.op === "remove") {
      if (entry.kind === "missing") return { ...base, op: "create", reason: null };
      return refuse("name_taken");
    }
    if (change.op === "adopt") return { ...base, op: "forget", reason: null };
    return entry.kind === "vault_link" && entry.text === change.link ? { ...base, op: "adopt", reason: null } : refuse("link_not_there");
  });
}

function record(ledger: Ledger, change: Change): void {
  if (change.op === "create" || change.op === "adopt") ledger.links.set(change.name, { link: change.link, adopted: change.op === "adopt" || change.adopted === true, at: Date.now() });
  else ledger.links.delete(change.name);
}

const folders = (resolved: ReadonlyMap<string, Resolution>) => [...resolved.values()].flatMap((r) => ("folder" in r ? [r.folder] : []));

async function entriesFor(ctx: Context, names: string[]): Promise<Map<string, Entry>> {
  const map = new Map<string, Entry>();
  for (const name of names) map.set(name, namePattern.test(name) ? await inspectEntry(ctx, name) : { kind: "other" });
  return map;
}

/**
 * A removal moves the entry aside before checking it, so a run that died there can leave something under a claim name
 * (`<name>.claim-<pid>-<96 random bits>`, and only that exact shape: a native skill that happens to be called
 * `foo.claim-guide` is not one). The recorded symlink is finished off (that removal was under way); anything else is put back
 * at its name, never over something that is there now. Returns false if anything is still displaced afterwards, in which case
 * the interrupted run must stay on the books.
 */
async function settleDisplaced(ctx: Context, change: Change): Promise<boolean> {
  let settled = true;
  for (const held of (await fs.readdir(ctx.skillsDir)).filter((name) => claimedFrom(name) === change.name).sort()) {
    const heldPath = path.join(ctx.skillsDir, held);
    const stat = await fs.lstat(heldPath).catch(() => null);
    if (!stat) continue;
    if (stat.isSymbolicLink() && (await fs.readlink(heldPath).catch(() => null)) === change.link) {
      await fs.unlink(heldPath).catch(() => undefined);
      if (await fs.lstat(heldPath).then(() => true, () => false)) settled = false;
    } else if (!(await restore(heldPath, path.join(ctx.skillsDir, change.name)))) {
      settled = false;
    }
  }
  return settled;
}

/** An undo that reversed some or all of an earlier entry's changes: those are no longer that entry's to undo again. */
function settleTarget(ledger: Ledger, undo: JournalEntry, reversed: ReadonlySet<string>): void {
  const target = undo.target ? ledger.journal.find((e) => e.id === undo.target) : undefined;
  if (!target) return;
  target.changes = target.changes.filter((change) => !reversed.has(change.name));
  if (target.changes.length === 0) target.state = "undone";
}

/**
 * A change that was being applied when a run died: each one is looked at against the folder as it is now. One that took
 * effect is kept (and recorded); one that did not is dropped. Nothing is redone or guessed.
 */
async function recover(ctx: Context, ledger: Ledger): Promise<number> {
  let recovered = 0;
  for (const entry of ledger.journal.filter((e) => e.state === "applying")) {
    // Settle everything displaced first. If any of it cannot be put right yet, the whole entry stays as it is, still
    // interrupted, so the next run tries again; nothing from it is recorded as done on the strength of a half-finished state.
    let unresolved = false;
    for (const change of entry.changes) if (change.op === "remove" && !(await settleDisplaced(ctx, change))) unresolved = true;
    if (unresolved) continue;
    const kept: Change[] = [];
    for (const change of entry.changes) {
      const now = await inspectEntry(ctx, change.name);
      const took = change.op === "create" ? now.kind === "vault_link" && now.text === change.link
        : change.op === "remove" ? now.kind === "missing"
        : change.op === "adopt" ? now.kind === "vault_link" && now.text === change.link
        : true;
      if (!took) continue;
      record(ledger, change);
      kept.push(change);
    }
    entry.changes = kept;
    entry.state = "done";
    if (entry.action === "undo") settleTarget(ledger, entry, new Set(kept.map((change) => change.name)));
    recovered += 1;
  }
  ledger.journal = ledger.journal.filter((e) => e.changes.length > 0 || e.state === "undone");
  return recovered;
}

function trim(journal: JournalEntry[]): void {
  while (journal.length > maxJournal) {
    const old = journal.findIndex((e) => e.state !== "applying");
    if (old < 0) break;
    journal.splice(old, 1);
  }
}

async function execute(ctx: Context, change: Change): Promise<string | null> {
  const file = path.join(ctx.skillsDir, change.name);
  if (change.op === "adopt" || change.op === "forget") return null;
  if (change.op === "create") {
    try {
      await fs.symlink(change.link, file);
      return null;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EEXIST" ? "appeared_meanwhile" : "create_failed";
    }
  }
  // remove: the entry is moved aside atomically and what was moved is checked to be the recorded symlink, and only then
  // deleted. Anything else (a file or folder that took its place after the plan was made) is put back, never deleted.
  const taken = await claimSymlink(file, change.link);
  if (taken.kind === "absent") return null;
  if (taken.kind === "failed") return "remove_failed";
  if (taken.kind === "changed") return taken.leftAt ? "changed_and_not_restored" : "changed_since_pinned";
  try {
    await fs.unlink(taken.held);
    return null;
  } catch {
    await restore(taken.held, file); // never over something that appeared at the name meanwhile
    return "remove_failed";
  }
}

export async function listPins(ctx: Context) {
  const ledger = (await readLedger(ctx.gatewayDir, ctx.harness)) ?? emptyLedger(ctx.harness, ctx.skillsDir, ctx.vaultRoot);
  const vault = await vaultNames(ctx.vaultRoot);
  const pinned: string[] = [];
  const linkedUnmanaged: string[] = [];
  const native: string[] = [];
  const stale: string[] = [];
  const displaced: string[] = [];
  for (const name of (await fs.readdir(ctx.skillsDir)).sort()) {
    if (name.startsWith(".")) continue;
    if (isClaimName(name)) { displaced.push(name); continue; } // moved aside by a run that died; settled by the next apply
    const entry = await inspectEntry(ctx, name);
    const known = ledger.links.get(name);
    if (entry.kind === "vault_link" && known && known.link === entry.text) pinned.push(name);
    else if (entry.kind === "vault_link") linkedUnmanaged.push(name);
    else native.push(name);
  }
  for (const [name] of ledger.links) if (!pinned.includes(name)) stale.push(name);
  const notPinned = [...vault].filter((name) => !pinned.includes(name) && !linkedUnmanaged.includes(name) && !native.includes(name));
  return {
    pinned, linked_unmanaged: linkedUnmanaged, native, displaced, stale_ledger_entries: stale, vault_not_pinned: notPinned.length,
    interrupted: ledger.journal.some((e) => e.state === "applying"), journal: ledger.journal.map((e) => ({ id: e.id, action: e.action, state: e.state, changes: e.changes.length })),
  };
}

/**
 * Pin, unpin, adopt or undo. Without `apply` it only plans. With it: takes this harness's lock, settles any interrupted
 * earlier run, writes the journal entry BEFORE touching the folder, makes the changes, then records what really happened.
 */
export async function runPins(ctx: Context, action: Action, names: string[], apply: boolean): Promise<Outcome> {
  if (names.length > maxNames) throw new Error("too_many_names");
  const locked = apply ? await lockFile(ctx.gatewayDir, lockName(ctx.harness)) : null;
  try {
    const stored = await readLedger(ctx.gatewayDir, ctx.harness);
    if (stored && (stored.skillsDir !== ctx.skillsDir || stored.vaultRoot !== ctx.vaultRoot)) throw new Error("ledger_mismatch");
    const ledger = stored ?? emptyLedger(ctx.harness, ctx.skillsDir, ctx.vaultRoot);
    const recovered = apply ? await recover(ctx, ledger) : 0;
    if (recovered > 0) await writeLedger(ctx.gatewayDir, ledger); // what an interrupted run really did is recorded even if this run changes nothing

    let decisions: Decision[];
    let target: JournalEntry | null = null;
    if (action === "pin") {
      const resolved = await resolveRequested(ctx.vaultRoot, names, await vaultNames(ctx.vaultRoot));
      decisions = planPin(ctx, ledger, resolved, await entriesFor(ctx, folders(resolved)));
    } else if (action === "unpin") {
      const resolved = await resolveRequested(ctx.vaultRoot, names, new Set([...await vaultNames(ctx.vaultRoot), ...ledger.links.keys()]), new Set(ledger.links.keys()));
      decisions = planUnpin(ctx, ledger, resolved, await entriesFor(ctx, folders(resolved)));
    } else if (action === "adopt") {
      decisions = await planAdopt(ctx, ledger);
    } else {
      // Undo steps back through the changes made; the record of an undo is not itself something to undo, so repeating
      // undo keeps going further back instead of flipping the last change on and off.
      target = [...ledger.journal].reverse().find((e) => e.state === "done" && e.action !== "undo") ?? null;
      decisions = target ? planUndo(ctx, target, await entriesFor(ctx, target.changes.map((c) => c.name))) : [];
    }
    const changes = decisions.filter((d) => d.op !== null).map((d): Change => ({ name: d.name, op: d.op!, link: d.link, ...(d.adopted === undefined ? {} : { adopted: d.adopted }) }));
    const refused = decisions.length - changes.length;
    if (!apply || changes.length === 0) return { decisions, applied: 0, refused, recovered, journalId: null };

    // The structural limits are checked before the folder is touched: a change that cannot be recorded must not be made.
    const growth = changes.reduce((n, c) => n + ((c.op === "create" || c.op === "adopt") && !ledger.links.has(c.name) ? 1 : (c.op === "remove" || c.op === "forget") && ledger.links.has(c.name) ? -1 : 0), 0);
    if (changes.length > maxLinks || ledger.links.size + growth > maxLinks) throw new Error("pins_ledger_full");
    const entry: JournalEntry = { id: unique(), at: Date.now(), action, state: "applying", changes, ...(action === "undo" && target ? { target: target.id } : {}) };
    // ...and so must the ledger as it will stand when every change has been recorded, not only the one with the intent in it
    const projected: Ledger = { ...ledger, links: new Map(ledger.links), journal: [...ledger.journal.map((e) => ({ ...e })), { ...entry, state: "done" }] };
    for (const change of changes) record(projected, change);
    if (action === "undo") settleTarget(projected, entry, new Set(changes.map((change) => change.name)));
    trim(projected.journal);
    assertFits(projected);
    ledger.journal.push(entry);
    trim(ledger.journal);
    await writeLedger(ctx.gatewayDir, ledger); // the intent is on disk before the folder is touched
    const done: Change[] = [];
    const failures = new Map<string, string>();
    for (const change of changes) {
      const failure = await execute(ctx, change);
      if (failure) failures.set(change.name, failure);
      else { record(ledger, change); done.push(change); }
    }
    entry.changes = done;
    entry.state = "done";
    if (action === "undo") settleTarget(ledger, entry, new Set(done.map((c) => c.name)));
    ledger.journal = ledger.journal.filter((e) => e.changes.length > 0 || e.state === "undone");
    await writeLedger(ctx.gatewayDir, ledger);
    const final = decisions.map((d) => (failures.has(d.name) ? { ...d, op: null, reason: failures.get(d.name)! } : d));
    return { decisions: final, applied: done.length, refused: refused + failures.size, recovered, journalId: done.length ? entry.id : null };
  } finally {
    await locked?.release();
  }
}

