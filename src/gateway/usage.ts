import { constants, promises as fs } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../sqlite.js";
import { folderNamePattern } from "../vault/names.js";
import { assertTrustedGatewayDir, prepareGatewayDir } from "./registry.js";

/**
 * Which skills are actually asked for through the gateway: one row per `load`, `describe` or `read_resource`, and nothing
 * else. A row holds the host (claude, codex...), the enrolled harness that asked (its registry id, so two Claude installs are told
 * apart), the vault folder, the skill's content hash, the operation and the time: never a search query, an argument, or any skill
 * content. Rows written before the harness was recorded (schema 1) have none, and are never attributed to one. One private SQLite file (node:sqlite) in the gateway folder:
 * the daemon appends while a CLI reads, which is what SQLite's WAL mode is for.
 *
 * It sees only what goes through the gateway. A skill pinned into a harness's own folder is loaded by the harness itself
 * and never reaches this, so "no loads" says nothing about how much a pinned skill is used.
 */
export const usageFileName = "usage.sqlite";
export const operations = ["load", "describe", "read_resource"] as const;
export type Operation = typeof operations[number];
/** `agent` is the harness's own agent (OpenClaw's agent id), when it names one: several agents share one enrolled harness. */
export type Use = { host: string; harness?: string; agent?: string | null; folder: string; hash: string; op: Operation };
export type UsageRow = { folder: string; loads: number; describes: number; reads: number; last_at: number };
export type HintDecision = {
  host: string; harness?: string; agent?: string | null; rubric: string; model: string | null; predict_model?: string | null; action: "hint" | "search" | "quiet" | "skipped";
  folder?: string | null; leads?: string[]; why?: string | null; signals?: unknown; calls?: number; ms?: number; trigger?: string | null;
};
/** What started a turn, as OpenClaw names it: `user` is a person; the rest (a scheduled job, a heartbeat, an event) are automated. */
export const hintTriggers = ["user", "cron", "heartbeat", "event", "manual", "memory", "overflow"] as const;
export type HintTrigger = typeof hintTriggers[number];
export const isHintTrigger = (value: unknown): value is HintTrigger => hintTriggers.some((known) => known === value);
/** What a harness's plugin reported changing in the harness's own skills (OpenClaw's `skill_changed`): never a vault change. */
export const skillChangeActions = ["created", "updated", "removed"] as const;
export const skillChangeSources = ["workshop", "clawhub", "source-install", "upload", "plugin"] as const;
export type SkillChange = {
  at: number; action: typeof skillChangeActions[number]; source: typeof skillChangeSources[number]; name: string;
  /** The workspace folder's own name (`workspace`, `workspace-agent-alpha`), not its path. */
  workspace: string | null; agents: string[]; version: string | null; content_sha256: string | null;
};
export type SkillChangeReport = Omit<SkillChange, "at"> & { host: string; harness?: string };
/** `decisions` and the breakdowns count real decisions only. `skipped` counts turns no judge answered: an outage, not a decision. */
export type HintStats = { decisions: number; skipped: number; actions: Record<string, number>; outcomes: Record<string, number>; why: Record<string, number>; triggers: Record<string, number> };

const schemaVersion = 6;
export const followWindowMs = 15 * 60 * 1000;
const maxSignalsChars = 8_000;
const hintTableSql = `CREATE TABLE IF NOT EXISTS hint_decision (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, host TEXT NOT NULL, harness TEXT,
    rubric TEXT NOT NULL, model TEXT, predict_model TEXT, action TEXT NOT NULL, folder TEXT, leads TEXT, why TEXT, signals TEXT, calls INTEGER,
    ms INTEGER, loaded_folder TEXT, loaded_at INTEGER, outcome TEXT, agent TEXT, trigger TEXT);
  CREATE INDEX IF NOT EXISTS hint_decision_harness ON hint_decision (harness, at);
  CREATE INDEX IF NOT EXISTS hint_decision_at ON hint_decision (at);`;
