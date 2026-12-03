import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { chooseSkill, hintText, rubricVersion } from "./hint.js";

const id = "theangry-skills";
// The source OpenClaw's plugin SDK accepts for a skill that is not bundled. A vault skill is told apart by its file path.
const skillSource = "workspace";
const standInVaultRoot = "/theangryskills-vault";
const usageDefaultLimit = 20;
const usageMaxLimit = 100;
const requestTimeoutMs = 30_000;
const libraryMethod = "theangryskills/library";
const hintMethod = "theangryskills/hint";
const hintRecordMethod = "theangryskills/hint_record";
const skillChangedMethod = "theangryskills/skill_changed";
const viewKey = "theangryskills/view";
const libraryMaxAgeMs = 60_000;
const hintTimeoutMs = 8_000;
const startHint = "Start the local gateway using the macOS install guide (docs/install.md).";

const guidance = [
  "The operator's skill vault holds hundreds of skills that are not in your skill list.",
  "Before you decide no skill applies, search it with `vault_search` (a short description of the task), load the best match with `vault_load` and follow its body.",
  "Read a file the loaded skill points at with `vault_read`.",
  "When asked which skills are used most, `vault_usage` answers for the vault's skills.",
  "When a call fails, follow the `next` field of its answer.",
].join(" ");

const handleOrName = {
  type: "object",
  properties: {
    handle: { type: "string", description: "A skill handle from vault_search." },
    name: { type: "string", description: "A skill's folder or name, when you already know it, instead of a handle." },
  },
  additionalProperties: false,
};

/** One entry per tool: the gateway tool it forwards to, and what the model sees. */
const toolDefinitions = [
  {
    name: "vault_search",
    gatewayTool: "search",
    description: "Find skills in the operator's vault: pass a short description of the task as query. Returns ranked candidates with handles.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "A short description of the task." },
        limit: { type: "number", description: "How many candidates to return (default 10, at most 20)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "vault_load",
    gatewayTool: "load",
    description: "A vault skill's full instructions (body) and its files, by handle from vault_search (or by name). Follow the body as if the skill were in your skill list.",
    parameters: handleOrName,
    records: true,
  },
  {
    name: "vault_read",
    gatewayTool: "read_resource",
    description: "A file that a loaded vault skill points at, by its resource handle from vault_load.",
    parameters: {
      type: "object",
      properties: { handle: { type: "string", description: "A resource handle from vault_load." } },
      required: ["handle"],
      additionalProperties: false,
    },
  },
  {
    name: "vault_usage",
    run: usageReport,
    description: "Which vault skills are used most: use counts and last use per skill, from OpenClaw's own skill memory (all agents on this OpenClaw). Skills in your own skill list that are not in the vault are not counted here.",
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: `How many skills to return, most used first (default ${usageDefaultLimit}, at most ${usageMaxLimit}).` } },
      additionalProperties: false,
    },
  },
];

/** A failure the agent can act on, without a stack trace. */
class VaultError extends Error {
  constructor(message) {
    super(message);
    this.name = "VaultError";
    this.stack = message;
  }
}

function readConfig(raw) {
  const config = raw && typeof raw === "object" ? raw : {};
  const missing = ["gatewayUrl", "tokenFile"].filter((key) => typeof config[key] !== "string" || !config[key].trim());
  if (missing.length) {
    throw new VaultError(`The ${id} plugin is not configured: set ${missing.map((key) => `plugins.entries.${id}.config.${key}`).join(", ")}.`);
  }
  const vaultRoot = typeof config.vaultRoot === "string" && config.vaultRoot.trim() ? config.vaultRoot : standInVaultRoot;
  // The skill hint is on unless turned off: it only runs where the agent has a decision model.
  const hintLog = typeof config.hintLog === "string" && config.hintLog.trim() ? config.hintLog : null;
  // Where the hint's decision comes from: the agent's decision model, else the gateway's (auto); or only one of them.
  const hintSource = ["native", "gateway"].includes(config.hintSource) ? config.hintSource : "auto";
  return { gatewayUrl: config.gatewayUrl, tokenFile: config.tokenFile, vaultRoot, hint: config.hint !== false, hintLog, hintSource };
}

async function readToken(tokenFile) {
  let text;
  try {
    text = await readFile(tokenFile, "utf8");
  } catch (error) {
    throw new VaultError(`Cannot read the gateway token file ${tokenFile} (${error?.code ?? "unreadable"}). Enroll this harness and write its token there, then retry.`);
  }
  const token = text.trim();
  if (!token) throw new VaultError(`The gateway token file ${tokenFile} is empty. Enroll this harness and write its token there, then retry.`);
  return token;
}

