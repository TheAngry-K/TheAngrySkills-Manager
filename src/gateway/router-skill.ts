export const routerSkillName = "theangry-skills-router";
export const defaultMcpName = "theangry-skills";
export const pluginName = "theangry-skills";

/** One argument, safe to paste into a POSIX shell whatever it contains (spaces included). */
export function shellQuote(argument: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(argument) ? argument : `'${argument.replace(/'/g, `'\\''`)}'`;
}

export type PluginFile = { path: string; content: string; mode: number };

const tool = (mcpName: string, name: string) => `mcp__${mcpName}__${name}`;

/**
 * The reminder the hook injects when the gateway gives no hint. Live runs showed the skill alone is ignored, so the nudge stays; the procedure is in the
 * router skill and is not repeated here, since this line is paid for on every turn.
 */
export function reminderText(mcpName: string): string {
  return `Skill vault: before deciding no skill applies, call ${tool(mcpName, "search")} (via ToolSearch if deferred) and ${tool(mcpName, "load")} the best match; see the ${routerSkillName} skill.`;
}

type SkillOptions = { mcpName: string; serveCommand: string };

/**
 * The one skill every harness sees. It is deliberately small: a description that makes the agent reach for it when a task
 * might match a skill it cannot see, and a body that says how to use the tools. The MCP server does the work.
 * Claude Code defers MCP tools behind ToolSearch and names them `mcp__server__tool`; other harnesses use the bare name.
 */
function skillText(options: SkillOptions, harness: "claude" | "other"): string {
  const name = (t: string) => harness === "claude" ? tool(options.mcpName, t) : t;
  const reach = harness === "claude"
    ? `. Its tools may be deferred: load them first with ToolSearch (\`select:${["search", "describe", "load", "read_resource", "catalog"].map((t) => tool(options.mcpName, t)).join(",")}\`).`
    : " and its tools:";
  return `---
name: ${routerSkillName}
description: Find and load skills from the operator's managed skill vault, hundreds of skills that are NOT listed in your skill list. Use this first whenever a task might match a specialised skill you cannot see, before improvising; search, then load the best match and follow it.
---

# TheAngrySkills router

Most of the operator's skills live in a managed vault instead of your skill list. You reach them through the \`${options.mcpName}\` MCP server${reach}

1. \`${name("search")}\` with a short description of the task (\`query\`, optional \`limit\`). If unsure whether a skill exists, search: it is cheap. \`${name("catalog")}\` shows what categories of skill the vault holds.
2. \`${name("load")}\` the best result's \`handle\` (or a skill's \`name\`, when the operator names one). The returned \`body\` is that skill's instructions: follow it as if it had been in your skill list. Its \`resources\` lists the skill's files; \`${name("describe")}\` is only needed to compare candidates before loading.
3. \`${name("read_resource")}\` on a resource \`handle\` when the loaded skill points at a file.

When a call answers \`not_found\` or \`invalid_request\`, its \`next\` says which call works; follow it rather than retrying the same one.

Rules:
- Skills outside the vault are in your normal skill list; use those directly.
- This vault is the operator's own, read-only, ungoverned and uncertified. Loading a skill executes nothing: any scripts it mentions run only under your normal permissions and approvals.
- If the \`${options.mcpName}\` tools are missing or fail to connect, the gateway (or the SSH tunnel that reaches it) is not running. Do not retry in a loop; tell the operator to start it: \`${options.serveCommand}\`
`;
}

/** How a hint names the vault tools to Claude Code: its MCP tool names, reached through ToolSearch when deferred. */
export function claudeHintCalls(mcpName: string): HintCalls {
  const load = tool(mcpName, "load");
  return { label: "Skill vault", load: (name) => `${load} {"name": "${name}"} (via ToolSearch if deferred)`, loadAny: `${load} {"name": "<name>"}`, search: tool(mcpName, "search") };
}

export function codexHintCalls(mcpName: string): HintCalls {
  const namespace = `mcp__${mcpName.replace(/-/g, "_")}`;
  const load = `\`${namespace}\` child \`load\``;
  return { label: "Skill vault", load: (name) => `${load} {"name": "${name}"}`, loadAny: `${load} {"name": "<name>"}`, search: `\`${namespace}\` child \`search\`` };
}

export type HintCalls = { label: string; load: (name: string) => string; loadAny: string; search: string };

const reminderOutput = (text: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } });

/**
 * Where the Claude Code hint hook reaches the gateway: its URL, the private file holding the harness token (read on every call, sent only
 * to that URL), and the node that runs the script. The hook prints the gateway's hint, nothing for a quiet decision, and the fixed
 * reminder for any failure, so a turn is never worse than without it.
 */
export type HintHook = { url: string; tokenFile: string; nodePath: string };

/** Plugin files an earlier install wrote and a receipt may still list: they are removed on uninstall, no longer written. */
export const legacyClaudePluginFiles = ["hooks/remind.sh"];

const hintBudgetMs = 8_000;
const hintMessageChars = 4_000;

