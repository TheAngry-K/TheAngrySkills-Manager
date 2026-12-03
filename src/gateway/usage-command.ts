import { UsageStore, usagePath } from "./usage.js";

export type UsageOptions = { gatewayDir: string; action: string; days: number | null; host: string | null; limit: number | null; apply: boolean };
export type UsageResult = { status: "preview" | "ok" | "blocked" | "unavailable"; reason: string; [key: string]: unknown };

export const defaultDays = 30;
export const maxDays = 180;
export const defaultLimit = 50;
export const maxLimit = 500;
const hostPattern = /^[a-z][a-z0-9-]{0,31}$/;

/** Validates a window and a limit the same way for every command that reads usage; null means "the default". */
export function windowOf(days: number | null, limit: number | null): { days: number; limit: number } | null {
  const d = days ?? defaultDays;
  const l = limit ?? defaultLimit;
  return Number.isInteger(d) && d >= 1 && d <= maxDays && Number.isInteger(l) && l >= 1 && l <= maxLimit ? { days: d, limit: l } : null;
}

/**
 * v2 gateway usage --action summary|clear. `summary` lists the skills loaded through the gateway, most first; it creates
 * nothing. `clear` forgets everything recorded, previewed first.
 */
export async function usageCommand(options: UsageOptions): Promise<UsageResult> {
  if (!["summary", "clear"].includes(options.action)) return { status: "blocked", reason: "unknown_action", actions: ["summary", "clear"] };
  if (options.host !== null && !hostPattern.test(options.host)) return { status: "blocked", reason: "invalid_host" };
  const window = windowOf(options.days, options.limit);
  if (!window) return { status: "blocked", reason: "invalid_window", max_days: maxDays, max_limit: maxLimit };
  const where = { store: usagePath(options.gatewayDir) };
  try {
    if (options.action === "summary") {
      const store = await UsageStore.openReadOnly(options.gatewayDir);
      if (!store) return { status: "ok", reason: "no_usage_yet", ...where, window_days: window.days, rows: [] };
      try {
        const rows = store.summary({ sinceMs: Date.now() - window.days * 86_400_000, host: options.host ?? undefined, limit: window.limit })
          .map((row) => ({ folder: row.folder, loads: row.loads, describes: row.describes, reads: row.reads, last_used: new Date(row.last_at).toISOString() }));
        return { status: "ok", reason: "usage_summarized", ...where, window_days: window.days, host: options.host, rows, note: "Counts what was asked for through the gateway. Skills already in a harness's own folder are loaded by the harness and are not counted." };
      } finally {
        store.close();
      }
    }
    if (options.days !== null || options.host !== null || options.limit !== null) return { status: "blocked", reason: "clear_takes_no_filters" };
    // Clearing never creates a store just to empty it: no file means there is nothing to forget.
    const existing = await UsageStore.openReadOnly(options.gatewayDir);
    if (!existing) return { status: options.apply ? "ok" : "preview", reason: options.apply ? "nothing_to_clear" : "nothing_changed", ...where, rows: 0 };
    existing.close();
    const store = options.apply ? await UsageStore.openWritable(options.gatewayDir) : await UsageStore.openReadOnly(options.gatewayDir);
    if (!store) return { status: "ok", reason: "nothing_to_clear", ...where, rows: 0 };
    try {
      if (!options.apply) return { status: "preview", reason: "nothing_changed", ...where, would_forget: store.count(), note: "Run again with --apply to forget these." };
      return { status: "ok", reason: "usage_cleared", ...where, forgotten: store.clear() };
    } finally {
      store.close();
    }
  } catch {
    return { status: "blocked", reason: "usage_store_unreadable", ...where };
  }
}
