import type { HintCalls } from "./router-skill.js";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { maxSkillNameChars } from "../vault/skill-name.js";
import { openclawPluginSource } from "./install-openclaw.js";

/**
 * The skill hint, answered by the gateway itself: for a harness that has no decision model of its own (or a headless turn where the
 * harness's is out of reach), the gateway asks a System One model (TypeSafe Jev) which skill fits the operator's message.
 *
 * The questions, thresholds and decision table are the OpenClaw plugin's `hint.js`, imported, not copied: every harness gets the same
 * rubric and the same line. The model is configured in `<gatewayDir>/hint.json`; its key lives in a private file the operator names
 * there, read on every call (a rotated key needs no restart) and never put in a reply, a log, or usage.
 */

export const hintMethod = "theangryskills/hint";
export const hintConfigFile = "hint.json";
const hostedOrigin = "https://api.typesafe.ai";
const defaultModel = "jev-latest";
const maxKeyBytes = 4096;
const maxMessageChars = 4_000;
const maxPreviousChars = 4_000;

/** `base_url`: another System One server (an HTTPS origin, or a loopback one such as a local Kev); absent is TypeSafe's hosted API. */
export type HintConfig = { provider: "typesafe"; model: string; key_file: string; base_url?: string; predict?: PredictConfig };
export type PredictConfig = { model: string; base_url: string; key_file?: string };
/** What the harness's conversation was already hinted and loaded, by skill name: neither is offered again. */
export type Seen = { hinted: string[]; loaded: string[] };
export type HintRequest = { message: string; previous?: string; seen?: Seen };
export type HintSignals = { gates: Record<string, number | null>; candidates: Array<{ name: string; p: number; rerank_p?: number; fits?: number }>; pick?: string | null; predict?: { skill: string | null; menu: string[] } | null; repeat?: string };
export type HintAnswer =
  | { status: "ok"; action: "hint" | "search" | "quiet"; skill?: string; rival?: string; about?: Record<string, string>; leads?: string[]; why?: string; text: string | null; model: string | null; rubric_version: string; calls: number; signals?: HintSignals; predict_model?: string }
  | { status: "unavailable"; reason: string; detail?: string };

type Outcome = { status: "ok"; result: { model: string; answers: Record<string, unknown> } } | { status: "unavailable"; reason: string };
type HintSkill = { name: string; description: string; full?: string; excerpt?: string };
type Predicted = { skill?: unknown; menu?: unknown } | null;
type HintModule = {
  rubricVersion: string;
  chooseSkill: (input: { message: string; previous: string; skills: HintSkill[]; evaluate: (input: unknown) => Promise<Outcome>; predict?: (input: { message: string; previous: string; candidates: unknown[] }) => Promise<Predicted>; seen?: Seen }) =>
    Promise<{ error?: string; decision?: { action: "hint" | "search" | "quiet"; skill?: string; rival?: string; about?: Record<string, string>; leads?: string[]; why?: string }; calls: number; model?: string | null; signals?: HintSignals }>;
  hintText: (decision: unknown, calls?: HintCalls) => string | null;
  predictPrompt: (input: { message: string; previous: string; candidates: unknown[] }) => string;
};

let hintModule: Promise<HintModule> | null = null;
function loadHintModule(): Promise<HintModule> {
  hintModule ??= openclawPluginSource().then((dir) => {
    if (!dir) throw new Error("hint_rubric_missing");
    return import(pathToFileURL(path.join(dir, "hint.js")).href) as Promise<HintModule>;
  }).catch((error: unknown) => {
    hintModule = null; // a failed load is tried again on the next hint, not kept until the gateway restarts
    throw error;
  });
  return hintModule;
}