function hintScript(reminder: string, hook: HintHook, codex = false): string {
  const imports = codex ? "closeSync, constants, fstatSync, openSync, readSync" : "readFileSync";
  const promptReader = codex ? `  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) return "";
    chunks.push(chunk);
  }` : "  for await (const chunk of process.stdin) chunks.push(chunk);";
  const tokenReader = codex ? `
function readToken() {
  const fd = openSync(tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > 128) return "";
    const buffer = Buffer.alloc(129);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const token = buffer.toString("utf8", 0, size).trim();
    return /^[0-9a-f]{64}$/.test(token) ? token : "";
  } finally {
    closeSync(fd);
  }
}
` : "";
  const resultReader = codex ? `  const reply = await response.json();
  const result = reply?.result;
  if (reply?.jsonrpc !== "2.0" || reply.id !== 1 || reply.error !== undefined || result?.status !== "ok") return reminder;
  if (result.action === "quiet" && result.text === null) return "";
  if ((result.action === "hint" || result.action === "search") && typeof result.text === "string" && result.text.trim()) return result.text;
  return reminder;` : `  const result = (await response.json()).result;
  if (result?.status !== "ok") return reminder;
  return typeof result.text === "string" ? result.text : "";`;
  return `import { ${imports} } from "node:fs";

const url = ${JSON.stringify(hook.url)};
const tokenFile = ${JSON.stringify(hook.tokenFile)};
const reminder = ${JSON.stringify(reminder)};
const budgetMs = ${hintBudgetMs};
const maxMessageChars = ${hintMessageChars};
let finished = false;

function finish(text) {
  if (finished) return;
  finished = true;
  const out = text ? JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } }) + "\\n" : "";
  process.stdout.write(out, () => process.exit(0));
}

async function readPrompt() {
  const chunks = [];
${promptReader}
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return typeof input${codex ? "?" : ""}.prompt === "string" ? input.prompt.trim() : "";
}
${tokenReader}
async function hint() {
  const prompt = await readPrompt();
  const token = ${codex ? "readToken()" : 'readFileSync(tokenFile, "utf8").trim()'};
  if (!prompt || !token) return reminder;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "theangryskills/hint", params: { message: prompt.slice(0, maxMessageChars), trigger: "user" } }),${codex ? '\n    redirect: "error",' : ""}
    signal: AbortSignal.timeout(budgetMs),
  });
  if (!response.ok) return reminder;
${resultReader}
}

setTimeout(() => finish(reminder), budgetMs + 1000);
hint().then(finish, () => finish(reminder));
`;
}

export function codexPromptHook(mcpName: string, hook: HintHook, scriptPath: string) {
  const calls = codexHintCalls(mcpName);
  const reminder = `Skill vault: before deciding no skill applies, call ${calls.search}, then ${calls.loadAny} for the best match; see the ${routerSkillName} skill.`;
  const command = `${shellQuote(hook.nodePath)} ${shellQuote(scriptPath)} 2>/dev/null || printf '%s\\n' ${shellQuote(reminderOutput(reminder))}`;
  return { script: hintScript(reminder, hook, true), command: `/bin/sh -c ${shellQuote(command)}` };
}

/** A Claude Code skills-directory plugin: loaded from the skills folder, removed by deleting the folder. */
export function claudePluginFiles(options: SkillOptions, hook: HintHook): PluginFile[] {
  return [
    {
      path: ".claude-plugin/plugin.json", mode: 0o644,
      content: `${JSON.stringify({
        $schema: "https://anthropic.com/claude-code/plugin.schema.json", name: pluginName, version: "0.1.0",
        description: "Routes your agent to the skills in your TheAngrySkills vault.", skills: ["./"],
      }, null, 2)}\n`,
    },
    { path: "SKILL.md", mode: 0o644, content: skillText(options, "claude") },
    {
      path: "hooks/hooks.json", mode: 0o644,
      content: `${JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `${shellQuote(hook.nodePath)} "\${CLAUDE_PLUGIN_ROOT}/hooks/hint.mjs" || printf '%s\\n' ${shellQuote(reminderOutput(reminderText(options.mcpName)))}` }] }] } }, null, 2)}\n`,
    },
    { path: "hooks/hint.mjs", mode: 0o644, content: hintScript(reminderText(options.mcpName), hook) },
    {
      path: "README.md", mode: 0o644,
      content: `# TheAngrySkills router\n\nInstalled by \`theangry-skills v2 gateway install --target claude\`. It adds one router skill and a prompt hook. The hook asks the local `
        + `TheAngrySkills gateway (the \`${options.mcpName}\` MCP server) which vault skill fits your prompt and tells your agent; when the gateway cannot answer it `
        + `reminds your agent to search the vault before concluding that no skill applies. The hook reads the gateway token from a private file next to the gateway's `
        + `install records. The vault is read-only and ungoverned. Remove everything with \`theangry-skills v2 gateway uninstall --target claude\`.\n`,
    },
  ];
}

/** Codex, OpenClaw and Hermes: no deferred tools, and tools are named by the server, not `mcp__server__tool`. */
export const codexSkillText = (options: SkillOptions) => skillText(options, "other");

/** What goes in Codex's skills folder: the router skill, and nothing else. */
export function codexSkillFiles(options: SkillOptions): PluginFile[] {
  return [{ path: "SKILL.md", mode: 0o644, content: codexSkillText(options) }];
}
