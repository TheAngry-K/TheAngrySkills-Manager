import { categoryIds } from "../vault/categories.js";
import { resolveRequested, vaultNames } from "../vault/names.js";
import { OwnerVault } from "../vault/skills.js";
import { readStore } from "../vault/type-store.js";
import { readRegistry } from "./registry.js";
import { allowOf, readScope, validHarnessId, writeScope, type Scope } from "./scope.js";
import { UsageStore } from "./usage.js";
import { windowOf } from "./usage-command.js";

export type ScopeOptions = { gatewayDir: string; harnessId: string; action: string; names: string[]; categories: string[]; apply: boolean; days?: number | null; limit?: number | null };
export type ScopeResult = { status: "ok" | "preview" | "blocked" | "unavailable"; reason: string; [key: string]: unknown };

/**
 * v2 gateway scope --action show|suggest|set|add|remove|clear. Which vault skills one enrolled harness's router may find and load.
 * `show` and `suggest` only read; the others preview by default and change nothing until `--apply`. `suggest` reads what this
 * harness itself loaded through the gateway, so a scope can start from real use rather than a guess. Skills are named by folder or by their own name;
 * categories by id. Only the CLI changes a scope: the harness itself cannot.
 */
export async function scopeCommand(options: ScopeOptions): Promise<ScopeResult> {
  const actions = ["show", "suggest", "set", "add", "remove", "clear"];
  if (!actions.includes(options.action)) return { status: "blocked", reason: "unknown_action", actions };
  if (!validHarnessId(options.harnessId)) return { status: "blocked", reason: "harness_id_invalid" };
  const editing = !["show", "suggest", "clear"].includes(options.action);
  if (options.action !== "suggest" && (options.days != null || options.limit != null)) return { status: "blocked", reason: "window_only_for_suggest" };
  if (editing && options.names.length === 0 && options.categories.length === 0) return { status: "blocked", reason: "skills_or_categories_required" };
  if (!editing && (options.names.length || options.categories.length)) return { status: "blocked", reason: "skills_and_categories_not_used" };
  const unknownCategories = options.categories.filter((id) => !categoryIds.includes(id));
  if (unknownCategories.length) return { status: "blocked", reason: "unknown_category", unknown: unknownCategories, known_categories: categoryIds };

  const entry = (await readRegistry(options.gatewayDir)).find((row) => row.id === options.harnessId);
  if (!entry) return { status: "blocked", reason: "harness_not_enrolled" };

  let current: Scope | null;
  try {
    current = await readScope(options.gatewayDir, entry.id);
  } catch {
    return { status: "blocked", reason: "scope_unreadable", note: "The gateway serves this harness nothing until the file is fixed or cleared with --action clear --apply." };
  }
  const resolved = await resolveRequested(entry.vault_root, options.names, await vaultNames(entry.vault_root));
  const problems = [...resolved].filter(([, row]) => "problem" in row).map(([name, row]) => ({ name, problem: (row as { problem: string }).problem }));
  if (problems.length) return { status: "blocked", reason: "skill_names_unresolved", problems };
  const folders = [...resolved.values()].map((row) => (row as { folder: string }).folder);

  const base: Scope = current ?? { folders: new Set(), categories: new Set() };
  const next: Scope | null = options.action === "show" || options.action === "suggest" ? current
    : options.action === "clear" ? null
    : options.action === "set" ? { folders: new Set(folders), categories: new Set(options.categories) }
    : options.action === "add" ? { folders: new Set([...base.folders, ...folders]), categories: new Set([...base.categories, ...options.categories]) }
    : { folders: new Set([...base.folders].filter((name) => !folders.includes(name))), categories: new Set([...base.categories].filter((id) => !options.categories.includes(id))) };

  // what the harness would reach: counted on the live vault, so a category's reach is what it holds today
  const vault = new OwnerVault(entry.vault_root, () => readStore(options.gatewayDir));
  await vault.refresh(true);
  const reach = (scope: Scope | null) => vault.count(allowOf(scope));
  const describe = (scope: Scope | null) => (scope
    ? { scope: "selected", folders: [...scope.folders].sort(), categories: [...scope.categories].sort(), reaches: reach(scope), of: vault.count() }
    : { scope: "all", reaches: vault.count(), of: vault.count() });
  const where = { harness_id: entry.id, host: entry.host };
  if (options.action === "show") return { status: "ok", reason: "scope_shown", ...where, ...describe(current) };
  if (options.action === "suggest") {
    const window = windowOf(options.days ?? null, options.limit ?? null);
    if (!window) return { status: "blocked", reason: "invalid_window" };
    const store = await UsageStore.openReadOnly(options.gatewayDir).catch(() => null);
    let rows: Array<{ folder: string; loads: number; last_at: number }> = [];
    try {
      rows = store?.summary({ sinceMs: Date.now() - window.days * 86_400_000, harness: entry.id, limit: Number.MAX_SAFE_INTEGER }) ?? [];
    } finally {
      store?.close();
    }
    const allow = allowOf(current);
    const skills = new Map(vault.skillsForClassification().map((skill) => [skill.folder, skill]));
    const used = rows.filter((row) => row.loads > 0 && skills.has(row.folder));
    const outside = used.filter((row) => allow && !allow(skills.get(row.folder)!));
    const pick = (current ? outside : used).slice(0, window.limit).map((row) => ({ name: row.folder, loads: Number(row.loads), last_used: new Date(row.last_at).toISOString() }));
    return {
      status: "ok", reason: "scope_suggestions", ...where, window_days: window.days, ...describe(current),
      ...(current ? { suggest_add: pick, already_in_scope: used.length - outside.length } : { used: pick }),
      apply_with: pick.length ? `--action ${current ? "add" : "set"} --skill ${pick.map((row) => row.name).join(",")} --apply` : null,
      note: "Counted from loads by this enrolled harness through the gateway. Skills it lists itself never reach the gateway, and loads recorded before harnesses were tracked belong to no harness, so neither is counted here.",
    };
  }
  if (!options.apply) {
    return { status: "preview", reason: "nothing_changed", ...where, before: describe(current), after: describe(next), note: "Run again with --apply to make this change." };
  }
  await writeScope(options.gatewayDir, entry.id, next);
  return { status: "ok", reason: "scope_changed", ...where, ...describe(next), note: "The router sees the change on its next call; nothing needs restarting." };
}