/** The configured model, or null when the gateway hint is off (no file). A file that is there but wrong is an error, not "off". */
export async function readHintConfig(gatewayDir: string): Promise<HintConfig | null> {
  let text: string;
  try {
    text = await fs.readFile(path.join(gatewayDir, hintConfigFile), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("hint_config_unreadable");
  }
  let row: unknown;
  try { row = JSON.parse(text); } catch { throw new Error("hint_config_invalid"); }
  const config = row as Partial<HintConfig>;
  if (!config || typeof config !== "object" || (config.provider ?? "typesafe") !== "typesafe") throw new Error("hint_config_invalid");
  if (typeof config.key_file !== "string" || !path.isAbsolute(config.key_file)) throw new Error("hint_config_invalid");
  const model = typeof config.model === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(config.model) ? config.model : defaultModel;
  if (config.base_url !== undefined && originOf(config.base_url) === null) throw new Error("hint_config_invalid");
  let predict: PredictConfig | undefined;
  if (config.predict !== undefined) {
    const row = config.predict as Partial<PredictConfig>;
    const base = endpointOf(row?.base_url);
    if (!row || typeof row.model !== "string" || !/^[A-Za-z0-9._:/@-]{1,200}$/.test(row.model) || base === null) throw new Error("hint_config_invalid");
    if (row.key_file !== undefined && (typeof row.key_file !== "string" || !path.isAbsolute(row.key_file))) throw new Error("hint_config_invalid");
    predict = { model: row.model, base_url: base, ...(row.key_file ? { key_file: row.key_file } : {}) };
  }
  return { provider: "typesafe", model, key_file: config.key_file, ...(config.base_url !== undefined ? { base_url: originOf(config.base_url)! } : {}), ...(predict ? { predict } : {}) };
}

/** An HTTPS origin, or an HTTP one on loopback; never credentials, a path, a query or a fragment. */
function originOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  return url.protocol === "https:" || (url.protocol === "http:" && loopback) ? url.origin : null;
}

function endpointOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback))) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export async function writeHintConfig(gatewayDir: string, config: { model?: string; keyFile: string; baseUrl?: string; predict?: { model: string; baseUrl: string; keyFile?: string } }): Promise<HintConfig> {
  const baseUrl = config.baseUrl === undefined ? undefined : originOf(config.baseUrl);
  if (baseUrl === null) throw new Error("hint_base_url_invalid");
  let predict: PredictConfig | undefined;
  if (config.predict) {
    const base = endpointOf(config.predict.baseUrl);
    if (base === null) throw new Error("hint_predict_base_url_invalid");
    if (!/^[A-Za-z0-9._:/@-]{1,200}$/.test(config.predict.model)) throw new Error("hint_predict_model_invalid");
    predict = { model: config.predict.model, base_url: base, ...(config.predict.keyFile ? { key_file: path.resolve(config.predict.keyFile) } : {}) };
  }
  const next: HintConfig = { provider: "typesafe", model: config.model ?? defaultModel, key_file: path.resolve(config.keyFile), ...(baseUrl ? { base_url: baseUrl } : {}), ...(predict ? { predict } : {}) };
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(next.model)) throw new Error("hint_model_invalid");
  await readKey(next.key_file);
  if (predict?.key_file) await readKey(predict.key_file);
  const file = path.join(gatewayDir, hintConfigFile);
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await fs.rename(temporary, file);
  return next;
}

export async function removeHintConfig(gatewayDir: string): Promise<boolean> {
  try { await fs.rm(path.join(gatewayDir, hintConfigFile)); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The key: a regular file of ours, not a link, private to us (no group or other bits), small, one line. */
async function readKey(file: string): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw new Error("hint_key_unreadable"); });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("hint_key_not_private");
    if (stat.size > maxKeyBytes) throw new Error("hint_key_unreadable");
    const key = (await handle.readFile("utf8")).trim();
    if (!key || /\s/.test(key)) throw new Error("hint_key_unreadable");
    return key;
  } finally {
    await handle.close();
  }
}

/**
 * One System One request in the hint's terms: the questions use OpenClaw's names (`boolean` is TypeSafe's Noul), and the answers come
 * back the way OpenClaw's decision runtime gives them (`probabilityTrue`), so `hint.js` reads them unchanged.
 */