/**
 * What this agent can see, by OpenClaw's own rules: a skill switched off in `skills.entries`, one the agent's `skills` list (else
 * `agents.defaults.skills`) leaves out, or one only a person may start (`disable-model-invocation`) is not offered to it. Sent to the
 * gateway with every call; it can only narrow what the harness's scope allows.
 */
export function viewFor(cfg, agentId) {
  const entries = cfg?.skills?.entries && typeof cfg.skills.entries === "object" ? cfg.skills.entries : {};
  const except = Object.entries(entries).filter(([, entry]) => entry?.enabled === false).map(([key]) => key).sort();
  const id = typeof agentId === "string" ? agentId.trim().toLowerCase() : "";
  const roster = cfg?.agents?.entries ?? cfg?.agents?.list;
  const agent = !id || !roster || typeof roster !== "object" ? undefined
    : Array.isArray(roster) ? roster.find((row) => typeof row?.id === "string" && row.id.trim().toLowerCase() === id)
      : Object.entries(roster).find(([key]) => key.trim().toLowerCase() === id)?.[1];
  const filter = agent && Object.hasOwn(agent, "skills") ? agent.skills : cfg?.agents?.defaults?.skills;
  const only = Array.isArray(filter) ? [...new Set(filter.filter((name) => typeof name === "string").map((name) => name.trim()).filter(Boolean))].sort() : null;
  return { ...(only ? { only } : {}), except, model_invocable: true, ...(/^[a-z0-9_-]{1,64}$/.test(id) ? { agent: id } : {}) };
}

/**
 * The agents whose workspace is `workspaceDir`, by OpenClaw's own resolver: the event names the workspace, not the agent. With no
 * agents configured, OpenClaw runs one, `main`.
 */
function agentsFor(api, cfg, workspaceDir) {
  const roster = cfg?.agents?.entries ?? cfg?.agents?.list;
  const listed = !roster || typeof roster !== "object" ? []
    : Array.isArray(roster) ? roster.map((row) => row?.id).filter((agentId) => typeof agentId === "string") : Object.keys(roster);
  const ids = listed.length ? listed : ["main"];
  const resolve = api.runtime?.agent?.resolveAgentWorkspaceDir;
  if (typeof resolve !== "function") return [];
  const target = path.resolve(workspaceDir);
  return ids.filter((agentId) => {
    try { return path.resolve(resolve(cfg, agentId)) === target; } catch { return false; }
  }).sort();
}

/**
 * Tells the gateway what OpenClaw changed in an agent's own skills (a ClawHub install or update, a Workshop skill, a removal), so
 * the manager sees it. Only installs that go through the Gateway raise this; a CLI install is found by reading the workspaces
 * instead. A change outside every agent's workspace (the staging copy a library import makes) is not an agent's, and is not sent.
 */
async function reportSkillChange(api, event, ctx) {
  const artifact = event?.after ?? event?.before;
  const workspaceDir = ctx?.workspaceDir;
  if (!artifact?.name || typeof workspaceDir !== "string") return;
  try {
    const agents = agentsFor(api, currentConfig(api), workspaceDir);
    if (!agents.length) return;
    const config = readConfig(api.pluginConfig);
    await rpcCall(config, skillChangedMethod, {
      action: event.action, source: event.source, name: artifact.skillKey ?? artifact.name,
      workspace: path.basename(workspaceDir), agents,
      version: artifact.revision?.sourceVersion ?? artifact.revision?.declaredVersion ?? null,
      content_sha256: artifact.revision?.contentSha256 ?? null,
    }, AbortSignal.timeout(5_000));
  } catch {
    // observing must never fail an install
  }
}

/** The config OpenClaw runs with now: a tool call's own, else the process's current one, else the one the plugin was loaded with. */
function currentConfig(api, ctx) {
  try { return ctx?.getRuntimeConfig?.() ?? ctx?.runtimeConfig ?? ctx?.config ?? api.runtime?.config?.current?.() ?? api.config; } catch { return api.config; }
}

let requestId = 0;

/** One JSON-RPC `tools/call` to the gateway; returns its structuredContent. */
async function callGateway(config, tool, args, view) {
  const body = await rpcCall(config, "tools/call", { name: tool, arguments: args }, undefined, view);
  const result = body?.result?.structuredContent;
  if (!result || typeof result !== "object") throw new VaultError(`The gateway at ${config.gatewayUrl} returned no result for ${tool}.`);
  return result;
}

