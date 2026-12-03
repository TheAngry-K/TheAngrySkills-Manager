import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { hostHome } from "../home.js";
import path from "node:path";
import { resolveHostBinary } from "./host-binary.js";
import { vaultNames } from "../vault/names.js";
import { maxSkillNameChars } from "../vault/skill-name.js";
import { runHost } from "./install-common.js";

/**
 * v2 gateway assign: which skills each of a harness's agents gets. The default is that every agent gets the same; the operator
 * then decides per agent. OpenClaw only for now, through its own commands (its configuration file is never edited here):
 *   openclaw config get agents --json                        the agents, each one's own list and the shared default
 *   openclaw skills list --agent <id> --json                 every skill OpenClaw finds, with its description
 *   openclaw config set agents.entries.<id>.skills <json> --strict-json
 *   openclaw config unset agents.entries.<id>.skills         back to the shared default
 * An agent's own list replaces the default, it does not add to it (OpenClaw's rule), so giving or taking one skill from an agent
 * that has no list of its own writes the whole set it sees today (OpenClaw's skills and the vault's), changed by that one skill. Every change is written to a journal
 * in the gateway folder before it is made, so `undo` can put the previous list back while nothing else has changed it since.
 * Checked against OpenClaw 2026.11.10 and 2026.11.12 in an isolated state directory.
 */
export type AssignOptions = {
  gatewayDir: string;
  harness: string;
  action: string;
  agent: string | null;
  names: string[];
  vaultRoot: string;
  /** An explicit OpenClaw state directory; otherwise OPENCLAW_STATE_DIR, otherwise ~/.openclaw. */
  openclawState: string | null;
  openclawBin: string | null;
  apply: boolean;
};
export type AssignResult = { status: "ok" | "preview" | "blocked" | "unavailable"; reason: string; [key: string]: unknown };

/** Where an agent's set comes from: its own list, the shared default list, or no list at all (every skill). */
type ListSource = "own" | "default" | "all";
type Skill = { name: string; description: string; usable: boolean };
type Agent = { id: string; own: string[] | null };
type Change = { id: string; at: number; harness: "openclaw"; state_dir: string; agent: string; before: string[] | null; after: string[] | null };
type Undone = { undo_of: string; at: number };

const actions = ["show", "give", "take", "inherit", "undo"];
const agentIdPattern = /^[A-Za-z0-9_-]{1,64}$/; // a dot would be read as a path step in `config set agents.entries.<id>`
const skillNamePattern = new RegExp(`^(?!\\.)[A-Za-z0-9._-]{1,${maxSkillNameChars}}$`);
const maxNames = 2000;
const commandTimeoutMs = 120_000;

const sorted = (names: Iterable<string>) => [...new Set(names)].sort();
const same = (a: string[] | null, b: string[] | null) => (a === null || b === null ? a === b : a.length === b.length && a.every((name, i) => name === b[i]));

function names(value: unknown): string[] | null {
  return Array.isArray(value) ? sorted(value.filter((name): name is string => typeof name === "string").map((name) => name.trim()).filter(Boolean)) : null;
}

/** The JSON a command printed, after any lines OpenClaw writes before it. */
function json(stdout: string): unknown {
  const at = stdout.indexOf("{");
  return at < 0 ? undefined : JSON.parse(stdout.slice(at));
}

/** OpenClaw could not answer: which of its commands, and the first line it printed, so the reader can run it themselves. */
const unreadable = (command: string, text: string) =>
  Object.assign(new Error("openclaw_unreadable"), { command: `openclaw ${command}`, said: text.split("\n").map((line) => line.trim()).find(Boolean)?.slice(0, 300) ?? null });

class Openclaw {
  /** `state` is an explicit state directory; without one, OpenClaw's own environment variables are left as they are. */
  constructor(private readonly bin: string, private readonly state: string | null) {}

  private run(args: string[]) {
    return runHost(this.bin, args, this.state ? { OPENCLAW_STATE_DIR: this.state, OPENCLAW_CONFIG_PATH: path.join(this.state, "openclaw.json") } : {}, commandTimeoutMs);
  }