export async function evaluateTypeSafe(input: { state: unknown; questions: Record<string, { type: string; instructions: unknown; criteria: unknown }> },
  options: { key: string; model: string; signal: AbortSignal; fetchImpl?: typeof fetch; baseUrl?: string }): Promise<Outcome> {
  const questions = Object.fromEntries(Object.entries(input.questions).map(([id, q]) => [id, { ...q, type: q.type === "boolean" ? "noul" : q.type }]));
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(`${options.baseUrl ?? hostedOrigin}/v1/systemone`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${options.key}` },
      body: JSON.stringify({ state: input.state, questions, model: options.model }),
      signal: options.signal,
      redirect: "error",
    });
  } catch (error) {
    return { status: "unavailable", reason: (error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError" ? "timed_out" : "unreachable" };
  }
  if (response.status === 401 || response.status === 403) return { status: "unavailable", reason: "credentials_refused" };
  if (!response.ok) return { status: "unavailable", reason: `http_${response.status}` };
  let body: { answers?: Record<string, { type?: string; noul?: number; choice?: string; probabilities?: Record<string, number> }>; model?: string };
  try { body = await response.json() as typeof body; } catch { return { status: "unavailable", reason: "invalid_response" }; }
  if (!body?.answers || typeof body.answers !== "object") return { status: "unavailable", reason: "invalid_response" };
  const answers = Object.fromEntries(Object.entries(body.answers).map(([id, a]) => {
    if (a?.type === "noul" && typeof a.noul === "number") return [id, { type: "boolean", probabilityTrue: a.noul }];
    if (a?.type === "choice" && typeof a.choice === "string") return [id, { type: "choice", choice: a.choice, probabilities: a.probabilities ?? {} }];
    return [id, undefined];
  }));
  return { status: "ok", result: { model: typeof body.model === "string" ? body.model : options.model, answers } };
}

const maxSeen = 100;
const names = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length <= maxSkillNameChars).slice(0, maxSeen) : []);

/** Reads a hint request's params: the message, the agent's previous reply, and what the conversation was hinted and loaded, when the harness has them. */
export function parseHintRequest(params: unknown): HintRequest | null {
  const row = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
  if (typeof row.message !== "string" || !row.message.trim()) return null;
  const seen = row.seen && typeof row.seen === "object" && !Array.isArray(row.seen) ? row.seen as Record<string, unknown> : null;
  return {
    message: row.message.slice(0, maxMessageChars),
    ...(typeof row.previous === "string" && row.previous.trim() ? { previous: row.previous.slice(-maxPreviousChars) } : {}),
    ...(seen ? { seen: { hinted: names(seen.hinted), loaded: names(seen.loaded) } } : {}),
  };
}

const predictBudgetMs = 3_500;

export async function predictOpenAI(prompt: string, config: PredictConfig, options: { signal: AbortSignal; fetchImpl?: typeof fetch }): Promise<Predicted> {
  try {
    const key = config.key_file ? await readKey(config.key_file) : null;
    const response = await (options.fetchImpl ?? fetch)(`${config.base_url}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model: config.model, messages: [{ role: "user", content: prompt }], temperature: 0 }),
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(predictBudgetMs)]),
      redirect: "error",
    });
    if (!response.ok) return null;
    const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
    const text = body?.choices?.[0]?.message?.content;
    if (typeof text !== "string") return null;
    const json = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Predicted;
    return json && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}

/** The whole hint for one message over the skills this harness may see. Never throws: a failure is an answer that says so. */
export async function answerHint(request: HintRequest, skills: HintSkill[], config: HintConfig | null,
  options: { signal: AbortSignal; fetchImpl?: typeof fetch; calls?: HintCalls }): Promise<HintAnswer> {
  if (!config) return { status: "unavailable", reason: "hint_not_configured" };
  try {
    const key = await readKey(config.key_file);
    const hint = await loadHintModule();
    const evaluate = (input: unknown) => evaluateTypeSafe(input as Parameters<typeof evaluateTypeSafe>[0], { key, model: config.model, signal: options.signal, fetchImpl: options.fetchImpl, baseUrl: config.base_url });
    const predictConfig = config.predict;
    const predict = predictConfig
      ? (input: { message: string; previous: string; candidates: unknown[] }) => predictOpenAI(hint.predictPrompt(input), predictConfig, options)
      : undefined;
    const chosen = await hint.chooseSkill({ message: request.message, previous: request.previous ?? "", skills, evaluate, ...(predict ? { predict } : {}), ...(request.seen ? { seen: request.seen } : {}) });
    if (chosen.error || !chosen.decision) return { status: "unavailable", reason: "decision_model_failed", detail: chosen.error ?? "no_decision" };
    return {
      status: "ok", ...chosen.decision, text: hint.hintText(chosen.decision, options.calls), model: chosen.model ?? config.model, rubric_version: hint.rubricVersion, calls: chosen.calls,
      ...(chosen.signals ? { signals: chosen.signals } : {}), ...(predictConfig ? { predict_model: predictConfig.model } : {}),
    };
  } catch (error) {
    const reason = (error as Error)?.message;
    return { status: "unavailable", reason: typeof reason === "string" && /^hint_[a-z_]+$/.test(reason) ? reason : "hint_failed" };
  }
}
