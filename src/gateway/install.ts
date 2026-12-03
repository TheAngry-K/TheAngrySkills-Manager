import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { hostHome } from "../home.js";
import { resolveHostBinary } from "./host-binary.js";
import { chosenHome, createFile, identityChange, installGateway, isSha256, openUninstall, overlapsVault, parseReceiptFor, plainDirectory, readReceipt, receiptPath, removeFiles, removeTokenFile, resolveLanding, runHost, uninstalled, vaultRealPath, type Attempt, type Change, type InstallResult, type InstallRun, type ReceiptCommon, type RemoteInstall } from "./install-common.js";
import { exists } from "./owned-file.js";
import { hashToken, revokeHarness } from "./registry.js";
import { claudePluginFiles, defaultMcpName, legacyClaudePluginFiles, pluginName } from "./router-skill.js";

const receiptSchema = "theangryskills.gateway-install.v2";
const tokenFileName = "claude.token";
const allowedFiles = [...claudePluginFiles({ mcpName: defaultMcpName, serveCommand: "" }, { url: "", tokenFile: "", nodePath: "node" }).map((file) => file.path), ...legacyClaudePluginFiles];

export type InstallOptions = {
  gatewayDir: string;
  vaultRoot: string;
  port: number;
  /** An explicit Claude Code config directory (what a test points at a throwaway directory); otherwise CLAUDE_CONFIG_DIR, otherwise the default. */
  claudeConfigDir: string | null;
  claudeBin?: string | null;
  serveCommand: string;
  /** Set when the gateway is on another machine (reached through an SSH tunnel) and the token was made there. */
  remote?: RemoteInstall | null;
};

type Receipt = ReceiptCommon & {
  schema_version: typeof receiptSchema;
  target: "claude";
  plugin_dir: string;
  files: Array<{ path: string; sha256: string }>;
  /** The effective config directory used, or null for Claude Code's default location (where CLAUDE_CONFIG_DIR must stay unset). */
  claude_config_dir: string | null;
  token_file?: string;
};

function pluginDirFor(effective: string | null): string {
  return path.join(effective ?? path.join(hostHome(), ".claude"), "skills", pluginName);
}

const tokenFileFor = (gatewayDir: string) => path.join(gatewayDir, "installs", tokenFileName);

/** Claude Code's default config lives elsewhere than CLAUDE_CONFIG_DIR/.claude.json, so for the default the variable must be absent. */
const runClaude = (bin: string, args: string[], effective: string | null) => runHost(bin, args, { CLAUDE_CONFIG_DIR: effective }, 60_000);

/** Strict: a receipt is data from disk, and what uninstall deletes is decided from it. */
function parseReceipt(text: string): Receipt {
  return parseReceiptFor(text, receiptSchema, "claude", (row, str) => {
    const config = row.claude_config_dir === null ? null : typeof row.claude_config_dir === "string" && path.isAbsolute(row.claude_config_dir) ? row.claude_config_dir : undefined;
    const files = Array.isArray(row.files) ? row.files as Array<Record<string, unknown>> : null;
    const seen = new Set<string>();
    const tokenFile = row.token_file === undefined || (typeof row.token_file === "string" && path.isAbsolute(row.token_file) && path.basename(row.token_file) === tokenFileName);
    return config !== undefined && tokenFile && str("plugin_dir") === pluginDirFor(config)
      && files !== null && files.every((file) => typeof file.path === "string" && allowedFiles.includes(file.path) && !seen.has(file.path as string) && seen.add(file.path as string)
        && typeof file.sha256 === "string" && isSha256(file.sha256));
  });
}

