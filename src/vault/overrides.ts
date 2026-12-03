import { categoryIds, unclassified } from "./categories.js";
import { resolveRequested, vaultNames } from "./names.js";
import { isOverrideKey, overrideKey, type TypeStore } from "./type-store.js";

/**
 * Operator overrides: the operator saying which category a skill belongs in, beating what the skill declares, a rule and a
 * model. Kept by vault folder, so an update to the skill does not lose them. This is the planning half: which overrides a
 * request would set or clear, and why not where it would not.
 */
export type OverrideDecision = { name: string; requested?: string; change: "set" | "clear" | null; reason: string | null; category: string | null };

export const overrideCategories: readonly string[] = [...categoryIds, unclassified];

export type OverridePlan = { decisions: OverrideDecision[]; changes: Map<string, string | null> };

/** `category` null clears. Names may be a folder or a skill's own name; a folder with that exact name wins. */
export async function planOverrides(vaultRoot: string, store: TypeStore, requested: string[], category: string | null): Promise<OverridePlan> {
  const folders = await vaultNames(vaultRoot);
  const overridden = new Set([...store.keys()].filter(isOverrideKey).map((key) => key.slice("folder:".length)));
  // Clearing may name a folder that has left the vault but still has an override; setting only ever names skills that exist.
  const resolved = await resolveRequested(vaultRoot, requested, category === null ? new Set([...folders, ...overridden]) : folders, folders);
  const changes = new Map<string, string | null>();
  const decisions = [...resolved].map(([typed, resolution]): OverrideDecision => {
    if ("problem" in resolution) return { name: typed, change: null, reason: resolution.problem, category: null };
    const folder = resolution.folder;
    const base = { name: folder, ...(folder === typed ? {} : { requested: typed }) };
    const current = store.get(overrideKey(folder));
    if (category === null) {
      if (!current) return { ...base, change: null, reason: "no_override", category: null };
      changes.set(overrideKey(folder), null);
      return { ...base, change: "clear", reason: null, category: current.category };
    }
    if (current?.category === category) return { ...base, change: null, reason: "already_set", category };
    changes.set(overrideKey(folder), category);
    return { ...base, change: "set", reason: current ? "replaces_override" : null, category };
  });
  return { decisions, changes };
}

/** The overrides in a store, for `list`: which folder, which category, and whether the folder is still in the vault. */
export async function listOverrides(vaultRoot: string, store: TypeStore) {
  const folders = await vaultNames(vaultRoot);
  return [...store].filter(([key]) => isOverrideKey(key)).map(([key, entry]) => {
    const folder = key.slice("folder:".length);
    return { folder, category: entry.category, in_vault: folders.has(folder), at: entry.at };
  }).sort((a, b) => a.folder.localeCompare(b.folder));
}