const changeTableSql = `CREATE TABLE IF NOT EXISTS skill_change (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, host TEXT NOT NULL, harness TEXT,
    action TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL, workspace TEXT, agents TEXT, version TEXT, content_sha256 TEXT);
  CREATE INDEX IF NOT EXISTS skill_change_host ON skill_change (host, at);`;
const retentionMs = 180 * 24 * 60 * 60 * 1000;
const maxRows = 1_000_000;
const maintenanceBatch = 2000;
const hostPattern = /^[a-z][a-z0-9-]{0,31}$/;
const harnessPattern = /^[a-z][a-z0-9-]{0,31}-[0-9a-f]{16}$/;
const hashPattern = /^[0-9a-f]{32}$/;
const agentPattern = /^[A-Za-z0-9._-]{1,64}$/;
export const usagePath = (gatewayDir: string) => path.join(gatewayDir, usageFileName);

/** The file must be ours, a regular file, private, and not reached through a symlink. */
async function checkFile(file: string): Promise<boolean> {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return false;
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("usage_store_untrusted");
  return true;
}

/** What a file is, so that the file SQLite opened by name can be compared with the file that was checked. */
const identityOf = (stat: { dev: number; ino: number }) => `${stat.dev}:${stat.ino}`;

/**
 * SQLite opens a database by name, so a check of the name and the open are two steps. After the open the name is looked at
 * again: if it now leads to a different file, or to anything that is not our private regular file, the store is refused.
 */
async function confirmOpened(file: string, before: string): Promise<void> {
  const after = await fs.lstat(file);
  if (!after.isFile() || after.uid !== process.getuid?.() || (after.mode & 0o077) || identityOf(after) !== before) throw new Error("usage_store_untrusted");
}

export class UsageStore {
  /** `version` is the file's schema: a reader may open a schema-1 file it cannot migrate, and then knows no harness. */
  private constructor(private readonly db: DatabaseSync, readonly writable: boolean, readonly version: number = schemaVersion) {}