export async function planClaudeInstall(options: InstallOptions) {
  const mcpName = defaultMcpName;
  const effective = chosenHome(options.claudeConfigDir, process.env.CLAUDE_CONFIG_DIR);
  const pluginDir = pluginDirFor(effective);
  const url = `http://127.0.0.1:${options.port}/mcp`;
  const tokenFile = tokenFileFor(path.resolve(options.gatewayDir));
  const files = claudePluginFiles({ mcpName, serveCommand: options.serveCommand }, { url, tokenFile, nodePath: process.execPath });
  const skillText = files.find((file) => file.path === "SKILL.md")!.content;
  const command = ["claude", "mcp", "add", "--scope", "user", "--transport", "http", mcpName, url, "--header", "Authorization: Bearer <token created at apply>"];
  // Where the plugin would really land after every symlink on the way: nothing may be written into, or around, the vault.
  const vaultReal = await vaultRealPath(options);
  const landing = await resolveLanding(pluginDir);
  const skillsStat = await fs.stat(path.dirname(pluginDir)).catch(() => null);
  const unsafeSkillsDir = Boolean((skillsStat && !skillsStat.isDirectory()) || (vaultReal && landing && overlapsVault(landing, vaultReal)));
  const existing = await readReceipt(path.resolve(options.gatewayDir), "claude", parseReceipt);
  const state = existing === "invalid" ? "receipt_invalid"
    : existing?.state === "installed" ? "already_installed"
    : existing?.state === "installing" ? "incomplete_install"
    : unsafeSkillsDir ? "skills_dir_unsafe"
    : await exists(pluginDir) ? "plugin_path_exists"
    : await exists(tokenFile) ? "token_file_exists" : "ready";
  const changes: Change[] = [
    identityChange(options),
    { kind: "write_plugin", description: "Add the router plugin (router skill, hint hook, manifest, README) to Claude Code's skills folder", detail: `${pluginDir}: ${files.map((file) => file.path).join(", ")}` },
    { kind: "write_token_file", description: "Write the harness token to a private file (mode 0600) the hint hook reads on each prompt. The token goes there, not into the plugin's files", detail: tokenFile },
    { kind: "run_command", description: "Register the gateway as a user-scope HTTP MCP server in Claude Code", detail: command.join(" ") },
    { kind: "write_receipt", description: "Record what was installed so it can be undone", detail: receiptPath(path.resolve(options.gatewayDir), "claude") },
  ];
  return { mcpName, effective, pluginDir, tokenFile, files, skillText, hookText: files.find((file) => file.path === "hooks/hint.mjs")!.content, url, changes, state, vaultReal, bin: options.claudeBin ?? await resolveHostBinary("claude") };
}

/** Without `apply` this only describes the changes. With it, every step is undone again if a later one fails. */
export async function installClaude(options: InstallOptions, apply: boolean): Promise<InstallResult> {
  const plan = await planClaudeInstall(options);
  const written: string[] = [];
  let pluginReal: string | null = null;
  let mcpAdded = false;
  const steps = async ({ bin, token, done }: InstallRun<Receipt>) => {
    // Write through the resolved real path, checked once more here: a symlink swapped in afterwards cannot redirect the writes.
    await fs.mkdir(path.dirname(plan.pluginDir), { recursive: true });
    const skillsReal = await fs.realpath(path.dirname(plan.pluginDir));
    if (plan.vaultReal && overlapsVault(path.join(skillsReal, pluginName), plan.vaultReal)) throw new Error("skills_dir_unsafe");
    pluginReal = path.join(skillsReal, pluginName);
    await fs.mkdir(pluginReal);
    for (const file of plan.files) {
      const target = path.join(pluginReal, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const handle = await fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, file.mode);
      written.push(target);
      try { await handle.writeFile(file.content); } finally { await handle.close(); }
    }
    done.push("write_plugin");
    await createFile(plan.tokenFile, `${token}\n`, 0o600);
    done.push("write_token_file");
    const added = runClaude(bin, ["mcp", "add", "--scope", "user", "--transport", "http", plan.mcpName, plan.url, "--header", `Authorization: Bearer ${token}`], plan.effective);
    if (!added.ok) throw new Error("mcp_add_failed");
    mcpAdded = true;
    done.push("run_command");
  };
  const rollback = async ({ bin, receipt }: InstallRun<Receipt>, attempt: Attempt) => {
    // An `mcp add` that failed or timed out may still have stored the registration: if what is there is ours, it is ours to remove.
    if (!mcpAdded) {
      const there = runClaude(bin, ["mcp", "get", plan.mcpName], plan.effective);
      if (there.ok && registrationUnchanged(there.text, receipt)) mcpAdded = true;
    }
    if (mcpAdded) await attempt("mcp_server", () => { if (!runClaude(bin, ["mcp", "remove", plan.mcpName, "--scope", "user"], plan.effective).ok) throw new Error("x"); });
    await attempt("token_file", async () => { if ((await removeTokenFile(plan.tokenFile, receipt.token_sha256)) === "kept") throw new Error("token_file_changed"); });
    if (pluginReal) await attempt("plugin_files", () => removeFiles(written, pluginReal!));
  };
  return installGateway<Receipt>({
    host: "claude", schema: receiptSchema, options, apply, plan, steps, rollback,
    refused: { plugin_dir: plan.pluginDir },
    preview: {
      changes: plan.changes, skill_md: plan.skillText, hook_script: plan.hookText, serve_command: options.serveCommand,
      undo: "gateway uninstall --target claude", note: "Run again with --apply to make these changes.",
    },
    fields: () => ({ plugin_dir: plan.pluginDir, files: plan.files.map((file) => ({ path: file.path, sha256: hashToken(file.content) })), claude_config_dir: plan.effective, token_file: plan.tokenFile }),
    installed: ({ bin }) => {
      const health = runClaude(bin, ["mcp", "get", plan.mcpName], plan.effective).text;
      return {
        plugin_dir: plan.pluginDir, token_file: plan.tokenFile, mcp_name: plan.mcpName, url: plan.url,
        mcp_status: /Status:\s*(.+)/.exec(health)?.[1]?.trim() ?? "unknown", governed: false, certified: false, serve_command: options.serveCommand,
        note: `Start a new Claude Code session. If the MCP server shows as failed, the gateway is not running: ${options.serveCommand}`,
      };
    },
  });
}