  agents(): { agents: Agent[]; fallback: string[] | null } {
    const result = this.run(["config", "get", "agents", "--json"]);
    if (!result.ok) throw unreadable("config get agents", result.text);
    const config = json(result.stdout) as { entries?: unknown; defaults?: { skills?: unknown } } | undefined;
    const roster = config?.entries;
    const rows: Array<[string, unknown]> = roster && typeof roster === "object" && !Array.isArray(roster) ? Object.entries(roster) : [];
    const agents = rows.map(([id, row]) => ({ id, own: row && typeof row === "object" && Object.hasOwn(row, "skills") ? names((row as { skills: unknown }).skills) : null }));
    return { agents: agents.length ? agents.sort((a, b) => a.id.localeCompare(b.id)) : [{ id: "main", own: null }], fallback: names(config?.defaults?.skills) };
  }

  skills(agent: string): Skill[] {
    const result = this.run(["skills", "list", "--agent", agent, "--json"]);
    const parsed = result.ok ? json(result.stdout) as { skills?: unknown } | undefined : undefined;
    if (!Array.isArray(parsed?.skills)) throw unreadable(`skills list --agent ${agent}`, result.text);
    return parsed.skills.filter((row) => typeof row?.name === "string").map((row) => ({
      name: row.name, description: typeof row.description === "string" ? row.description : "", usable: row.eligible !== false && row.disabled !== true,
    }));
  }

  write(agent: string, list: string[] | null) {
    const path = `agents.entries.${agent}.skills`;
    const result = list === null ? this.run(["config", "unset", path]) : this.run(["config", "set", path, JSON.stringify(list), "--strict-json"]);
    if (result.ok) return;
    const rejected = result.text.split("\n").find((line) => line.startsWith("Config write rejected"));
    throw Object.assign(new Error(rejected ? "openclaw_rejected_write" : "openclaw_write_failed"), { said: rejected ?? null });
  }
}

/**
 * The names an effective list lets through: the list itself, or with no list every skill there is, OpenClaw's and the vault's (the
 * plugin offers an agent with no list the whole vault, and an agent with a list only the vault skills it names).
 */
const under = (skills: Skill[], vault: Set<string>, list: string[] | null) => list ?? sorted([...skills.map((skill) => skill.name), ...vault]);

/** What an agent sees under a list, and how many description characters the usable OpenClaw skills among them put in its prompt. */
function seen(skills: Skill[], vault: Set<string>, list: string[] | null) {
  const keep = new Set(under(skills, vault, list));
  const usable = skills.filter((skill) => keep.has(skill.name) && skill.usable);
  return { visible: keep.size, prompt_chars: usable.reduce((sum, skill) => sum + skill.description.length, 0) };
}

const journalFile = (gatewayDir: string) => path.join(gatewayDir, "assignments", "openclaw.jsonl");

