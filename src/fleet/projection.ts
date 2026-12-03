import { promises as fs } from "node:fs";
import { hostHome } from "../home.js";
import path from "node:path";
import { defaultSkillsDirs } from "../gateway/pins-command.js";
import { readRegistry } from "../gateway/registry.js";
import { UsageStore, type SkillChange } from "../gateway/usage.js";
import { readLedger } from "../pins/ledger.js";
import { categories, unclassified } from "../vault/categories.js";
import { OwnerVault } from "../vault/skills.js";
import { readStore } from "../vault/type-store.js";

/**
 * The fleet: every skill the operator keeps in the vault, what kind of skill it is, which pack it came from, and how each
 * harness reaches it. A Derived Projection, read-only: it reads the vault, the skills lock beside it, the gateway's registry,
 * pins ledgers and usage, and each harness's own skills folder, and changes none of them.
 *
 * Two ways a harness has a skill, kept apart because they cost different things:
 *   resident  listed in the harness's own skills folder, so its description sits in every prompt (a vault link, or native)
 *   routed    reachable on demand through the router skill and the vault MCP, so it costs nothing until it is asked for
 */
export const fleetSchema = "theangryskills.fleet.v1";

export type FleetSkill = {
  id: string; // the vault folder
  name: string;
  category: string;
  category_source: "declared" | "rule" | "model" | "operator" | "none";
  pack: string | null; // the lock's pluginName: a Source Assertion, null when the lock does not name one
  source: string | null; // the lock's source (owner/repo), null for a skill the lock does not know
};

export type FleetHarness = {
  host: string;
  /** Enrolled with the gateway against this vault: the router can reach every vault skill for it. */
  routed: boolean;
  /** Its skills folder exists, so what it lists itself could be read. */
  observed: boolean;
  /** Vault skills it lists itself through a link into the vault; `managed` ones are in the app's pins ledger. */
  resident: Array<{ id: string; managed: boolean }>;
  /** Skills it lists itself that are not in the vault at all. */
  native: string[];
  /** Vault skills it loaded through the gateway in the usage window, most first. Empty when no usage is recorded. */
  loads: Array<{ id: string; loads: number }>;
  /** Skills the harness installed itself into an agent's workspace (OpenClaw, from ClawHub or a folder), with where each came from. */
  installed: HarnessInstall[];
  /** What the harness's plugin reported changing in its skills, newest first, within the usage window. */
  changes: SkillChange[];
};

export type HarnessInstall = {
  name: string; // the folder under the workspace's skills/
  /** The workspace folder it sits in: OpenClaw's `workspace` (its default agent) or `workspace-<agent>`. */
  workspace: string;
  origin: "clawhub" | "path" | "unknown";
  /** As ClawHub's lock and the skill's own origin file record them; null when they do not. */
  slug: string | null;
  owner: string | null;
  version: string | null;
  installed_at: number | null;
  /** How it stands against the vault skill of the same folder name; null when the vault has none. */
  relation: CopyRelation | null;
};

/**
 * Judged on SKILL.md alone. `same`: the vault's text. `stale`: other text, last written before the vault's, so most likely a
 * revision the vault has moved past. `variant`: other text written after the vault's, or a ClawHub install, which keeps its own
 * versions. `unknown`: either file could not be read. The vault keeps no history, so stale and variant are told apart by when
 * each file was last written, not by matching old revisions.
 */
export type CopyRelation = "same" | "stale" | "variant" | "unknown";

export type FleetProjection = {
  schema_version: typeof fleetSchema;
  status: "ok";
  vault: { skills: number; complete: boolean; lock: "read" | "absent" | "unreadable" };
  categories: Array<{ id: string; label: string; count: number }>;
  packs: Array<{ id: string; source: string | null; count: number }>;
  skills: FleetSkill[];
  harnesses: FleetHarness[];
  basis: { usage_window_days: number; access: "router_reaches_whole_vault"; gateway: "read" | "absent" | "unreadable" };
};

export type FleetInput = {
  vaultRoot: string;
  /** The gateway folder; without it nothing is known about routing, pins or usage, and the projection says so. */
  gatewayDir?: string | null;
  /** The skills lock; defaults to `.skill-lock.json` beside the vault folder. */
  lockPath?: string | null;
  /** Where to look for each harness's skills folder; defaults to the home folder. */
  home?: string;
  /** OpenClaw's state folder, which holds its agents' workspaces; defaults to .openclaw in the home folder. */
  openclawState?: string;
  usageDays?: number;
};