  /** For the daemon and anything that writes: creates the file (private) and the schema if they are not there yet. */
  static async openWritable(gatewayDir: string, busyTimeoutMs = 3000): Promise<UsageStore> {
    const dir = await prepareGatewayDir(gatewayDir);
    const file = usagePath(dir);
    if (!(await checkFile(file))) {
      // Created by us, private from the first byte, before SQLite ever sees it.
      const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
        return null;
      });
      await handle?.close();
      await checkFile(file);
    }
    const checked = identityOf(await fs.lstat(file));
    const db = openDatabase(file, { waitMs: Math.max(0, Math.floor(busyTimeoutMs)) });
    try {
      await confirmOpened(file, checked);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version === 0) {
        db.exec(`CREATE TABLE IF NOT EXISTS skill_use (at INTEGER NOT NULL, host TEXT NOT NULL, folder TEXT NOT NULL, hash TEXT NOT NULL, op TEXT NOT NULL, harness TEXT, agent TEXT);
          CREATE INDEX IF NOT EXISTS skill_use_at ON skill_use (at);
          CREATE INDEX IF NOT EXISTS skill_use_folder ON skill_use (folder, at);
          CREATE INDEX IF NOT EXISTS skill_use_harness ON skill_use (harness, at);
          ${hintTableSql}
          ${changeTableSql}
          PRAGMA user_version = ${schemaVersion};`);
      } else if (version >= 1 && version <= 5) {
        const hasColumn = (table: string, column: string) =>
          (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((row) => row.name === column);
        db.exec("BEGIN IMMEDIATE");
        try {
          if (!hasColumn("skill_use", "harness")) db.exec("ALTER TABLE skill_use ADD COLUMN harness TEXT; CREATE INDEX IF NOT EXISTS skill_use_harness ON skill_use (harness, at);");
          if (!hasColumn("skill_use", "agent")) db.exec("ALTER TABLE skill_use ADD COLUMN agent TEXT");
          db.exec(`${hintTableSql} ${changeTableSql}`);
          if (!hasColumn("hint_decision", "agent")) db.exec("ALTER TABLE hint_decision ADD COLUMN agent TEXT");
          if (!hasColumn("hint_decision", "trigger")) db.exec("ALTER TABLE hint_decision ADD COLUMN trigger TEXT");
          db.exec(`PRAGMA user_version = ${schemaVersion}; COMMIT;`);
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      } else if (version !== schemaVersion) {
        throw new Error("usage_store_version");
      }
      return new UsageStore(db, true);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** For reading only: no file means no usage yet (null), and nothing is created. */
  static async openReadOnly(gatewayDir: string): Promise<UsageStore | null> {
    // The same trust the writer demands of the gateway folder: ours, private, no foreign-writable or symlinked ancestor.
    try {
      await assertTrustedGatewayDir(gatewayDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const file = usagePath(gatewayDir);
    if (!(await checkFile(file))) return null;
    const checked = identityOf(await fs.lstat(file));
    const db = openDatabase(file, { readOnly: true, waitMs: 3000 });
    try {
      await confirmOpened(file, checked);
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version < 1 || version > schemaVersion) throw new Error("usage_store_version");
      return new UsageStore(db, false, version);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** Records one use. Anything that is not exactly what a use looks like is ignored, never stored. */
  record(use: Use, at: number = Date.now()): void {
    if (!hostPattern.test(use.host) || !folderNamePattern.test(use.folder) || !hashPattern.test(use.hash) || !operations.includes(use.op)) return;
    const harness = use.harness && harnessPattern.test(use.harness) ? use.harness : null;
    const agent = use.agent && agentPattern.test(use.agent) ? use.agent : null;
    this.db.prepare("INSERT INTO skill_use (at, host, folder, hash, op, harness, agent) VALUES (?, ?, ?, ?, ?, ?, ?)").run(at, use.host, use.folder, use.hash, use.op, harness, agent);
    if (use.op === "load" && harness) this.settleHint(harness, agent, use.folder, at);
  }

  recordHint(decision: HintDecision, at: number = Date.now()): void {
    if (this.version < 3 || !hostPattern.test(decision.host) || !["hint", "search", "quiet", "skipped"].includes(decision.action)) return;
    const harness = decision.harness && harnessPattern.test(decision.harness) ? decision.harness : null;
    const folder = decision.folder && folderNamePattern.test(decision.folder) ? decision.folder : null;
    const leads = (decision.leads ?? []).filter((lead) => folderNamePattern.test(lead)).slice(0, 10);
    const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : null);
    const json = decision.signals === undefined ? null : JSON.stringify(decision.signals);
    const signals = json && json.length <= maxSignalsChars ? json : null;
    const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null);
    const agent = decision.agent && agentPattern.test(decision.agent) ? decision.agent : null;
    const trigger = isHintTrigger(decision.trigger) ? decision.trigger : null;
    this.db.prepare(`INSERT INTO hint_decision (at, host, harness, agent, rubric, model, predict_model, action, folder, leads, why, signals, calls, ms, trigger)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(at, decision.host, harness, agent, text(decision.rubric, 40) ?? "unknown", text(decision.model, 100), text(decision.predict_model, 200),
      decision.action, folder, leads.length ? JSON.stringify(leads) : null, text(decision.why, 60), signals, number(decision.calls), number(decision.ms), trigger);
  }

  recordSkillChange(change: SkillChangeReport, at: number = Date.now()): void {
    if (this.version < 4 || !hostPattern.test(change.host) || !skillChangeActions.includes(change.action) || !skillChangeSources.includes(change.source)
      || !folderNamePattern.test(change.name)) return;
    const harness = change.harness && harnessPattern.test(change.harness) ? change.harness : null;
    const workspace = change.workspace && folderNamePattern.test(change.workspace) ? change.workspace : null;
    const agents = change.agents.filter((agent) => agentPattern.test(agent)).slice(0, 50);
    const version = typeof change.version === "string" && change.version.length <= 64 ? change.version : null;
    const sha = change.content_sha256 && /^sha256:[0-9a-f]{64}$/.test(change.content_sha256) ? change.content_sha256 : null;
    this.db.prepare(`INSERT INTO skill_change (at, host, harness, action, source, name, workspace, agents, version, content_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(at, change.host, harness, change.action, change.source, change.name, workspace, agents.length ? JSON.stringify(agents) : null, version, sha);
  }

  /** The changes a harness reported, newest first; none on a file older than schema 4. */
  skillChanges(options: { sinceMs: number; host: string; limit: number }): SkillChange[] {
    if (this.version < 4) return [];
    const rows = this.db.prepare(`SELECT at, action, source, name, workspace, agents, version, content_sha256 FROM skill_change WHERE host = ? AND at >= ?
      ORDER BY at DESC, id DESC LIMIT ?`).all(options.host, options.sinceMs, options.limit) as Array<Omit<SkillChange, "agents"> & { agents: string | null }>;
    return rows.map((row) => ({ ...row, agents: row.agents ? JSON.parse(row.agents) as string[] : [] }));
  }

  /**
   * A load settles an open decision of the same harness and, when the load names its agent, of that agent (or of none): the latest
   * one that named the loaded skill, else the latest one. Without the first rule, a later turn's decision took the credit for a hint
   * the agent followed.
   */
  private settleHint(harness: string, agent: string | null, folder: string, at: number): void {
    if (this.version < 3) return;
    const row = this.db.prepare(`SELECT id, action, folder, leads FROM hint_decision WHERE harness = ? AND at BETWEEN ? AND ? AND loaded_at IS NULL AND action != 'skipped'
      AND (? IS NULL OR agent IS NULL OR agent = ?)
      ORDER BY COALESCE(folder = ? OR EXISTS (SELECT 1 FROM json_each(COALESCE(leads, '[]')) WHERE value = ?), 0) DESC, at DESC, id DESC LIMIT 1`)
      .get(harness, at - followWindowMs, at, agent, agent, folder, folder) as { id: number; action: string; folder: string | null; leads: string | null } | undefined;
    if (!row) return;
    const leads: string[] = row.leads ? JSON.parse(row.leads) : [];
    // A hint's leads are its close rival: the agent was shown both and chose that one.
    const outcome = row.action === "hint" ? (row.folder === folder ? "followed" : leads.includes(folder) ? "picked_rival" : "other")
      : row.action === "search" ? (leads.includes(folder) ? "picked_lead" : "other")
      : "loaded_after_quiet";
    this.db.prepare("UPDATE hint_decision SET loaded_folder = ?, loaded_at = ?, outcome = ? WHERE id = ?").run(folder, at, outcome, row.id);
  }

  hintStats(sinceMs: number, only: { trigger?: HintTrigger; host?: string } = {}): HintStats {
    const empty = { decisions: 0, skipped: 0, actions: {}, outcomes: {}, why: {}, triggers: {} };
    if (this.version < 3 || (only.trigger && this.version < 6)) return empty;
    const filters: Array<[string, string | number]> = [["at >= ?", sinceMs]];
    if (only.trigger) filters.push(["trigger = ?", only.trigger]);
    if (only.host) filters.push(["host = ?", only.host]);
    const where = filters.map(([clause]) => clause).join(" AND ");
    const args = filters.map(([, value]) => value);
    const group = (column: string) => Object.fromEntries((this.db.prepare(`SELECT COALESCE(${column}, 'none') AS k, COUNT(*) AS n FROM hint_decision WHERE ${where} AND action != 'skipped' GROUP BY k ORDER BY n DESC`)
      .all(...args) as Array<{ k: string; n: number }>).map((r) => [r.k, r.n]));
    const count = (op: "=" | "!=") => (this.db.prepare(`SELECT COUNT(*) AS n FROM hint_decision WHERE ${where} AND action ${op} 'skipped'`).get(...args) as { n: number }).n;
    return { decisions: count("!="), skipped: count("="), actions: group("action"), outcomes: group("outcome"), why: group("why"), triggers: this.version >= 6 ? group("trigger") : {} };
  }

  /**
   * Skills by how often they were loaded, most first, within the window. `host` limits it to one kind of harness; `harness` to one
   * enrolled harness (none on a schema-1 file, which never recorded it).
   */
  summary(options: { sinceMs: number; host?: string; harness?: string; limit: number }): UsageRow[] {
    if (options.harness !== undefined && this.version < 2) return [];
    const clauses = ["at >= ?"];
    const values: Array<string | number> = [options.sinceMs];
    if (options.host) { clauses.push("host = ?"); values.push(options.host); }
    if (options.harness !== undefined) { clauses.push("harness = ?"); values.push(options.harness); }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const args = [...values, options.limit];
    return this.db.prepare(`SELECT folder, SUM(op = 'load') AS loads, SUM(op = 'describe') AS describes, SUM(op = 'read_resource') AS reads, MAX(at) AS last_at
      FROM skill_use ${where} GROUP BY folder ORDER BY loads DESC, last_at DESC, folder LIMIT ?`).all(...args) as unknown as UsageRow[];
  }

  /** One harness's skills by when it last used them, most recent first (none on a schema-1 file, which never recorded the harness). */
  recent(harness: string, limit: number): string[] {
    if (this.version < 2) return [];
    return (this.db.prepare("SELECT folder FROM skill_use WHERE harness = ? GROUP BY folder ORDER BY MAX(at) DESC, folder LIMIT ?").all(harness, limit) as Array<{ folder: string }>).map((row) => row.folder);
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM skill_use").get() as { n: number }).n;
  }

  /** Forgets everything. */
  clear(): number {
    const before = this.count();
    this.db.exec("DELETE FROM skill_use");
    if (this.version >= 3) this.db.exec("DELETE FROM hint_decision");
    if (this.version >= 4) this.db.exec("DELETE FROM skill_change");
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return before;
  }

  /**
   * One BOUNDED step of housekeeping: rows past retention go first, then the oldest rows beyond the row cap, at most `batch`
   * rows per call. The work is synchronous, so it is done in small steps with the event loop free in between (see
   * usageRecorder), never all at once on open: a big table would otherwise stall every request.
   */
  maintain(options: { now?: number; batch?: number } = {}): { deleted: number; more: boolean } {
    const batch = options.batch ?? maintenanceBatch;
    const now = options.now ?? Date.now();
    const expired = Number(this.db.prepare("DELETE FROM skill_use WHERE rowid IN (SELECT rowid FROM skill_use WHERE at < ? LIMIT ?)").run(now - retentionMs, batch).changes)
      + (this.version >= 3 ? Number(this.db.prepare("DELETE FROM hint_decision WHERE id IN (SELECT id FROM hint_decision WHERE at < ? LIMIT ?)").run(now - retentionMs, batch).changes) : 0)
      + (this.version >= 4 ? Number(this.db.prepare("DELETE FROM skill_change WHERE id IN (SELECT id FROM skill_change WHERE at < ? LIMIT ?)").run(now - retentionMs, batch).changes) : 0);
    if (expired >= batch) return { deleted: expired, more: true };
    const over = this.count() - maxRows;
    if (over <= 0) return { deleted: expired, more: false };
    const trimmed = Math.min(over, batch);
    this.db.prepare("DELETE FROM skill_use WHERE rowid IN (SELECT rowid FROM skill_use ORDER BY at LIMIT ?)").run(trimmed);
    return { deleted: expired + trimmed, more: over > trimmed };
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

/** How long the daemon waits for a lock on the usage file: writes are synchronous, so this is the most a request can be delayed. */
const daemonBusyMs = 50;

/**
 * What the daemon holds: opened on the first use, and a failure to open or write is swallowed: counting must never be
 * the reason a skill cannot be loaded, nor a reason it is slow (a locked file costs a request at most `daemonBusyMs`). After a
 * failure it tries again after `retryAfterMs`.
 */
export function usageRecorder(gatewayDir: string, retryAfterMs = 60_000, maintenance = { stepDelayMs: 25, everyMs: 10 * 60_000, batch: maintenanceBatch }) {
  let store: UsageStore | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failedAt = 0;
  let opening: Promise<void> | null = null;
  // Uses that arrive while the store is still opening wait here (the first use after a start must not be lost).
  const waiting: Array<{ use: Use; at: number } | { hint: HintDecision; at: number } | { change: SkillChangeReport; at: number }> = [];
  const maxWaiting = 200;
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const fail = () => {
    stop();
    store?.close();
    store = null;
    failedAt = Date.now();
    waiting.length = 0;
  };
  // Housekeeping is a series of small steps on timers, so the event loop is free between them, and it recurs for as long
  // as the daemon runs: retention and the row cap hold in a long-lived process, not only at the moment of opening.
  const schedule = (delayMs: number) => {
    stop();
    timer = setTimeout(() => {
      timer = null;
      if (!store) return;
      try {
        schedule(store.maintain({ batch: maintenance.batch }).more ? maintenance.stepDelayMs : maintenance.everyMs);
      } catch {
        fail();
      }
    }, delayMs);
    timer.unref?.();
  };
  const ensure = () => {
    if (store || opening || Date.now() - failedAt < retryAfterMs) return;
    opening = UsageStore.openWritable(gatewayDir, daemonBusyMs).then((opened) => {
      store = opened;
      try {
        for (const entry of waiting.splice(0)) {
          if ("use" in entry) opened.record(entry.use, entry.at);
          else if ("hint" in entry) opened.recordHint(entry.hint, entry.at);
          else opened.recordSkillChange(entry.change, entry.at);
        }
        schedule(maintenance.stepDelayMs);
      } catch {
        fail();
      }
    }, fail).finally(() => { opening = null; });
  };
  return {
    /** Fire and forget: the first call opens the store, later calls write. */
    record(use: Use): void {
      ensure();
      if (!store) {
        if (opening) { waiting.push({ use, at: Date.now() }); if (waiting.length > maxWaiting) waiting.shift(); }
        return;
      }
      try {
        store.record(use);
      } catch {
        fail();
      }
    },
    /** What `harness` used most recently, for ordering its skills/list; empty while the store is not open. */
    recent(harness: string, limit: number): string[] {
      ensure();
      try {
        return store ? store.recent(harness, limit) : [];
      } catch {
        fail();
        return [];
      }
    },
    recordHint(hint: HintDecision): void {
      ensure();
      if (!store) {
        if (opening) { waiting.push({ hint, at: Date.now() }); if (waiting.length > maxWaiting) waiting.shift(); }
        return;
      }
      try {
        store.recordHint(hint);
      } catch {
        fail();
      }
    },
    recordSkillChange(change: SkillChangeReport): void {
      ensure();
      if (!store) {
        if (opening) { waiting.push({ change, at: Date.now() }); if (waiting.length > maxWaiting) waiting.shift(); }
        return;
      }
      try {
        store.recordSkillChange(change);
      } catch {
        fail();
      }
    },
    /** Waits for a store that is still opening (so what was queued is written), then closes it. */
    async close(): Promise<void> {
      await opening;
      stop();
      store?.close();
      store = null;
    },
  };
}