async function readJournal(gatewayDir: string): Promise<{ changes: Change[]; undone: Set<string>; skipped: number }> {
  const text = await fs.readFile(journalFile(gatewayDir), "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "" : Promise.reject(new Error("journal_unreadable"))));
  const changes: Change[] = [];
  const undone = new Set<string>();
  let skipped = 0;
  for (const line of text.split("\n").filter(Boolean)) {
    let row: Change | Undone;
    try {
      row = JSON.parse(line) as Change | Undone;
    } catch {
      skipped += 1;
      continue;
    }
    if ("undo_of" in row) undone.add(row.undo_of);
    else changes.push(row);
  }
  return { changes, undone, skipped };
}

async function appendJournal(gatewayDir: string, row: Change | Undone) {
  const file = journalFile(gatewayDir);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = await fs.readFile(file, "utf8").catch(() => "");
  const start = text && !text.endsWith("\n") ? "\n" : "";
  await fs.appendFile(file, `${start}${JSON.stringify(row)}\n`, { mode: 0o600 });
}

export async function assignCommand(options: AssignOptions): Promise<AssignResult> {
  if (!actions.includes(options.action)) return { status: "blocked", reason: "unknown_action", actions };
  if (options.harness !== "openclaw") return { status: "blocked", reason: "harness_not_supported", supported: ["openclaw"] };
  const changing = options.action === "give" || options.action === "take";
  if (changing && options.names.length === 0) return { status: "blocked", reason: "skill_names_required" };
  if (!changing && options.names.length > 0) return { status: "blocked", reason: "skill_names_not_used" };
  if (options.names.length > maxNames) return { status: "blocked", reason: "too_many_names" };
  const invalid = options.names.filter((name) => !skillNamePattern.test(name));
  if (invalid.length) return { status: "blocked", reason: "invalid_skill_name", names: invalid.slice(0, 20) };
  if (options.action !== "show" && options.action !== "undo" && !options.agent) return { status: "blocked", reason: "agent_required" };
  if (options.agent && !agentIdPattern.test(options.agent)) return { status: "blocked", reason: "agent_id_unsupported" };
  if (options.action === "show" && options.apply) return { status: "blocked", reason: "nothing_to_apply" };

  const explicit = options.openclawState ? path.resolve(options.openclawState) : null;
  /** The state directory a journal entry belongs to, spelled one way whichever way it was given. */
  const state = explicit ?? path.resolve(process.env.OPENCLAW_STATE_DIR || path.join(hostHome(), ".openclaw"));
  try {
    const bin = options.openclawBin ?? await resolveHostBinary("openclaw");
    if (!bin) return { status: "unavailable", reason: "openclaw_not_found" };
    const openclaw = new Openclaw(bin, explicit);
    const { agents, fallback } = openclaw.agents();
    const vault = await vaultNames(options.vaultRoot);
    const ownList = (id: string) => openclaw.agents().agents.find((row) => row.id === id)?.own ?? null;
    const source = (agent: Agent): ListSource => (agent.own ? "own" : fallback ? "default" : "all");
    const where = { harness: "openclaw", state_dir: state, default_list: fallback ? fallback.length : null };

    if (options.action === "show") {
      const picked = options.agent ? agents.filter((agent) => agent.id === options.agent) : agents;
      if (!picked.length) return { status: "blocked", reason: "unknown_agent", agents: agents.map((agent) => agent.id) };
      return {
        status: "ok", reason: "assignments_listed", ...where,
        agents: picked.map((agent) => {
          const skills = openclaw.skills(agent.id);
          const list = agent.own ?? fallback;
          const visible = new Set(under(skills, vault, list));
          const row = { agent: agent.id, list: source(agent), ...(agent.own ? { own_list: agent.own.length } : {}), ...seen(skills, vault, list), vault_visible: [...vault].filter((name) => visible.has(name)).length };
          return options.agent ? { ...row, skills: sorted(visible), vault_hidden: [...vault].filter((name) => !visible.has(name)).sort() } : row;
        }),
        note: "list: own (the agent's own list, which replaces the default), default (agents.defaults.skills), or all (no list: every OpenClaw and vault skill). visible counts OpenClaw and vault skills; prompt_chars counts the descriptions of the usable OpenClaw skills it sees.",
      };
    }

    if (options.action === "undo") {
      const journal = await readJournal(options.gatewayDir);
      const open = journal.changes.filter((change) => change.state_dir === state && !journal.undone.has(change.id) && (!options.agent || change.agent === options.agent));
      const skipped = journal.skipped ? { journal_lines_skipped: journal.skipped } : {};
      for (const change of open.reverse()) {
        const agent = agents.find((row) => row.id === change.agent);
        const stuck = { ...where, ...skipped, agent: change.agent, change_id: change.id, hint: "Pass --agent <id> to undo another agent's changes." };
        if (!agent) return { status: "blocked", reason: "agent_removed", ...stuck, note: "This agent is no longer in OpenClaw's config; undo will not bring it back." };
        if (same(agent.own, change.before)) { // written to the journal, then never made: nothing to put back
          if (options.apply) await appendJournal(options.gatewayDir, { undo_of: change.id, at: Date.now() });
          continue;
        }
        if (!same(agent.own, change.after)) return { status: "blocked", reason: "changed_since", ...stuck, note: "This agent's list was changed after the last assign; undo puts back only what assign itself changed." };
        const planned = { ...where, ...skipped, agent: change.agent, restores: change.before === null ? "default" : `own list of ${change.before.length}`, change_id: change.id };
        if (!options.apply) return { status: "preview", reason: "nothing_changed", ...planned, note: "Run again with --apply to put the previous list back." };
        openclaw.write(change.agent, change.before);
        if (!same(ownList(change.agent), change.before)) return { status: "unavailable", reason: "not_confirmed", ...planned };
        await appendJournal(options.gatewayDir, { undo_of: change.id, at: Date.now() });
        return { status: "ok", reason: "undone", ...planned };
      }
      return { status: "ok", reason: "nothing_to_undo", ...where, ...skipped };
    }

    const agent = agents.find((row) => row.id === options.agent);
    if (!agent) return { status: "blocked", reason: "unknown_agent", agents: agents.map((row) => row.id) };
    const skills = openclaw.skills(agent.id);
    const before = agent.own;
    const sees = under(skills, vault, before ?? fallback);
    let after: string[] | null;
    if (options.action === "inherit") after = null;
    else {
      const known = new Set([...skills.map((skill) => skill.name), ...vault]);
      const unknown = options.names.filter((name) => !known.has(name));
      if (unknown.length) return { status: "blocked", reason: "unknown_skill", names: unknown.slice(0, 20), note: "Neither OpenClaw nor the vault has a skill by this name." };
      const asked = new Set(options.names);
      after = sorted(options.action === "give" ? [...sees, ...options.names] : sees.filter((name) => !asked.has(name)));
    }
    const seesAfter = under(skills, vault, after ?? fallback);
    const [had, has] = [new Set(sees), new Set(seesAfter)];
    const plan = {
      ...where, agent: agent.id, action: options.action,
      before: { list: source(agent), ...seen(skills, vault, before ?? fallback) },
      after: { list: after ? "own" : fallback ? "default" : "all", ...(after ? { own_list: after.length } : {}), ...seen(skills, vault, after ?? fallback) },
      added: seesAfter.filter((name) => !had.has(name)),
      removed: sees.filter((name) => !has.has(name)),
      ...(before === null && after !== null ? { note: "This agent had no list of its own. OpenClaw's own list replaces the default, so the whole set it sees today (OpenClaw's skills and the vault's) is written, changed by these skills. It will not pick up skills added later; `inherit` goes back to the default." } : {}),
    };
    // give and take change what the agent sees, or nothing; only inherit changes where the list comes from without changing the set
    const nothing = options.action === "inherit" ? same(before, after) : plan.added.length === 0 && plan.removed.length === 0;
    if (nothing) return { status: "ok", reason: "nothing_to_change", ...plan };
    if (!options.apply) return { status: "preview", reason: "nothing_changed", ...plan, hint: "Run again with --apply to make this change; `undo` reverses it." };
    if (!same(ownList(agent.id), before)) return { status: "blocked", reason: "changed_since", ...plan, note: "This agent's list changed while assign was reading it. Nothing was changed; run it again." };
    const change: Change = { id: randomUUID(), at: Date.now(), harness: "openclaw", state_dir: state, agent: agent.id, before, after };
    await appendJournal(options.gatewayDir, change);
    openclaw.write(agent.id, after);
    if (!same(ownList(agent.id), after)) return { status: "unavailable", reason: "not_confirmed", ...plan, change_id: change.id };
    return { status: "ok", reason: "applied", ...plan, change_id: change.id };
  } catch (error) {
    const message = (error as Error).message;
    if (message === "openclaw_rejected_write") {
      return {
        status: "blocked", reason: message, openclaw: (error as { said?: string }).said,
        note: "OpenClaw refused the write and left its config unchanged: it rejects a write that leaves its config under half its size, which happens when this list is most of the file. Nothing was changed.",
      };
    }
    if (message === "openclaw_unreadable") return { status: "unavailable", reason: message, command: (error as { command?: string }).command, openclaw: (error as { said?: string | null }).said };
    if (["openclaw_write_failed", "journal_unreadable"].includes(message)) return { status: "unavailable", reason: message };
    return { status: "unavailable", reason: "assign_failed" };
  }
}