type LockEntry = { pluginName?: unknown; source?: unknown };

async function readLock(file: string): Promise<{ state: FleetProjection["vault"]["lock"]; entries: Map<string, LockEntry> }> {
  const text = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : undefined));
  if (text === null) return { state: "absent", entries: new Map() };
  try {
    const parsed = JSON.parse(text ?? "") as { skills?: Record<string, LockEntry> };
    if (!parsed.skills || typeof parsed.skills !== "object") throw new Error("lock_shape");
    return { state: "read", entries: new Map(Object.entries(parsed.skills)) };
  } catch {
    return { state: "unreadable", entries: new Map() };
  }
}

const text = (value: unknown) => (typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null);
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + path.sep);

/** What a harness lists itself: links into the vault (by the vault folder they reach) and everything else. */
async function readHarnessFolder(dir: string, vault: string): Promise<{ resident: string[]; native: string[] } | null> {
  const names = await fs.readdir(dir).catch(() => null);
  if (!names) return null;
  const resident: string[] = [];
  const native: string[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    const entry = path.join(dir, name);
    const stat = await fs.lstat(entry).catch(() => null);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      const target = await fs.realpath(entry).catch(() => null);
      if (target && inside(target, vault) && target !== vault) {
        resident.push(path.relative(vault, target).split(path.sep)[0]!);
        continue;
      }
    }
    native.push(name);
  }
  return { resident, native };
}

const maxJsonBytes = 32 * 1024 * 1024; // ClawHub's lock keeps each install's full security report

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > maxJsonBytes) return null;
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const maxSkillBytes = 1024 * 1024;

async function readSkillFile(dir: string): Promise<{ text: Buffer; writtenMs: number } | null> {
  const file = path.join(dir, "SKILL.md");
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > maxSkillBytes) return null;
  const text = await fs.readFile(file).catch(() => null);
  return text && { text, writtenMs: stat.mtimeMs };
}

async function copyRelation(copyDir: string, vaultDir: string, origin: HarnessInstall["origin"]): Promise<CopyRelation> {
  const [copy, held] = await Promise.all([readSkillFile(copyDir), readSkillFile(vaultDir)]);
  if (!copy || !held) return "unknown";
  if (copy.text.equals(held.text)) return "same";
  return origin !== "clawhub" && copy.writtenMs < held.writtenMs ? "stale" : "variant";
}

const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const time = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * What OpenClaw installed into its agents' workspaces: `workspace` (the default agent) and `workspace-<agent>` under its state
 * folder. ClawHub records each install in the workspace's `.clawhub/lock.json` and in the skill's `.clawhub/origin.json`; a folder
 * install leaves `.openclaw/source-origin.json`. A workspace configured somewhere else is not looked for here.
 */
async function readOpenclawInstalls(stateDir: string, vault: string, vaultFolders: ReadonlySet<string>): Promise<HarnessInstall[]> {
  const entries = await fs.readdir(stateDir, { withFileTypes: true }).catch(() => []);
  const installs: HarnessInstall[] = [];
  for (const workspace of entries.filter((entry) => entry.isDirectory() && /^workspace(-[A-Za-z0-9._-]+)?$/.test(entry.name)).map((entry) => entry.name).sort()) {
    const root = path.join(stateDir, workspace);
    const locked = record((await readJson(path.join(root, ".clawhub", "lock.json")))?.skills);
    const skills = await fs.readdir(path.join(root, "skills"), { withFileTypes: true }).catch(() => []);
    for (const skill of skills.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort()) {
      const dir = path.join(root, "skills", skill);
      const clawhub = await readJson(path.join(dir, ".clawhub", "origin.json"));
      const local = clawhub ? null : await readJson(path.join(dir, ".openclaw", "source-origin.json"));
      const origin = clawhub || locked[skill] ? "clawhub" : local?.source === "path" ? "path" : "unknown";
      const slug = origin === "clawhub" ? text(clawhub?.slug) ?? skill : origin === "path" ? text(local?.slug) : null;
      const lock = record(locked[slug ?? skill]);
      installs.push({
        name: skill, workspace, origin, slug,
        owner: origin === "clawhub" ? text(lock.ownerHandle) : null,
        version: origin === "clawhub" ? text(lock.version) ?? text(clawhub?.installedVersion) : null,
        installed_at: time(clawhub?.installedAt) ?? time(lock.installedAt) ?? time(local?.installedAt),
        relation: vaultFolders.has(skill) ? await copyRelation(dir, path.join(vault, skill), origin) : null,
      });
    }
  }
  return installs;
}

