import { promises as fs } from "node:fs";
import { defaultBatchSize, maxBatchSize, planBatches, type Item } from "../vault/classify.js";
import { providers } from "../vault/model-runners.js";
import { OwnerVault } from "../vault/skills.js";
import { readTerms, termBatches, termsPath, writeTerms, type TermsStore } from "../vault/terms.js";
import { lockFile } from "./lock.js";

export type IndexOptions = { gatewayDir: string; vaultRoot: string; provider: string; model: string | null; batchSize: number | null; maxCalls: number | null; providerBin: string | null };
export type IndexResult = { status: "preview" | "ok" | "blocked" | "unavailable"; reason: string; [key: string]: unknown };

const defaultIndexCalls = 30;

/**
 * v2 gateway index: builds the search terms for every vault skill that has none for its current content. Preview by default (no
 * model call at all); `--apply` asks the model in batches and saves after every call, so a run that stops keeps what it got. A
 * skill whose content changes is simply indexed again on the next run. The gateway reads the terms on its next rescan.
 */
export async function indexVault(options: IndexOptions, apply: boolean): Promise<IndexResult> {
  const provider = providers[options.provider];
  if (!provider) return { status: "blocked", reason: "unknown_provider", providers: Object.keys(providers) };
  const batchSize = options.batchSize ?? defaultBatchSize;
  const maxCalls = options.maxCalls ?? defaultIndexCalls;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > maxBatchSize) return { status: "blocked", reason: "invalid_batch_size", max_batch_size: maxBatchSize };
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 100) return { status: "blocked", reason: "invalid_max_calls" };
  const model = options.model ?? provider.defaultModel;
  const root = await fs.realpath(options.vaultRoot).catch(() => null);
  if (!root || !(await fs.stat(root)).isDirectory()) return { status: "blocked", reason: "vault_root_not_a_directory" };

  let store: TermsStore;
  try {
    store = await readTerms(options.gatewayDir);
  } catch {
    return { status: "blocked", reason: "terms_store_unreadable", store: termsPath(options.gatewayDir) };
  }
  const vault = new OwnerVault(root);
  await vault.refresh(true);
  const items: Item[] = vault.skillsForClassification().filter((skill) => !store.has(skill.hash))
    .map((skill) => ({ hash: skill.hash, name: skill.name, description: skill.description }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const plan = {
    vault_skills: vault.count(), to_index: items.length, already_indexed: vault.count() - items.length, batch_size: batchSize,
    calls_needed: planBatches(items, batchSize).length, max_calls: maxCalls, provider: provider.id, model, store: termsPath(options.gatewayDir),
  };
  if (!apply) return { status: "preview", reason: "nothing_changed", ...plan, note: "Run again with --apply to make these calls. Skills are never edited; terms are kept in the store file." };
  if (!provider.implemented) return { status: "blocked", reason: "provider_not_implemented", ...plan };
  if (items.length === 0) return { status: "ok", reason: "nothing_to_index", ...plan, calls: 0 };
  if (plan.calls_needed > maxCalls) return { status: "blocked", reason: "too_many_calls", ...plan };

  let lock;
  try {
    lock = await lockFile(options.gatewayDir, "search-terms.lock");
  } catch (error) {
    const held = (error as { lock?: string }).lock;
    return held ? { status: "blocked", reason: "terms_store_locked", lock: held, note: "Another index run is writing, or one crashed. If none is running, delete the lock file." }
      : { status: "unavailable", reason: "terms_store_unavailable" };
  }
  try {
    let runner;
    try {
      runner = await provider.create(model, options.providerBin ?? undefined);
    } catch (error) {
      return { status: "blocked", reason: (error as Error).message === "model_invalid" ? "model_invalid" : "provider_not_installed", ...plan };
    }
    const modelId = `${runner.provider}:${runner.model}`;
    const outcome = await termBatches(items, runner, {
      batchSize, maxCalls,
      onProgress: async (results) => {
        for (const [hash, terms] of results) if (!store.has(hash)) store.set(hash, { terms, model: modelId, at: Date.now() });
        await writeTerms(options.gatewayDir, store);
      },
    });
    const complete = outcome.left.length === 0;
    return {
      status: complete ? "ok" : "unavailable", reason: complete ? "indexed" : "indexed_partially", ...plan,
      calls: outcome.calls, failed_calls: outcome.failedCalls, suspicious_calls: outcome.suspiciousCalls, indexed: outcome.results.size, left_unindexed: outcome.left.length,
    };
  } catch {
    return { status: "unavailable", reason: "index_failed", ...plan };
  } finally {
    await lock.release();
  }
}
