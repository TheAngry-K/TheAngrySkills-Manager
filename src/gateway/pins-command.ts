import { hostHome } from "../home.js";
import path from "node:path";
import { listPins, resolveContext, runPins, type Action } from "../pins/projection.js";
import { vaultNames } from "../vault/names.js";
import { UsageStore } from "./usage.js";
import { windowOf } from "./usage-command.js";

export type PinsOptions = { gatewayDir: string; harness: string; action: string; names: string[]; skillsDir: string | null; vaultRoot: string; apply: boolean; days?: number | null; limit?: number | null };
export type PinsResult = { status: "preview" | "ok" | "blocked" | "unavailable"; reason: string; [key: string]: unknown };

/** Where each harness keeps its skills by default; any other harness name needs --skills-dir. */
export const defaultSkillsDirs: Record<string, string> = {
  claude: ".claude/skills", codex: ".codex/skills", openclaw: ".openclaw/skills", hermes: ".hermes/skills", grok: ".grok/skills",
};

const blocked = new Set([
  "harness_invalid", "skills_dir_invalid", "skills_dir_missing", "skills_dir_untrusted", "vault_root_not_a_directory",
  "folders_overlap", "ledger_mismatch", "too_many_names",
]);

/**
 * v2 gateway pins --action list|pin|unpin|adopt|undo. List only reads. The others preview by default and change nothing
 * until `--apply`; they work on many skills at once. Only links the app created or adopted are ever removed.
 */
export async function pinsCommand(options: PinsOptions): Promise<PinsResult> {
  const actions = ["list", "suggest", "pin", "unpin", "adopt", "undo"];
  if (!actions.includes(options.action)) return { status: "blocked", reason: "unknown_action", actions };
  if ((options.action === "pin" || options.action === "unpin") && options.names.length === 0) return { status: "blocked", reason: "skill_names_required" };
  if (options.action !== "pin" && options.action !== "unpin" && options.names.length > 0) return { status: "blocked", reason: "skill_names_not_used" };
  if (options.action !== "suggest" && (options.days != null || options.limit != null)) return { status: "blocked", reason: "window_only_for_suggest" };
  const skillsDir = options.skillsDir ?? (defaultSkillsDirs[options.harness] ? path.join(hostHome(), defaultSkillsDirs[options.harness]!) : null);
  if (!skillsDir) return { status: "blocked", reason: "skills_dir_required", known_harnesses: Object.keys(defaultSkillsDirs) };
  try {
    const ctx = await resolveContext(options.gatewayDir, options.harness, skillsDir, options.vaultRoot);
    const where = { harness: ctx.harness, skills_dir: ctx.skillsDir, vault_root: ctx.vaultRoot };
    if (options.action === "list") return { status: "ok", reason: "pins_listed", ...where, ...(await listPins(ctx)) };
    if (options.action === "suggest") {
      const window = windowOf(options.days ?? null, options.limit ?? null);
      if (!window) return { status: "blocked", reason: "invalid_window" };
      const here = await listPins(ctx);
      const inHarness = new Set([...here.pinned, ...here.linked_unmanaged, ...here.native]);
      const vault = await vaultNames(ctx.vaultRoot);
      const store = await UsageStore.openReadOnly(options.gatewayDir);
      try {
        // Every row in the window: what is already in the harness, or no longer in the vault, is filtered out below, and a
        // cut before that would let a few hundred ineligible skills hide an eligible one.
        const rows = store?.summary({ sinceMs: Date.now() - window.days * 86_400_000, host: ctx.harness, limit: Number.MAX_SAFE_INTEGER }) ?? [];
        const used = rows.filter((row) => row.loads > 0 && vault.has(row.folder));
        const suggestions = used.filter((row) => !inHarness.has(row.folder)).slice(0, window.limit)
          .map((row) => ({ name: row.folder, loads: row.loads, describes: row.describes, last_used: new Date(row.last_at).toISOString() }));
        return {
          status: "ok", reason: "pin_suggestions", ...where, window_days: window.days, suggest_pin: suggestions, already_in_harness: used.length - used.filter((row) => !inHarness.has(row.folder)).length,
          note: "Skills loaded through the gateway most often that this harness does not list itself. Skills already in the harness's folder are loaded by the harness and never reach the gateway, so their use is not counted: this suggests what to add, not what to drop.",
        };
      } finally {
        store?.close();
      }
    }
    const outcome = await runPins(ctx, options.action as Action, options.names, options.apply);
    const decisions = outcome.decisions.map((d) => ({ name: d.name, ...(d.requested ? { requested: d.requested } : {}), change: d.op, reason: d.reason }));
    const summary = { ...where, action: options.action, decisions, refused: outcome.refused, recovered_interrupted_runs: outcome.recovered };
    if (!options.apply) return { status: "preview", reason: "nothing_changed", ...summary, would_change: decisions.filter((d) => d.change).length, note: "Run again with --apply to make these changes; `undo` reverses the last one." };
    if (options.action === "undo" && outcome.decisions.length === 0) return { status: "ok", reason: "nothing_to_undo", ...summary, applied: 0 };
    const partial = outcome.refused > 0 && outcome.applied > 0;
    return { status: outcome.applied === 0 && outcome.refused > 0 ? "blocked" : "ok", reason: partial ? "applied_partially" : outcome.applied === 0 ? "nothing_changed" : "applied", ...summary, applied: outcome.applied, journal_id: outcome.journalId };
  } catch (error) {
    const message = (error as Error).message;
    if (message === "locked") return { status: "blocked", reason: "pins_locked", lock: (error as { lock?: string }).lock, note: "Another pins run is writing, or one crashed. If none is running, delete the lock file." };
    if (blocked.has(message)) return { status: "blocked", reason: message };
    if (message === "pins_ledger_full") return { status: "blocked", reason: "pins_ledger_full" };
    if (message.startsWith("pins_ledger")) return { status: "blocked", reason: "pins_ledger_unreadable" };
    return { status: "unavailable", reason: "pins_failed" };
  }
}