export async function buildFleet(input: FleetInput): Promise<FleetProjection> {
  const vault = await fs.realpath(input.vaultRoot);
  const gatewayDir = input.gatewayDir ?? null;
  const home = input.home ?? hostHome();
  const usageDays = input.usageDays ?? 30;

  const owner = new OwnerVault(vault, gatewayDir ? () => readStore(gatewayDir) : undefined);
  await owner.refresh(true);
  const lock = await readLock(input.lockPath ?? path.join(path.dirname(vault), ".skill-lock.json"));

  const skills: FleetSkill[] = owner.skillsForClassification().map((skill) => {
    const locked = lock.entries.get(skill.folder);
    return {
      id: skill.folder, name: skill.name, category: skill.category.category, category_source: skill.category.source,
      pack: text(locked?.pluginName), source: text(locked?.source),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const known = new Set(skills.map((skill) => skill.id));

  const categoryCounts = new Map<string, number>();
  for (const skill of skills) categoryCounts.set(skill.category, (categoryCounts.get(skill.category) ?? 0) + 1);
  const labels = new Map([...categories.map((category) => [category.id, category.label] as const), [unclassified, "not yet typed"]]);
  const categoryRows = [...categoryCounts].map(([id, count]) => ({ id, label: labels.get(id) ?? id, count })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  const packCounts = new Map<string, { source: string | null; count: number }>();
  for (const skill of skills) {
    if (!skill.pack) continue;
    const row = packCounts.get(skill.pack) ?? { source: skill.source, count: 0 };
    row.count += 1;
    packCounts.set(skill.pack, row);
  }
  const packs = [...packCounts].map(([id, row]) => ({ id, ...row })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  // Which hosts are enrolled against this vault. A registry that cannot be read leaves routing unknown, never assumed.
  let gateway: FleetProjection["basis"]["gateway"] = gatewayDir ? "read" : "absent";
  const routedHosts = new Set<string>();
  if (gatewayDir) {
    try {
      for (const entry of await readRegistry(gatewayDir)) {
        const root = await fs.realpath(entry.vault_root).catch(() => null);
        if (root === vault) routedHosts.add(entry.host);
      }
    } catch (error) {
      gateway = (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
    }
  }

  let usage: UsageStore | null = null;
  if (gatewayDir && gateway === "read") usage = await UsageStore.openReadOnly(gatewayDir).catch(() => null);
  const harnesses: FleetHarness[] = [];
  try {
    for (const host of [...new Set([...Object.keys(defaultSkillsDirs), ...routedHosts])].sort()) {
      const folder = defaultSkillsDirs[host] ? path.join(home, defaultSkillsDirs[host]!) : null;
      const listed = folder ? await readHarnessFolder(folder, vault) : null;
      const installed = host === "openclaw" ? await readOpenclawInstalls(input.openclawState ?? path.join(home, ".openclaw"), vault, known) : [];
      const routed = routedHosts.has(host);
      if (!listed && !installed.length && !routed) continue; // a harness this machine does not have
      const ledger = gatewayDir && gateway === "read" ? await readLedger(gatewayDir, host).catch(() => null) : null;
      const loads = (usage?.summary({ sinceMs: Date.now() - usageDays * 86_400_000, host, limit: 2000 }) ?? [])
        .filter((row) => row.loads > 0 && known.has(row.folder)).map((row) => ({ id: row.folder, loads: Number(row.loads) }));
      harnesses.push({
        host, routed, observed: listed !== null,
        resident: (listed?.resident ?? []).filter((id) => known.has(id)).map((id) => ({ id, managed: ledger?.links.has(id) ?? false })),
        native: listed?.native ?? [],
        loads,
        installed,
        changes: usage?.skillChanges({ sinceMs: Date.now() - usageDays * 86_400_000, host, limit: 200 }) ?? [],
      });
    }
  } finally {
    usage?.close();
  }

  return {
    schema_version: fleetSchema,
    status: "ok",
    vault: { skills: skills.length, complete: owner.scanComplete(), lock: lock.state },
    categories: categoryRows,
    packs,
    skills,
    harnesses,
    basis: { usage_window_days: usageDays, access: "router_reaches_whole_vault", gateway },
  };
}