/** One JSON-RPC request to the gateway, authenticated with the harness token; returns the parsed body. */
async function rpcCall(config, method, params, signal = AbortSignal.timeout(requestTimeoutMs), view) {
  const token = await readToken(config.tokenFile);
  let response;
  try {
    response = await fetch(config.gatewayUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params: view ? { ...params, _meta: { [viewKey]: view } } : params }),
      signal,
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError";
    throw new VaultError(timedOut
      ? `The TheAngrySkills gateway at ${config.gatewayUrl} did not answer within ${requestTimeoutMs / 1000}s. ${startHint}`
      : `Cannot reach the TheAngrySkills gateway at ${config.gatewayUrl}. ${startHint}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new VaultError(`The gateway refused the token in ${config.tokenFile} (HTTP ${response.status}). Re-enroll this harness and write the new token there.`);
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new VaultError(`The gateway at ${config.gatewayUrl} answered HTTP ${response.status} with something that is not JSON-RPC. Check gatewayUrl points at its /mcp endpoint.`);
  }
  if (body?.error) throw new VaultError(`The gateway rejected the call: ${body.error.message ?? "unknown error"}.`);
  return body;
}

/** The library the hint chooses from: every skill this agent may see, cached for a minute per view (the gateway applies both). */
const libraries = new Map();
async function readLibrary(config, signal, view) {
  const key = `${config.gatewayUrl}\0${JSON.stringify(view ?? null)}`;
  const held = libraries.get(key);
  if (held && Date.now() - held.at < libraryMaxAgeMs) return held.skills;
  const result = (await rpcCall(config, libraryMethod, {}, signal, view))?.result;
  if (result?.status !== "ok" || !Array.isArray(result.skills)) throw new VaultError("The gateway returned no skill library.");
  const skills = result.skills.filter((s) => typeof s?.name === "string" && typeof s?.description === "string");
  libraries.delete(key);
  libraries.set(key, { at: Date.now(), skills });
  while (libraries.size > 32) libraries.delete(libraries.keys().next().value);
  return skills;
}

/**
 * What each conversation was hinted and loaded, by OpenClaw's session id (new on /new and /reset). Kept in this process only: a
 * Gateway restart forgets it, which at worst repeats one hint. Bounded, oldest conversation dropped first.
 */
const sessionMemoryTtlMs = 6 * 60 * 60 * 1000;
const maxSessions = 500;
const sessions = new Map();

function triggerOf(ctx) {
  if (typeof ctx?.trigger === "string" && /^[a-z]{1,16}$/.test(ctx.trigger)) return ctx.trigger;
  return typeof ctx?.jobId === "string" && ctx.jobId ? "cron" : undefined;
}

function sessionOf(ctx) {
  const key = ctx?.sessionId ?? ctx?.sessionKey;
  if (typeof key !== "string" || !key) return null;
  const now = Date.now();
  let session = sessions.get(key);
  if (session && now - session.at > sessionMemoryTtlMs) session = undefined;
  sessions.delete(key);
  session ??= { hinted: new Set(), loaded: new Set(), at: now };
  session.at = now;
  sessions.set(key, session);
  if (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value);
  return session;
}

const seenOf = (session) => (session ? { hinted: [...session.hinted], loaded: [...session.loaded] } : null);

/** A message's text: a string, or the text blocks of a content array. */
function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
  return "";
}

/**
 * Before the agent's turn: asks which vault skill fits the operator's message (the agent's decision model, else the gateway's own
 * hint), and adds a line pointing at it. Quiet when nothing fits and whenever anything fails: a hint is help, never a gate.
 */
async function skillHint(api, event, ctx) {
  let config;
  try { config = readConfig(api.pluginConfig); } catch { return undefined; }
  const record = (outcome) => recordHint(config, outcome);
  if (!config.hint) { await record({ outcome: "off" }); return undefined; }
  const native = config.hintSource !== "gateway" && typeof api.runtime?.decisions?.evaluate === "function";
  const viaGateway = config.hintSource !== "native";
  if (!native && !viaGateway) { await record({ outcome: "no_decision_runtime" }); return undefined; }
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  // The explicit current request when the harness gives one (an empty string means none). Without it (a legacy path), the current
  // request is the event's prompt: never the history, whose last user message is the PREVIOUS request.
  const explicit = typeof event?.currentUserMessage === "string";
  const message = explicit ? event.currentUserMessage : typeof event?.prompt === "string" ? event.prompt : "";
  if (!message.trim()) { await record({ outcome: "no_request" }); return undefined; }
  // The agent's last reply before this request: the history holds prior turns only, or ends with this request when it is included.
  const last = messages.at(-1);
  const prior = last?.role === "user" && textOf(last.content).trim() === message.trim() ? messages.slice(0, -1) : messages;
  const previous = textOf([...prior].reverse().find((m) => m?.role === "assistant")?.content);
  const source = `${explicit ? "currentUserMessage" : "prompt"}, ${message.length} chars`;
  const signal = AbortSignal.timeout(hintTimeoutMs);
  const view = viewFor(currentConfig(api), ctx?.agentId);
  const session = sessionOf(ctx);
  const seen = seenOf(session);
  const origin = triggerOf(ctx) ? { trigger: triggerOf(ctx) } : {};
  const failures = [];
  // A skipped turn is reported to the gateway too, so an outage of the judges shows in the decision store. Fire and forget.
  const reportSkip = (reasons) => { rpcCall(config, hintRecordMethod, { action: "skipped", why: skipReason(reasons), rubric_version: rubricVersion, model: null, calls: 0, ...origin }, AbortSignal.timeout(2_000), view).catch(() => {}); };
  try {
    let decision = null;
    let text = null;
    let via = null;
    if (native) {
      // The agent's own decision model first: the harness's choice of model, billing and policy.
      const skills = await readLibrary(config, signal, view);
      const evaluate = (input) => api.runtime.decisions.evaluate(input, { agentId: ctx?.agentId, purpose: "theangryskills.skill-hint", rubricVersion, timeoutMs: hintTimeoutMs, signal });
      const chosen = await chooseSkill({ message: message.slice(0, 4_000), previous, skills, evaluate, seen });
      if (chosen.error) failures.push(`decision model: ${chosen.error}`);
      else {
        decision = chosen.decision; text = hintText(decision); via = "native";
        rpcCall(config, hintRecordMethod, { ...decision, rubric_version: rubricVersion, model: chosen.model ?? null, calls: chosen.calls, ...(chosen.signals ? { signals: chosen.signals } : {}), ...origin }, AbortSignal.timeout(2_000), view).catch(() => {});
      }
    }
    if (!decision && viaGateway) {
      // The gateway's own hint (theangry-skills v2 gateway hint): the same rubric, asked by the gateway with the operator's key.
      const answer = (await rpcCall(config, hintMethod, { message: message.slice(0, 4_000), ...(previous ? { previous } : {}), ...(seen ? { seen } : {}), ...origin }, signal, view))?.result;
      if (answer?.status === "ok") {
        decision = { action: answer.action, ...(answer.skill ? { skill: answer.skill } : {}), ...(answer.leads ? { leads: answer.leads } : {}), ...(answer.why ? { why: answer.why } : {}) };
        text = typeof answer.text === "string" && answer.text ? answer.text : null;
        via = "gateway";
      } else {
        failures.push(`gateway: ${answer?.reason ?? "no_answer"}${answer?.detail ? ` (${answer.detail})` : ""}`);
      }
    }
    if (!decision) {
      api.logger?.info?.(`${id}: skill hint skipped (${failures.join("; ")}; ${source})`);
      await record({ outcome: "skipped", error: failures.join("; "), source });
      reportSkip(failures);
      return undefined;
    }
    if (session && decision.action === "hint") session.hinted.add(decision.skill);
    api.logger?.info?.(`${id}: skill hint ${decision.action}${decision.skill ? ` ${decision.skill}` : ""}${decision.why ? ` (${decision.why})` : ""} via ${via} [${source}]`);
    await record({ outcome: decision.action, via, decision, source, added: Boolean(text), ...(failures.length ? { fell_back_from: failures } : {}) });
    return text ? { prependContext: text } : undefined;
  } catch (error) {
    const why = error?.name === "TimeoutError" ? "timed out" : error?.message ?? String(error);
    api.logger?.info?.(`${id}: skill hint skipped (${why})`);
    await record({ outcome: "skipped", error: [...failures, why].join("; "), source });
    reportSkip([...failures, error?.name === "TimeoutError" ? "timed_out" : "threw"]);
    return undefined;
  }
}

/**
 * The short reason a skipped turn is reported to the gateway: failure codes only ("model: unavailable: transport; gateway:
 * hint_not_configured"), never a detail, a message, or anything that is not a plain lowercase word. At most 60 characters.
 */
function skipReason(reasons) {
  const codes = reasons.map((reason) => String(reason).replace(/\s*\(.*$/s, "").replace(/^decision model/, "model").split(":").map((part) => part.trim()).filter((part) => /^[a-z][a-z0-9_-]{0,30}$/.test(part)).join(": ")).filter(Boolean);
  // Whole codes only: one that would be cut at the store's 60 characters is left out.
  let why = "";
  for (const code of codes) if ((why ? `${why}; ${code}` : code).length <= 60) why = why ? `${why}; ${code}` : code;
  return why || "unknown";
}

/**
 * With `hintLog` set, one JSON line per turn saying what the hint did: off, no decision runtime, no request, skipped (with why), or
 * the decision. Never the request's text. A host that drops plugin log lines (a headless `agent exec`) still leaves this. Best effort.
 */
async function recordHint(config, outcome) {
  if (!config.hintLog) return;
  try { await appendFile(config.hintLog, `${JSON.stringify({ at: new Date().toISOString(), ...outcome })}\n`); } catch { /* a log is never a gate */ }
}

const isFolder = (folder) => typeof folder === "string" && !["", ".", ".."].includes(folder) && path.basename(folder) === folder;
const skillUsageKey = (config, folder) => path.join(config.vaultRoot, folder, "SKILL.md");

/** OpenClaw's own skill memory sees this load as a use of the vault skill. A recording failure never fails the load. */
function recordLoad(api, config, answer) {
  try {
    if (answer.status !== "ok" || !isFolder(answer.folder)) return;
    api.runtime.skills.recordUsed({
      skillFile: skillUsageKey(config, answer.folder),
      skillName: answer.name,
      skillSource,
    });
  } catch (error) {
    api.logger?.warn?.(`${id}: could not record the load in OpenClaw's skill memory: ${error?.message ?? error}`);
  }
}