/**
 * True only when the registration under this name is still the one this install made: the same URL, and an Authorization
 * header that is either the same token or shown redacted (then the URL has to be enough). A missing header, another token,
 * or anything unrecognizable means the operator changed it, and it is left alone.
 */
function registrationUnchanged(text: string, receipt: Receipt): boolean {
  if (new RegExp(`^\\s*URL:\\s*${receipt.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m").exec(text) === null) return false;
  const header = /^\s*Authorization:\s*(.*?)\s*$/m.exec(text)?.[1];
  if (header === undefined) return false;
  if (/^(Bearer\s+)?\[?REDACTED\]?$/i.test(header)) return true;
  const shown = /^Bearer\s+([0-9a-f]{64})$/.exec(header)?.[1];
  return shown !== undefined && hashToken(shown) === receipt.token_sha256;
}

/** Removes only what the receipt lists and only if it is still ours; anything the operator changed since is left and reported. */
export async function uninstallClaude(options: InstallOptions): Promise<InstallResult> {
  const opened = await openUninstall(options.gatewayDir, "claude", parseReceipt, { asked: options.claudeConfigDir, installed: (receipt) => receipt.claude_config_dir, mismatch: "config_dir_mismatch" });
  if ("status" in opened) return opened;
  const { gatewayDir, receipt } = opened;
  if (receipt.token_file !== undefined && receipt.token_file !== tokenFileFor(gatewayDir)) return { status: "denied", reason: "receipt_invalid" };
  const bin = options.claudeBin ?? await resolveHostBinary("claude");
  if (!bin) return { status: "blocked", reason: "claude_not_found" };
  const removed: string[] = [];
  const kept: string[] = [];

  const current = runClaude(bin, ["mcp", "get", receipt.mcp_name], receipt.claude_config_dir);
  if (!current.ok) removed.push("mcp_server_already_gone");
  else if (!registrationUnchanged(current.text, receipt)) kept.push("mcp_server_changed_kept");
  else if (runClaude(bin, ["mcp", "remove", receipt.mcp_name, "--scope", "user"], receipt.claude_config_dir).ok) removed.push("mcp_server");
  else kept.push("mcp_server_not_removed");

  const pluginReal = await plainDirectory(receipt.plugin_dir);
  if (!pluginReal && await exists(receipt.plugin_dir)) kept.push("plugin_dir_redirected_kept");
  const intact: string[] = [];
  for (const file of receipt.files) {
    if (!pluginReal) break;
    const target = path.join(pluginReal, file.path);
    // A regular file, reached without a symlink anywhere below the plugin folder, whose content is still what was installed.
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat) continue;
    const real = await fs.realpath(target).catch(() => null);
    if (!stat.isFile() || real !== target) { kept.push(`not_a_plain_file_kept:${file.path}`); continue; }
    const content = await fs.readFile(target).catch(() => null);
    if (content !== null && hashToken(content) === file.sha256) intact.push(target); else kept.push(`modified_kept:${file.path}`);
  }
  if (pluginReal) {
    await removeFiles(intact, pluginReal);
    removed.push(await exists(pluginReal) ? "plugin_files_unmodified" : "plugin");
  } else if (!kept.includes("plugin_dir_redirected_kept")) removed.push("plugin_already_gone");

  if (!receipt.remote && (await revokeHarness(gatewayDir, receipt.harness_id))) removed.push("harness");
  if (receipt.token_file !== undefined) {
    const token = await removeTokenFile(receipt.token_file, receipt.token_sha256);
    if (token === "removed") removed.push("token_file"); else if (token === "gone") removed.push("token_file_already_gone"); else kept.push("token_file_changed_kept");
  }
  await fs.rm(receiptPath(gatewayDir, "claude"), { force: true });
  return uninstalled(receipt, removed, kept);
}
