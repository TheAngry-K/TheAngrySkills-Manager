import { promises as fs } from "node:fs";
import { listOverrides, overrideCategories, planOverrides } from "../vault/overrides.js";
import { lockStore, readStore, saveOperatorOverrides, typesPath } from "../vault/type-store.js";

export type TypesOptions = { gatewayDir: string; vaultRoot: string; action: string; names: string[]; category: string | null; apply: boolean };
export type TypesResult = { status: "preview" | "ok" | "blocked" | "unavailable"; reason: string; [key: string]: unknown };

const maxNames = 500;

/**
 * v2 gateway types --action list|set|clear. `set --category C --skill a,b,c` and `clear --skill a,b,c` work on many skills
 * at once and preview by default; the operator's choice beats a declared type, a rule and a model, and is kept by vault
 * folder so it survives an update to the skill.
 */
export async function typesCommand(options: TypesOptions): Promise<TypesResult> {
  if (!["list", "set", "clear"].includes(options.action)) return { status: "blocked", reason: "unknown_action", actions: ["list", "set", "clear"] };
  const root = await fs.realpath(options.vaultRoot).catch(() => null);
  if (!root || !(await fs.stat(root)).isDirectory()) return { status: "blocked", reason: "vault_root_not_a_directory" };
  if (options.action === "list") {
    if (options.names.length || options.category) return { status: "blocked", reason: "list_takes_no_names_or_category" };
    try {
      return { status: "ok", reason: "overrides_listed", store: typesPath(options.gatewayDir), overrides: await listOverrides(root, await readStore(options.gatewayDir)) };
    } catch {
      return { status: "blocked", reason: "types_store_unreadable", store: typesPath(options.gatewayDir) };
    }
  }
  if (options.names.length === 0) return { status: "blocked", reason: "skill_names_required" };
  if (options.names.length > maxNames) return { status: "blocked", reason: "too_many_names" };
  if (options.action === "set") {
    if (!options.category) return { status: "blocked", reason: "category_required", categories: overrideCategories };
    if (!overrideCategories.includes(options.category)) return { status: "blocked", reason: "unknown_category", categories: overrideCategories };
  } else if (options.category) {
    return { status: "blocked", reason: "clear_takes_no_category" };
  }
  const category = options.action === "set" ? options.category : null;

  // Only a run that will write takes the lock (shared with `classify`); a preview just reads.
  let release: (() => Promise<void>) | null = null;
  if (options.apply) {
    try {
      release = await lockStore(options.gatewayDir);
    } catch (error) {
      const lock = (error as { lock?: string }).lock;
      return lock ? { status: "blocked", reason: "types_store_locked", lock, note: "Another run is writing the store, or one crashed. If none is running, delete the lock file." }
        : { status: "unavailable", reason: "types_store_unavailable" };
    }
  }
  try {
    let store;
    try {
      store = await readStore(options.gatewayDir);
    } catch {
      // Writing over a file we cannot read could destroy the operator's overrides, so refuse instead.
      return { status: "blocked", reason: "types_store_unreadable", store: typesPath(options.gatewayDir) };
    }
    const plan = await planOverrides(root, store, options.names, category);
    const decisions = plan.decisions;
    const refused = decisions.filter((d) => d.change === null && d.reason !== "already_set" && d.reason !== "no_override").length;
    const summary = { action: options.action, category, decisions, would_change: plan.changes.size, refused };
    if (!options.apply) return { status: "preview", reason: "nothing_changed", ...summary, note: "Run again with --apply to make these changes." };
    if (plan.changes.size === 0) return { status: refused > 0 ? "blocked" : "ok", reason: "nothing_changed", ...summary, applied: 0 };
    try {
      await saveOperatorOverrides(options.gatewayDir, plan.changes);
    } catch (error) {
      const message = (error as Error).message;
      return { status: "blocked", reason: message === "types_store_full" ? "types_store_full" : "types_store_busy", ...summary };
    }
    return { status: "ok", reason: refused > 0 ? "applied_partially" : "applied", ...summary, applied: plan.changes.size };
  } finally {
    await release?.();
  }
}