async function usageReport(api, config, params, view) {
  if (typeof api.runtime?.skills?.readUsage !== "function") {
    return { status: "unavailable", reason: "no_skill_memory", next: "This OpenClaw cannot read its skill memory from a plugin: update OpenClaw." };
  }
  const skills = (await readLibrary(config, AbortSignal.timeout(requestTimeoutMs), view)).filter((skill) => isFolder(skill.folder));
  const files = skills.map((skill) => skillUsageKey(config, skill.folder));
  const { tracked, usage } = await api.runtime.skills.readUsage({ skillFiles: files });
  const used = skills.flatMap((skill, index) => {
    const row = usage.get(files[index]);
    return row ? [{ name: skill.name, uses: row.useCount, last_used_at: new Date(row.lastUsedAtMs).toISOString() }] : [];
  }).sort((a, b) => b.uses - a.uses || b.last_used_at.localeCompare(a.last_used_at) || a.name.localeCompare(b.name));
  const limit = Number.isInteger(params.limit) && params.limit > 0 ? Math.min(params.limit, usageMaxLimit) : usageDefaultLimit;
  return {
    status: "ok", source: "openclaw_skill_memory", tracked, vault_skills: skills.length, used_skills: used.length, skills: used.slice(0, limit),
    ...(tracked ? {} : { note: "This OpenClaw process does not save skill use (only the Gateway does), so these counts leave out its own loads." }),
  };
}

