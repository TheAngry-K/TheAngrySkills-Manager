import { constants, promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { isSha256, overlapsVault, resolveLanding } from "./install-common.js";
import { exists, readOwned, unique } from "./owned-file.js";
import { hashToken } from "./registry.js";
import { codexPromptHook, defaultMcpName } from "./router-skill.js";

const event = "UserPromptSubmit";
const maxBytes = 1024 * 1024;
const tokenName = "codex.token";
const scopes = ["file", "hooks", "event", "none"];
const scriptName = (id: string) => "codex-hint-" + id + ".mjs";

type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const digest = (value: unknown) => hashToken(JSON.stringify(value));
const sha = (value: unknown): value is string => typeof value === "string" && isSha256(value);
const missing = (error: unknown) => object(error) && error.code === "ENOENT";

type Snapshot = { text: string | null; mode: number; doc: Row; hooks: Row; groups: unknown[] };
type Binding = { home: string; installs: string; file: string; sha256: string };
export type CodexHookReceipt = {
  version: 1; id: string; binding_sha256: string; group_sha256: string; script_sha256: string;
  previous_sha256: string; created: string; detached?: true;
};
type Plan = { binding: Binding; before: Snapshot; group: Row; script: string; receipt: CodexHookReceipt };

export function isCodexHookReceipt(value: unknown): value is CodexHookReceipt {
  return object(value) && Object.keys(value).length === (value.detached === true ? 8 : 7)
    && value.version === 1 && typeof value.id === "string" && /^[0-9a-f]{24}$/.test(value.id)
    && sha(value.binding_sha256) && sha(value.group_sha256) && sha(value.script_sha256) && sha(value.previous_sha256)
    && typeof value.created === "string" && scopes.includes(value.created) && (value.detached === undefined || value.detached === true);
}

export async function safeCodexHookInstalls(gatewayDir: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(path.join(gatewayDir, "installs"));
    return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
  } catch (error) {
    return missing(error);
  }
}

export async function codexHookBinding(homeDir: string, gatewayDir: string): Promise<Binding> {
  const home = await resolveLanding(homeDir);
  const gateway = await resolveLanding(gatewayDir);
  if (!home || !gateway || !await safeCodexHookInstalls(gateway)) throw new Error("codex_hook_path_unsafe");
  const installs = path.join(gateway, "installs");
  return { home, installs, file: path.join(home, "hooks.json"), sha256: digest([home, gateway]) };
}

function parseDocument(text: string): Row {
  const raw = "rawJSON" in JSON && typeof JSON.rawJSON === "function" ? JSON.rawJSON : undefined;
  const doc: unknown = JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number" || context?.source === JSON.stringify(value)) return value;
    if (!raw || context?.source === undefined) throw new Error("codex_hooks_invalid");
    return raw(context.source);
  });
  const keys = (value: string) => Array.from(value.matchAll(/"(?:[^"\\]|\\.)*"|:/gs)).filter(([token]) => token === ":").length;
  if (!object(doc) || keys(text) !== keys(JSON.stringify(doc))) throw new Error("codex_hooks_invalid");
  return doc;
}

async function readHooks(binding: Binding): Promise<Snapshot> {
  const dir = await fs.lstat(binding.home).catch((error: unknown) => { if (!missing(error)) throw error; return null; });
  if (dir && (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o022) !== 0 || await fs.realpath(binding.home) !== binding.home)) {
    throw new Error("codex_hook_path_unsafe");
  }
  const file = await fs.open(binding.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: unknown) => { if (!missing(error)) throw error; return null; });
  if (file === null) return { text: null, mode: 0o600, doc: {}, hooks: {}, groups: [] };
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 || stat.size > maxBytes) throw new Error("codex_hooks_invalid");
    const bytes = await file.readFile();
    if (bytes.length > maxBytes) throw new Error("codex_hooks_invalid");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const doc = parseDocument(text);
    const hooks = doc.hooks === undefined ? {} : doc.hooks;
    if (!object(hooks)) throw new Error("codex_hooks_invalid");
    const groups: unknown = hooks[event] === undefined ? [] : hooks[event];
    if (!Array.isArray(groups)) throw new Error("codex_hooks_invalid");
    return { text, doc, hooks, groups, mode: stat.mode & 0o777 };
  } finally {
    await file.close();
  }
}

