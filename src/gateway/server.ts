import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { header, isLocalOrigin } from "../http-origin.js";
import { findHarness } from "./registry.js";
import { handleVaultMcp, requestVersion } from "../vault/mcp.js";
import { allowOf, nothing, readScope } from "./scope.js";
import { agentOf, narrow, parseView } from "./view.js";
import { readTerms } from "../vault/terms.js";
import { everything, OwnerVault } from "../vault/skills.js";
import { readStore } from "../vault/type-store.js";
import { readLedger } from "../pins/ledger.js";
import { listCap } from "../vault/mcp-skills.js";
import { isHintTrigger, skillChangeActions, skillChangeSources, usageRecorder, type HintTrigger } from "./usage.js";
import { answerHint, hintMethod, parseHintRequest, readHintConfig } from "./hint.js";
import { claudeHintCalls, codexHintCalls, defaultMcpName } from "./router-skill.js";
import type { HintSkill } from "../vault/skills.js";

const maxBody = 1024 * 1024;
const maxVaults = 8;

function send(response: ServerResponse, status: number, body?: unknown, extra: Record<string, string> = {}): void {
  if (response.headersSent) { response.destroy(); return; }
  const payload = body === undefined ? "" : `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
    ...extra,
  });
  response.end(payload);
}

/** 413, then close: the rest of an oversized upload is never read. */
function tooLarge(request: IncomingMessage, response: ServerResponse): void {
  response.once("finish", () => request.destroy());
  send(response, 413, { schema_version: "theangryskills.gateway.v1", status: "denied", reason: "body_too_large" }, { Connection: "close" });
}

const denied = (response: ServerResponse, status: number, reason: string) =>
  send(response, status, { schema_version: "theangryskills.gateway.v1", status: "denied", reason });

function hostAllowed(hostHeader: string): boolean {
  const name = hostHeader.startsWith("[") ? hostHeader.slice(0, hostHeader.indexOf("]") + 1) : hostHeader.split(":")[0];
  return name === "127.0.0.1" || name === "localhost";
}

function bearer(request: IncomingMessage): string {
  const match = /^Bearer ([0-9a-f]{64})$/.exec(header(request.headers, "authorization"));
  return match?.[1] ?? "";
}

/**
 * Reads the body up to maxBody. On overflow it stops collecting and reports `null` without destroying the socket,
 * so the caller can still send its 413 before closing the connection.
 */
function readBody(request: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflowed = false;
    request.on("data", (chunk: Buffer | string) => {
      if (overflowed) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.length;
      if (size > maxBody) { overflowed = true; chunks.length = 0; resolve(null); return; }
      chunks.push(buffer);
    });
    request.on("end", () => { if (!overflowed) resolve(Buffer.concat(chunks)); });
    request.on("error", reject);
  });
}

function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

const revoked = Symbol("revoked");
/** A hint's decision model takes seconds: it runs after the queue, on what the queue handed over, so it never holds other calls. */
const hintWork = Symbol("hintWork");
const hintBudgetMs = 7_000;

/**
 * Each hint spends the operator's model key, so one harness token may not run more than a few at once or many in a minute.
 * `take` returns the release for the slot, or null when the harness is over either limit (the caller answers `hint_busy`).
 */
function hintLimiter() {
  const limits = { inFlight: 4, perMinute: 60 };
  const now = () => Date.now();
  const load = new Map<string, { inFlight: number; starts: number[] }>();
  return {
    take(harness: string): (() => void) | null {
      const entry = load.get(harness) ?? { inFlight: 0, starts: [] };
      entry.starts = entry.starts.filter((at) => now() - at < 60_000);
      if (entry.inFlight >= limits.inFlight || entry.starts.length >= limits.perMinute) return null;
      entry.inFlight += 1;
      entry.starts.push(now());
      load.set(harness, entry);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        entry.inFlight -= 1;
        if (entry.inFlight === 0 && entry.starts.length === 0) load.delete(harness);
      };
    },
  };
}

const isHint = (message: unknown) => typeof message === "object" && message !== null && (message as { method?: unknown }).method === hintMethod;
export const hintRecordMethod = "theangryskills/hint_record";
const isHintRecord = (message: unknown) => typeof message === "object" && message !== null && (message as { method?: unknown }).method === hintRecordMethod;
const triggerOf = (params: unknown): HintTrigger | null => {
  const trigger = params && typeof params === "object" && !Array.isArray(params) && "trigger" in params ? params.trigger : null;
  return isHintTrigger(trigger) ? trigger : null;
};
/** A harness's plugin reports a change to the harness's own skills (OpenClaw's skill_changed): observed, never acted on. */
export const skillChangedMethod = "theangryskills/skill_changed";
const isSkillChanged = (message: unknown) => typeof message === "object" && message !== null && (message as { method?: unknown }).method === skillChangedMethod;

export type Gateway = { server: Server; port: number; close(): Promise<void> };

export async function startGateway(options: { gatewayDir: string; port: number }): Promise<Gateway> {
  const enqueue = serialQueue();
  const hintLimit = hintLimiter();
  const vaults = new Map<string, OwnerVault>();
  const usage = usageRecorder(options.gatewayDir);

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!hostAllowed(header(request.headers, "host"))) return denied(response, 403, "transport_denied");
    const origin = header(request.headers, "origin").trim();
    if (origin && !isLocalOrigin(origin)) return denied(response, 403, "transport_denied");
    if (new URL(request.url ?? "/", "http://127.0.0.1").pathname !== "/mcp") return denied(response, 404, "not_found");
    if (request.method !== "POST") return send(response, 405, { status: "denied", reason: "method_not_allowed" }, { Allow: "POST" });

    const token = bearer(request);
    const harness = token ? await findHarness(options.gatewayDir, token) : null;
    if (!harness) return denied(response, 401, "token_required");
    if (!/^application\/json(?:\s*;|$)/i.test(header(request.headers, "content-type"))) return denied(response, 415, "json_required");

    const declared = Number(header(request.headers, "content-length"));
    if (Number.isFinite(declared) && declared > maxBody) return tooLarge(request, response);
    const bytes = await readBody(request);
    if (!bytes) return tooLarge(request, response);
    let message: unknown;
    try { message = JSON.parse(bytes.toString("utf8")); } catch { return denied(response, 400, "invalid_request"); }
    if (Array.isArray(message)) return denied(response, 400, "batch_unsupported");
    // 2026-07-28 repeats the version in a header; the two must agree (the transport's HeaderMismatch)
    const said = header(request.headers, "mcp-protocol-version").trim();
    const carried = requestVersion(message);
    if (said && typeof carried === "string" && carried !== "invalid" && said !== carried) {
      const { id } = message as { id?: unknown };
      return send(response, 400, { jsonrpc: "2.0", id: id ?? null, error: { code: -32020, message: "Header mismatch: MCP-Protocol-Version does not match the request" } });
    }

    // Revocation is judged when the work runs, not when the request arrived: a body that was still uploading, or a
    // request waiting in the queue, must not outlive the token that admitted it.
    const reply = await enqueue(async () => {
      const current = await findHarness(options.gatewayDir, token);
      if (!current || current.id !== harness.id) return revoked;
      // Most recently used last; a revoked or abandoned root ages out instead of keeping its snapshot forever.
      const vault = vaults.get(current.vault_root) ?? new OwnerVault(current.vault_root, () => readStore(options.gatewayDir), () => readTerms(options.gatewayDir));
      vaults.delete(current.vault_root);
      vaults.set(current.vault_root, vault);
      while (vaults.size > maxVaults) vaults.delete(vaults.keys().next().value as string);
      // the harness's scope, read on every call so a change from the CLI applies at once; an unreadable one shows nothing, never everything
      const scoped = await readScope(options.gatewayDir, current.id).then(allowOf, () => nothing);
      // the calling agent's own view, when its harness sends one, narrows the scope further
      const carriedParams = message && typeof message === "object" && "params" in message ? message.params : undefined;
      const view = parseView(carriedParams);
      const allow = view === null ? scoped : narrow(scoped ?? everything, view);
      const agent = agentOf(carriedParams);
      const trigger = triggerOf(carriedParams);
      if (isHint(message)) {
        await vault.refresh();
        return { [hintWork]: { skills: vault.hintLibrary(allow), host: current.host, harness: current.id, agent, trigger } };
      }
      if (isHintRecord(message)) {
        const { id, params } = message as { id?: unknown; params?: unknown };
        const row = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
        const folderOf = (name: unknown) => {
          if (typeof name !== "string") return null;
          const found = vault.byName(name, allow);
          return "skill" in found ? found.skill.folder : null;
        };
        const action = row.action;
        if (action !== "hint" && action !== "search" && action !== "quiet" && action !== "skipped") return { jsonrpc: "2.0", id: id ?? null, result: { status: "invalid_request", reason: "action_required" } };
        usage.recordHint({
          host: current.host, harness: current.id, agent, rubric: typeof row.rubric_version === "string" ? row.rubric_version : "unknown", model: typeof row.model === "string" ? row.model : null,
          action, folder: folderOf(row.skill), leads: [...(Array.isArray(row.leads) ? row.leads : []), row.rival].map(folderOf).filter((f): f is string => Boolean(f)),
          why: typeof row.why === "string" ? row.why : null, signals: row.signals, calls: typeof row.calls === "number" ? row.calls : undefined, trigger,
        });
        return { jsonrpc: "2.0", id: id ?? null, result: { status: "ok" } };
      }
      if (isSkillChanged(message)) {
        const { id, params } = message as { id?: unknown; params?: unknown };
        const row = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
        const action = skillChangeActions.find((known) => known === row.action);
        const source = skillChangeSources.find((known) => known === row.source);
        if (!action || !source || typeof row.name !== "string") return { jsonrpc: "2.0", id: id ?? null, result: { status: "invalid_request", reason: "change_required" } };
        const optional = (value: unknown) => (typeof value === "string" ? value : null);
        usage.recordSkillChange({
          host: current.host, harness: current.id, action, source, name: row.name, workspace: optional(row.workspace),
          agents: Array.isArray(row.agents) ? row.agents.filter((agent): agent is string => typeof agent === "string") : [],
          version: optional(row.version), content_sha256: optional(row.content_sha256),
        });
        return { jsonrpc: "2.0", id: id ?? null, result: { status: "ok" } };
      }
      const listing = message && typeof message === "object" && "method" in message && message.method === "skills/list";
      // skills/list order: the pins of its kind of harness (pins are kept per skills folder, so per host), then what this harness used last; an unreadable ledger only loses the pin order
      const hot = listing ? [...new Set([...await readLedger(options.gatewayDir, current.host).then((ledger) => [...ledger?.links.keys() ?? []].sort(), () => []), ...usage.recent(current.id, listCap)])] : [];
      return handleVaultMcp(message, vault, (use) => usage.record({ host: current.host, harness: current.id, agent, ...use }), { allow, hot });
    });
    if (reply === revoked) return denied(response, 401, "token_required");
    if (reply && typeof reply === "object" && hintWork in reply) {
      const { id, params } = message as { id?: unknown; params?: unknown };
      const request = parseHintRequest(params);
      if (!request) return send(response, 200, { jsonrpc: "2.0", id: id ?? null, result: { status: "invalid_request", reason: "message_required" } });
      const work = (reply as { [hintWork]: { skills: HintSkill[]; host: string; harness: string; agent: string | null; trigger: HintTrigger | null } })[hintWork];
      const release = hintLimit.take(work.harness);
      if (!release) return send(response, 200, { jsonrpc: "2.0", id: id ?? null, result: { status: "unavailable", reason: "hint_busy" } });
      let result;
      const started = Date.now();
      try {
        const config = await readHintConfig(options.gatewayDir).catch((error: Error) => error);
        const calls = work.host === "claude" ? claudeHintCalls(defaultMcpName) : work.host === "codex" ? codexHintCalls(defaultMcpName) : undefined;
        result = config instanceof Error
          ? { status: "unavailable" as const, reason: config.message }
          : await answerHint(request, work.skills, config, { signal: AbortSignal.timeout(hintBudgetMs), calls });
      } finally {
        release();
      }
      if (result.status === "ok") {
        const folderOf = new Map(work.skills.map((skill) => [skill.name, skill.folder]));
        usage.recordHint({
          host: work.host, harness: work.harness, agent: work.agent, rubric: result.rubric_version, model: result.model, predict_model: result.predict_model ?? null, action: result.action,
          folder: result.skill ? folderOf.get(result.skill) ?? null : null, leads: [...(result.leads ?? []), ...(result.rival ? [result.rival] : [])].map((lead) => folderOf.get(lead)).filter((f): f is string => Boolean(f)),
          why: result.why ?? null, signals: result.signals, calls: result.calls, ms: Date.now() - started, trigger: work.trigger,
        });
      }
      return send(response, 200, { jsonrpc: "2.0", id: id ?? null, result });
    }
    if (reply === undefined) return send(response, 202);
    // an unknown method is HTTP 404 on 2026-07-28; older clients keep the 200 they always had
    const unknownMethod = carried !== null && (reply as { error?: { code?: unknown } }).error?.code === -32601;
    send(response, unknownMethod ? 404 : 200, reply);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => send(response, 500, { schema_version: "theangryskills.gateway.v1", status: "unavailable", reason: "gateway_operation_failed" }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  return {
    server,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve) => { server.close(() => { usage.close().then(() => resolve(), () => resolve()); }); server.closeAllConnections(); }),
  };
}
