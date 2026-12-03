import { promises as fs } from "node:fs";
import { defaultBatchSize, defaultMaxCalls, classifyBatches, maxBatchSize, planBatches, type Item } from "../vault/classify.js";
import { providers, type Provider } from "../vault/model-runners.js";
import { OwnerVault } from "../vault/skills.js";
import { createHash } from "node:crypto";
import { lockStore, makeRoom, readStore, saveModelAnswers, typesPath, worstEntryBytes, type TypeStore } from "../vault/type-store.js";

export type ClassifyOptions = { gatewayDir: string; vaultRoot: string; provider: string; model: string | null; batchSize: number | null; maxCalls: number | null; providerBin: string | null };
export type ClassifyResult = { status: "preview" | "ok" | "blocked" | "unavailable"; reason: string; [key: string]: unknown };

/**
 * Finds the skills no declared type or rule could place and no earlier run has answered for, and asks the model about them
 * in batches. Preview by default (no model call at all); `--apply` makes the calls and saves after every one.
 */
export async function classifyVault(options: ClassifyOptions, apply: boolean): Promise<ClassifyResult> {
  const provider = providers[options.provider];
  if (!provider) return { status: "blocked", reason: "unknown_provider", providers: Object.keys(providers) };
  const batchSize = options.batchSize ?? defaultBatchSize;
  const maxCalls = options.maxCalls ?? defaultMaxCalls;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > maxBatchSize) return { status: "blocked", reason: "invalid_batch_size", max_batch_size: maxBatchSize };
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 100) return { status: "blocked", reason: "invalid_max_calls" };
  const model = options.model ?? provider.defaultModel;
  const root = await fs.realpath(options.vaultRoot).catch(() => null);
  if (!root || !(await fs.stat(root)).isDirectory()) return { status: "blocked", reason: "vault_root_not_a_directory" };

  // Only a run that will write takes the lock; a preview just reads.
  let release: (() => Promise<void>) | null = null;
  if (apply) {
    try {
      release = await lockStore(options.gatewayDir);
    } catch (error) {
      const lock = (error as { lock?: string }).lock;
      return lock ? { status: "blocked", reason: "types_store_locked", lock, note: "Another classify run is writing, or one crashed. If none is running, delete the lock file." }
        : { status: "unavailable", reason: "types_store_unavailable" };
    }
  }
  try {
    return await run(options, apply, { provider, batchSize, maxCalls, model, root });
  } finally {
    await release?.();
  }
}

async function run(options: ClassifyOptions, apply: boolean, resolved: { provider: Provider; batchSize: number; maxCalls: number; model: string; root: string }): Promise<ClassifyResult> {
  const { provider, batchSize, maxCalls, model, root } = resolved;
  let store: TypeStore;
  try {
    store = await readStore(options.gatewayDir);
  } catch {
    // Writing over a file we cannot read could destroy the operator's overrides, so refuse instead.
    return { status: "blocked", reason: "types_store_unreadable", store: typesPath(options.gatewayDir) };
  }
  const vault = new OwnerVault(root, async () => store);
  await vault.refresh(true);
  const wanted = new Map<string, Item>();
  let answeredBefore = 0;
  for (const skill of vault.skillsForClassification()) {
    if (skill.category.source === "model" || (skill.category.source === "none" && store.has(skill.hash))) { answeredBefore += 1; continue; }
    if (skill.category.source !== "none") continue;
    wanted.set(skill.hash, { hash: skill.hash, name: skill.name, description: skill.description });
  }
  const items = [...wanted.values()].sort((a, b) => a.name.localeCompare(b.name));
  const batches = planBatches(items, batchSize).length;
  const plan = {
    vault_skills: vault.count(), to_classify: items.length, already_answered: answeredBefore, batch_size: batchSize, calls_needed: batches,
    max_calls: maxCalls, provider: provider.id, model, store: typesPath(options.gatewayDir),
  };
  if (!apply) return { status: "preview", reason: "nothing_changed", ...plan, note: "Run again with --apply to make these calls. Skills are never edited; results are kept in the store file." };
  if (!provider.implemented) return { status: "blocked", reason: "provider_not_implemented", ...plan };
  if (items.length === 0) return { status: "ok", reason: "nothing_to_classify", ...plan, calls: 0 };
  if (batches > maxCalls) return { status: "blocked", reason: "too_many_calls", ...plan };
  let runner;
  try {
    runner = await provider.create(model, options.providerBin ?? undefined);
  } catch (error) {
    return { status: "blocked", reason: (error as Error).message === "model_invalid" ? "model_invalid" : "provider_not_installed", ...plan };
  }
  const model_id = `${runner.provider}:${runner.model}`;
  // Stale answers may be dropped only on proof: a complete scan, and only answers made for this very vault.
  const vaultId = createHash("sha256").update(root).digest("hex").slice(0, 16);
  const live = new Set(vault.skillsForClassification().map((skill) => skill.hash));
  const prune = vault.scanComplete() ? { vault: vaultId, absent: (hash: string) => !live.has(hash) } : null;
  try {
    makeRoom(store, items.length, { entryBytes: worstEntryBytes(model_id), droppable: prune ? (hash, entry) => entry.vault === prune.vault && prune.absent(hash) : undefined });
  } catch {
    // Before any call, so nothing is paid for that could not be saved.
    return { status: "blocked", reason: "types_store_full", ...plan };
  }
  try {
    const outcome = await classifyBatches(items, runner, {
      batchSize, maxCalls,
      onProgress: async (results) => { if (results.size > 0) await saveModelAnswers(options.gatewayDir, results, model_id, vaultId, prune); },
    });
    const byCategory: Record<string, number> = {};
    for (const category of outcome.results.values()) byCategory[category] = (byCategory[category] ?? 0) + 1;
    const complete = outcome.left.length === 0;
    return {
      status: complete ? "ok" : "unavailable", reason: complete ? "classified" : "classified_partially", ...plan,
      calls: outcome.calls, failed_calls: outcome.failedCalls, classified: outcome.results.size, by_category: byCategory,
      rejected_answers: outcome.rejected, suspicious_calls: outcome.suspiciousCalls, left_unclassified: outcome.left.length,
    };
  } catch {
    return { status: "unavailable", reason: "classify_failed", ...plan };
  }
}