async function writeHooks(binding: Binding, before: Snapshot, doc: Row | null): Promise<void> {
  if (doc === null) {
    if ((await readHooks(binding)).text !== before.text) throw new Error("codex_hooks_changed");
    await fs.unlink(binding.file);
    return;
  }
  const text = JSON.stringify(doc, null, 2) + "\n";
  if (Buffer.byteLength(text) > maxBytes) throw new Error("codex_hooks_invalid");
  const temporary = binding.file + ".tmp-" + unique();
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    const now = await readHooks(binding);
    if (now.text !== before.text) throw new Error("codex_hooks_changed");
    await fs.chmod(temporary, now.mode);
    if (now.text === null) await fs.link(temporary, binding.file);
    else await fs.rename(temporary, binding.file);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

export async function planCodexHook(homeDir: string, gatewayDir: string, url: string, vault: string | null): Promise<Plan> {
  const binding = await codexHookBinding(homeDir, gatewayDir);
  if (vault && [binding.file, binding.installs].some((target) => overlapsVault(target, vault))) throw new Error("codex_hook_path_unsafe");
  if (await exists(path.join(binding.installs, tokenName))) throw new Error("token_file_exists");
  const before = await readHooks(binding);
  const created = before.text === null ? "file" : before.doc.hooks === undefined ? "hooks" : before.hooks[event] === undefined ? "event" : "none";
  const id = randomBytes(12).toString("hex");
  const hook = codexPromptHook(defaultMcpName, { url, tokenFile: path.join(binding.installs, tokenName), nodePath: process.execPath }, path.join(binding.installs, scriptName(id)));
  const group = { hooks: [{ type: "command", command: hook.command }] };
  return { binding, before, group, script: hook.script, receipt: {
    version: 1, id, binding_sha256: binding.sha256, group_sha256: digest(group), script_sha256: hashToken(hook.script), previous_sha256: digest(before.groups), created,
  } };
}

async function publishPrivate(file: string, text: string): Promise<void> {
  const temporary = file + ".tmp-" + unique();
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try { await handle.chmod(0o600); await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await fs.link(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

export async function installCodexHook(plan: Plan, homeDir: string, gatewayDir: string, token: string, started: () => void): Promise<void> {
  const { binding, before, script, group, receipt } = plan;
  if ((await codexHookBinding(homeDir, gatewayDir)).sha256 !== binding.sha256) throw new Error("codex_hook_path_unsafe");
  const now = await readHooks(binding);
  if (now.text !== before.text) throw new Error("codex_hooks_changed");
  started();
  await publishPrivate(path.join(binding.installs, scriptName(receipt.id)), script);
  await publishPrivate(path.join(binding.installs, tokenName), token + "\n");
  await writeHooks(binding, now, { ...now.doc, hooks: { ...now.hooks, [event]: [...now.groups, group] } });
}

async function detach(binding: Binding, hook: CodexHookReceipt): Promise<"removed" | "gone" | "kept"> {
  const current = await readHooks(binding);
  if (current.text === null) return "gone";
  const marker = scriptName(hook.id);
  const serialized = JSON.stringify(current.doc);
  const first = serialized.indexOf(marker);
  if (first < 0) return current.hooks[event] === undefined || digest(current.groups) === hook.previous_sha256 ? "gone" : "kept";
  const matches = current.groups.map((group, i) => digest(group) === hook.group_sha256 && JSON.stringify(group).includes(marker) ? i : -1).filter((i) => i >= 0);
  if (first !== serialized.lastIndexOf(marker) || matches.length !== 1) return "kept";
  current.groups.splice(matches[0]!, 1);
  if (current.groups.length === 0 && hook.created !== "none") delete current.hooks[event];
  if (Object.keys(current.hooks).length === 0 && (hook.created === "file" || hook.created === "hooks")) delete current.doc.hooks;
  await writeHooks(binding, current, hook.created === "file" && Object.keys(current.doc).length === 0 ? null : current.doc);
  return "removed";
}

async function removePrivate(file: string, expected: string, normalize: (text: string) => string): Promise<"removed" | "gone" | "kept"> {
  const owned = await readOwned(file);
  if (!owned) return "gone";
  if (hashToken(normalize(owned.text)) !== expected) return "kept";
  await fs.unlink(file);
  return "removed";
}

export async function removeCodexHook(binding: Binding, hook: CodexHookReceipt, tokenHash: string, removed: string[], kept: string[]): Promise<boolean> {
  if (!await safeCodexHookInstalls(path.dirname(binding.installs))) {
    kept.push("hook_installs_unsafe_kept");
    return false;
  }
  const group = hook.detached ? "gone" : await detach(binding, hook).catch(() => "unreadable");
  if (group === "kept") kept.push("hook_group_changed_kept");
  else if (group === "unreadable") kept.push("hook_group_not_removed");
  else removed.push(group === "removed" ? "hook_group" : "hook_group_already_gone");
  const clean = async (label: string, file: string, sha256: string, normalize: (text: string) => string) => {
    const result = await removePrivate(path.join(binding.installs, file), sha256, normalize).catch(() => "unreadable");
    if (result === "removed") removed.push(label);
    else if (result === "kept") kept.push(label + "_changed_kept");
    else if (result === "unreadable") kept.push(label + "_not_removed");
  };
  await clean("hook_token_file", tokenName, tokenHash, (text) => text.trim());
  const detached = group === "removed" || group === "gone";
  if (detached) await clean("hook_script", scriptName(hook.id), hook.script_sha256, (text) => text);
  return detached;
}