export default {
  id,
  name: "TheAngrySkills vault",
  description: "Search and load skills from the operator's vault through the local gateway.",
  register(api) {
    api.registerTool(
      (ctx) => toolDefinitions.map((definition) => ({
        name: definition.name,
        label: definition.name,
        description: definition.description,
        parameters: definition.parameters,
        // recordUsed attributes the use to the executing tool call, so it must run inside execute.
        async execute(_callId, params) {
          const config = readConfig(api.pluginConfig);
          const view = viewFor(currentConfig(api, ctx), ctx?.agentId);
          const answer = definition.run ? await definition.run(api, config, params ?? {}, view) : await callGateway(config, definition.gatewayTool, params ?? {}, view);
          if (definition.records) {
            recordLoad(api, config, answer);
            if (answer.status === "ok" && typeof answer.name === "string") sessionOf(ctx)?.loaded.add(answer.name);
          }
          return { content: [{ type: "text", text: JSON.stringify(answer) }], details: answer };
        },
      })),
      { names: toolDefinitions.map((definition) => definition.name), promptGuidance: guidance },
    );
    api.on("before_prompt_build", (event, ctx) => skillHint(api, event, ctx), { timeoutMs: hintTimeoutMs + 1_000 });
    api.on("skill_changed", (event, ctx) => reportSkillChange(api, event, ctx), { timeoutMs: 6_000 });
  },
};
