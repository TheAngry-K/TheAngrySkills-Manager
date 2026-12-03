import { constants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostHome } from "../home.js";
import { resolveHostBinary } from "./host-binary.js";
import { chosenHome, identityChange, installGateway, isSha256, openUninstall, overlapsVault, parseReceiptFor, plainDirectory, publishReceipt, readReceipt, receiptPath, removeFiles, resolveLanding, runHost, uninstalled, vaultRealPath, type Attempt, type Change, type InstallResult, type InstallRun, type ReceiptCommon, type RemoteInstall } from "./install-common.js";
import { codexHookBinding, installCodexHook, isCodexHookReceipt, planCodexHook, removeCodexHook, safeCodexHookInstalls, type CodexHookReceipt } from "./install-codex-hook.js";
import { exists, unique } from "./owned-file.js";
import { hashToken, revokeHarness } from "./registry.js";
import { codexSkillFiles, defaultMcpName, pluginName } from "./router-skill.js";

/**
 * Codex: the router skill in `<codex home>/skills/theangry-skills/`, and the gateway as a streamable-HTTP MCP server in
 * `<codex home>/config.toml`. Codex rejects a literal `bearer_token` for HTTP servers and reads `bearer_token_env_var` only
 * from the environment of whatever launches it (a GUI launch has none), so the token goes in a static `http_headers`
 * Authorization entry, the same trust shape as the Claude Code install. The edit is a minimal append of one table to the
 * file, nothing else in it is rewritten, and uninstall removes exactly that table and only while it is still as written.
 * Codex's own `mcp list --json` is the judge of whether the file still parses, before and after.
 */
const receiptSchema = "theangryskills.gateway-install-codex.v1";
const maxConfigBytes = 1024 * 1024;
const marker = "# added by TheAngrySkills: remove with `v2 gateway uninstall --target codex`";

export type CodexInstallOptions = {
  gatewayDir: string;
  vaultRoot: string;
  port: number;
  /** An explicit Codex home (what a test points at a throwaway directory); otherwise CODEX_HOME, otherwise ~/.codex. */
  codexHome: string | null;
  codexBin?: string | null;
  serveCommand: string;
  /** Set when the gateway is on another machine (reached through an SSH tunnel) and the token was made there. */
  remote?: RemoteInstall | null;
};

type Receipt = ReceiptCommon & {
  schema_version: typeof receiptSchema;
  target: "codex";
  /** The effective Codex home used, or null for the default location (where CODEX_HOME must stay unset). */
  codex_home: string | null;
  skill_dir: string;
  config_path: string;
  /** What was put in front of the table (blank lines, possibly a missing final newline): exactly this is removed with it. */
  leading: string;
  eol: "\n" | "\r\n";
  /** The file did not exist before: it is removed again if nothing else ended up in it. */
  created_config: boolean;
  files: Array<{ path: string; sha256: string }>;
  hook?: CodexHookReceipt;
};

const homeDirOf = (effective: string | null) => effective ?? path.join(hostHome(), ".codex");
const skillDirFor = (effective: string | null) => path.join(homeDirOf(effective), "skills", pluginName);
const configPathFor = (effective: string | null) => path.join(homeDirOf(effective), "config.toml");

const runCodex = (bin: string, args: string[], effective: string | null) => runHost(bin, args, { CODEX_HOME: effective }, 60_000);

type Server = { name: string; transport?: { url?: string; http_headers?: Record<string, string> | null } };

/** Codex's own reading of the configuration: null if it will not even load it. */
function listServers(bin: string, effective: string | null): Server[] | null {
  const run = runCodex(bin, ["mcp", "list", "--json"], effective);
  if (!run.ok) return null;
  try {
    const rows = JSON.parse(run.stdout) as unknown;
    return Array.isArray(rows) ? rows as Server[] : null;
  } catch {
    return null;
  }
}

function tableText(mcpName: string, url: string, token: string, eol: string): string {
  return [marker, `[mcp_servers.${mcpName}]`, `url = "${url}"`, `http_headers = { Authorization = "Bearer ${token}" }`, ""].join(eol);
}

type Config = { text: string; digest: string | null };

/** A regular file of ours, not a symlink (a rename would replace the link, not the file it points at), small, and plain text. */
async function readConfig(file: string): Promise<Config> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    if (error.code === "ELOOP") throw new Error("config_is_symlink");
    throw error;
  });
  if (!handle) return { text: "", digest: null };
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > maxConfigBytes) throw new Error("config_untrusted");
    const text = await handle.readFile("utf8");
    if (text.includes("\u0000")) throw new Error("config_untrusted");
    return { text, digest: hashToken(text) };
  } finally {
    await handle.close();
  }
}

/**
 * Replaces the whole file, but only if it is still what was read: written beside it, compared once more, then renamed.
 * A file that did not exist is created only if it still does not. An edit made in the instant between the comparison and
 * the rename is the one thing this cannot see.
 */
async function replaceConfig(file: string, expected: string | null, next: string): Promise<void> {
  if (expected === null) {
    const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600).catch((error: NodeJS.ErrnoException) => {
      throw new Error(error.code === "EEXIST" ? "config_changed" : error.message);
    });
    try { await handle.writeFile(next); await handle.sync(); } finally { await handle.close(); }
    return;
  }
  const before = await fs.stat(file);
  const temporary = `${file}.tmp-${unique()}`;
  // Private while it holds the token, whatever the file's own mode is; the file's mode is put back just before the rename.
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    try { await handle.writeFile(next); await handle.sync(); } finally { await handle.close(); }
    const now = await readConfig(file);
    if (now.digest !== expected) throw new Error("config_changed");
    // The permissions the file has NOW: an operator who tightened them while this ran is not undone.
    await fs.chmod(temporary, (await fs.stat(file)).mode & 0o777);
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

const eolOf = (text: string): "\n" | "\r\n" => (text.includes("\r\n") ? "\r\n" : "\n");

/** What goes in front of the table so it starts on its own line after a blank one. */
function leadingFor(text: string, eol: string): string {
  if (text === "") return "";
  return (/\n$/.test(text) ? "" : eol) + eol;
}

function parseReceipt(text: string): Receipt {
  return parseReceiptFor(text, receiptSchema, "codex", (row, str) => {
    const codexHome = row.codex_home === null ? null : typeof row.codex_home === "string" && path.isAbsolute(row.codex_home) ? row.codex_home : undefined;
    const files = Array.isArray(row.files) ? row.files as Array<Record<string, unknown>> : null;
    return codexHome !== undefined && str("skill_dir") === skillDirFor(codexHome) && str("config_path") === configPathFor(codexHome)
      && /^[\r\n]{0,4}$/.test(str("leading")) && (row.eol === "\n" || row.eol === "\r\n") && typeof row.created_config === "boolean"
      && files !== null && files.length === 1 && files[0]!.path === "SKILL.md" && typeof files[0]!.sha256 === "string" && isSha256(files[0]!.sha256 as string)
      && (row.hook === undefined || isCodexHookReceipt(row.hook));
  });
}

/**
 * Codex's own judgement of a removal, whatever spelling the operator used: if Codex can read the config as it is, it must
 * still be able to read it without our table. An orphaned sub-table of ours (written in a way no text search recognises)
 * leaves a broken server behind and Codex refuses the result; that is the case this exists for. A config Codex could not
 * read to begin with gives it nothing to judge by, so the structural checks stand alone, and removing our table cannot make
 * a file that does not load any less loadable.
 */
async function removalIsSafe(bin: string, before: string, after: string): Promise<boolean> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "theangry-codex-check-"));
  try {
    const listed = async (label: string, text: string) => {
      const home = path.join(dir, label);
      await fs.mkdir(home, { mode: 0o700 });
      await fs.writeFile(path.join(home, "config.toml"), text, { mode: 0o600 });
      return listServers(bin, home);
    };
    if (!(await listed("before", before))) return true;
    return (await listed("after", after)) !== null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

type Removal = "removed" | "removed_with_file" | "changed" | "gone";

/**
 * Takes the table this install wrote out of the config, if it is still exactly as written. The same routine undoes a failed
 * install and finishes an uninstall: "gone" if there is nothing of ours to find, "changed" if a table with this name is there
 * but is not what was written (it is left alone).
 */
async function removeTable(receipt: Receipt, bin: string | null = null): Promise<Removal> {
  const config = await readConfig(receipt.config_path);
  if (config.digest === null) return "gone";
  const table = ourTable(config.text, receipt);
  if (table === null) return new RegExp(`^\\s*\\[mcp_servers\\.${receipt.mcp_name.replace(/[-]/g, "\\-")}\\]`, "m").test(config.text) ? "changed" : "gone";
  const rest = config.text.replace(table, "");
  if (bin && !(await removalIsSafe(bin, config.text, rest))) return "changed";
  if (rest === "" && receipt.created_config) {
    await fs.unlink(receipt.config_path);
    return "removed_with_file";
  }
  await replaceConfig(receipt.config_path, config.digest, rest);
  return "removed";
}

/** Rolling back: the table must be gone (or never written). A table that is there but changed is not undone, and says so. */
export async function undoConfigEntry(receipt: Receipt): Promise<void> {
  if ((await removeTable(receipt)) === "changed") throw new Error("config_entry_changed");
}

/** Finds the table this install wrote, if it is still exactly as written (same URL, same token): its text, or null. */
function ourTable(text: string, receipt: Receipt): string | null {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const eol = escape(receipt.eol);
  const pattern = new RegExp(`${escape(receipt.leading)}${escape(marker)}${eol}\\[mcp_servers\\.${escape(receipt.mcp_name)}\\]${eol}url = "${escape(receipt.url)}"${eol}http_headers = \\{ Authorization = "Bearer ([0-9a-f]{64})" \\}${eol}`);
  const found = pattern.exec(text);
  if (!found || hashToken(found[1]!) !== receipt.token_sha256) return null;
  // exactly one: a second copy would be somebody's
  if (text.indexOf(found[0], found.index + 1) !== -1) return null;
  // And nothing may have been added to it: a key written after the table belongs to it, and with the table gone it would
  // silently become a setting of whatever table now precedes it. Only blank lines and comments, then another table or the
  // end of the file, may follow; and not a sub-table of ours.
  // The last line is either a comment that ends the file or the start of a header: never "a comment, then a bracket inside it".
  const after = text.slice(found.index + found[0].length);
  if (!/^(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*(?:[ \t]*(?:#[^\r\n]*)?$|[ \t]*\[)/.test(after)) return null;
  // However TOML spells a header (quoted, spaced, dotted), a sub-table of ours has our name in it. Anything after the table
  // that mentions it outside a comment is not ours to orphan. (When Codex is available, removal is also checked by Codex.)
  if (after.split(/\r?\n/).some((line) => !/^\s*#/.test(line) && line.includes(receipt.mcp_name))) return null;
  return found[0];
}

export async function planCodexInstall(options: CodexInstallOptions) {
  const mcpName = defaultMcpName;
  const effective = chosenHome(options.codexHome, process.env.CODEX_HOME);
  const gatewayDir = path.resolve(options.gatewayDir);
  const skillDir = skillDirFor(effective);
  const configPath = configPathFor(effective);
  const files = codexSkillFiles({ mcpName, serveCommand: options.serveCommand });
  const url = `http://127.0.0.1:${options.port}/mcp`;
  const vaultReal = await vaultRealPath(options);
  const unsafe = async (target: string) => {
    const landing = await resolveLanding(target);
    return Boolean(vaultReal && landing && overlapsVault(landing, vaultReal));
  };
  const skillsStat = await fs.stat(path.dirname(skillDir)).catch(() => null);
  const bin = options.codexBin ?? await resolveHostBinary("codex");
  const privateInstalls = await safeCodexHookInstalls(gatewayDir);
  const existing = privateInstalls ? await readReceipt(gatewayDir, "codex", parseReceipt) : "invalid";
  let config: Config = { text: "", digest: null };
  let configProblem: string | null = null;
  try {
    config = await readConfig(configPath);
  } catch (error) {
    configProblem = (error as Error).message;
  }
  const eol = eolOf(config.text);
  const leading = leadingFor(config.text, eol);
  // No config file means nothing for Codex to be unable to read (and a home that does not exist yet cannot be asked at all).
  const servers = bin && !configProblem ? (config.digest === null ? [] : listServers(bin, effective)) : null;
  let state = existing === "invalid" ? "receipt_invalid"
    : existing?.state === "installed" ? "already_installed"
    : existing?.state === "installing" ? "incomplete_install"
    : configProblem ? configProblem
    : (skillsStat && !skillsStat.isDirectory()) || await unsafe(skillDir) || await unsafe(configPath) ? "codex_home_unsafe"
    : bin && servers === null ? "codex_config_invalid"
    : servers?.some((server) => server.name === mcpName) ? "mcp_name_taken"
    : await exists(skillDir) ? "skill_path_exists" : "ready";
  let hook;
  if (state === "ready") {
    try { hook = await planCodexHook(homeDirOf(effective), gatewayDir, url, vaultReal); }
    catch (error) {
      state = error instanceof Error && ["codex_hook_path_unsafe", "token_file_exists"].includes(error.message) ? error.message : "codex_hooks_invalid";
    }
  }
  const preview = tableText(mcpName, url, "<token created at apply>", eol);
  const changes: Change[] = [
    identityChange(options),
    { kind: "write_skill", description: "Add the router skill to Codex's skills folder", detail: `${skillDir}: SKILL.md` },
    { kind: "append_config", description: `Append one table to Codex's config.toml (${config.digest === null ? "the file does not exist yet and is created private" : "everything already in it is left exactly as it is"})`, detail: `${configPath}\n${leading}${preview}` },
    { kind: "write_hint_hook", description: "Append a synchronous prompt hint hook; it runs only after you review and trust it in Codex /hooks", detail: hook?.binding.file },
    { kind: "write_receipt", description: "Record what was installed so it can be undone", detail: receiptPath(gatewayDir, "codex") },
  ];
  const readable = config.digest !== null && (await fs.stat(configPath).then((s) => (s.mode & 0o077) !== 0, () => false));
  return { mcpName, effective, skillDir, configPath, files, url, changes, state, vaultReal, bin, config, eol, leading, hook, readableByOthers: readable };
}

/** Without `apply` this only describes the changes. With it, every step is undone again if a later one fails. */
export async function installCodex(options: CodexInstallOptions, apply: boolean): Promise<InstallResult> {
  const plan = await planCodexInstall(options);
  const common = { changes: plan.changes, skill_md: plan.files[0]!.content, serve_command: options.serveCommand, reminder_hook: "Review and trust the prompt hint hook in Codex /hooks. Until then, Codex will not run it." };
  const written: string[] = [];
  let skillReal: string | null = null;
  let configChanged = false;
  let hookStarted = false;
  const steps = async ({ bin, gatewayDir, token, done }: InstallRun<Receipt>) => {
    const appended = plan.leading + tableText(plan.mcpName, plan.url, token, plan.eol);
    await fs.mkdir(path.dirname(plan.skillDir), { recursive: true });
    const skillsReal = await fs.realpath(path.dirname(plan.skillDir));
    if (plan.vaultReal && overlapsVault(path.join(skillsReal, pluginName), plan.vaultReal)) throw new Error("codex_home_unsafe");
    skillReal = path.join(skillsReal, pluginName);
    await fs.mkdir(skillReal);
    for (const file of plan.files) {
      const target = path.join(skillReal, file.path);
      const handle = await fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, file.mode);
      written.push(target);
      try { await handle.writeFile(file.content); } finally { await handle.close(); }
    }
    done.push("write_skill");
    configChanged = true; // from here on a failure may have left the table behind
    await replaceConfig(plan.configPath, plan.config.digest, plan.config.text + appended);
    // Codex itself must read the result and see exactly this server with exactly this header.
    const servers = listServers(bin, plan.effective);
    const mine = servers?.find((server) => server.name === plan.mcpName);
    if (!mine || mine.transport?.url !== plan.url || mine.transport?.http_headers?.Authorization !== `Bearer ${token}`) throw new Error("codex_did_not_accept_the_entry");
    done.push("append_config");
    if (!plan.hook) throw new Error("codex_hook_plan_missing");
    await installCodexHook(plan.hook, homeDirOf(plan.effective), gatewayDir, token, () => { hookStarted = true; });
    done.push("write_hint_hook");
  };
  const rollback = async ({ gatewayDir, receipt }: InstallRun<Receipt>, attempt: Attempt) => {
    if (hookStarted && receipt.hook) {
      const hook = receipt.hook;
      await attempt("hook", async () => {
        const binding = await codexHookBinding(homeDirOf(plan.effective), gatewayDir);
        if (binding.sha256 !== hook.binding_sha256) throw new Error("receipt_invalid");
        const kept: string[] = [];
        await removeCodexHook(binding, hook, receipt.token_sha256, [], kept);
        if (kept.length) throw new Error("codex_hook_not_removed");
      });
    }
    if (configChanged) await attempt("config", () => undoConfigEntry(receipt));
    if (skillReal) await attempt("skill_files", () => removeFiles(written, skillReal!));
  };
  return installGateway<Receipt>({
    host: "codex", schema: receiptSchema, options, apply, plan, steps, rollback,
    refused: { skill_dir: plan.skillDir, config_path: plan.configPath },
    preview: {
      ...common, undo: "gateway uninstall --target codex", note: "Run again with --apply to make these changes.",
      ...(plan.readableByOthers ? { warning: "config.toml can be read by other users on this machine; the token would be readable too. Its permissions are left as they are." } : {}),
    },
    fields: () => ({
      codex_home: plan.effective, skill_dir: plan.skillDir, config_path: plan.configPath, leading: plan.leading, eol: plan.eol, created_config: plan.config.digest === null, hook: plan.hook?.receipt,
      files: plan.files.map((file) => ({ path: file.path, sha256: hashToken(file.content) })),
    }),
    installed: () => ({
      skill_dir: plan.skillDir, config_path: plan.configPath, mcp_name: plan.mcpName, url: plan.url,
      governed: false, certified: false, serve_command: options.serveCommand, reminder_hook: common.reminder_hook,
      note: `Start a new Codex session. If the MCP server shows as failed, the gateway is not running: ${options.serveCommand}`,
      ...(plan.readableByOthers ? { warning: "config.toml can be read by other users on this machine; the token is readable too." } : {}),
    }),
  });
}

/** Removes only what the receipt lists and only if it is still ours; anything the operator changed since is left and reported. */
export async function uninstallCodex(options: CodexInstallOptions): Promise<InstallResult> {
  if (!await safeCodexHookInstalls(path.resolve(options.gatewayDir))) return { status: "denied", reason: "receipt_invalid" };
  const opened = await openUninstall(options.gatewayDir, "codex", parseReceipt, { asked: options.codexHome, installed: (receipt) => receipt.codex_home, mismatch: "codex_home_mismatch" });
  if ("status" in opened) return opened;
  const { gatewayDir, receipt } = opened;
  const removed: string[] = [];
  const kept: string[] = [];
  let hookDetached = false;
  if (receipt.hook) {
    const effective = chosenHome(options.codexHome, process.env.CODEX_HOME);
    if (effective !== receipt.codex_home) return { status: "denied", reason: "codex_home_mismatch", installed_for: receipt.codex_home ?? "default" };
    const binding = await codexHookBinding(homeDirOf(effective), gatewayDir).catch(() => null);
    if (!binding || binding.sha256 !== receipt.hook.binding_sha256) return { status: "denied", reason: "receipt_invalid" };
    hookDetached = await removeCodexHook(binding, receipt.hook, receipt.token_sha256, removed, kept);
  }

  try {
    const outcome = await removeTable(receipt, options.codexBin ?? await resolveHostBinary("codex"));
    if (outcome === "changed") kept.push("config_entry_changed_kept");
    else removed.push(outcome === "gone" ? "config_entry_already_gone" : outcome === "removed_with_file" ? "config_entry_and_file" : "config_entry");
  } catch {
    // not readable, or could not be written back: it stays, and so does the receipt
    kept.push("config_entry_not_removed");
  }

  const skillReal = await plainDirectory(receipt.skill_dir);
  if (!skillReal && await exists(receipt.skill_dir)) kept.push("skill_dir_redirected_kept");
  const intact: string[] = [];
  for (const file of receipt.files) {
    if (!skillReal) break;
    const target = path.join(skillReal, file.path);
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat) continue;
    const real = await fs.realpath(target).catch(() => null);
    if (!stat.isFile() || real !== target) { kept.push(`not_a_plain_file_kept:${file.path}`); continue; }
    const content = await fs.readFile(target).catch(() => null);
    if (content !== null && hashToken(content) === file.sha256) intact.push(target); else kept.push(`modified_kept:${file.path}`);
  }
  if (skillReal) {
    await removeFiles(intact, skillReal);
    removed.push(await exists(skillReal) ? "skill_files_unmodified" : "skill");
  } else if (!kept.includes("skill_dir_redirected_kept")) removed.push("skill_already_gone");

  if (!receipt.remote && (await revokeHarness(gatewayDir, receipt.harness_id))) removed.push("harness");
  // The receipt stays while anything of the config entry is still out there: it is the only record of it.
  if (!kept.some((entry) => entry.startsWith("config_") || entry.startsWith("hook_"))) await fs.rm(receiptPath(gatewayDir, "codex"), { force: true });
  else if (hookDetached && receipt.hook && !receipt.hook.detached) {
    await publishReceipt(gatewayDir, { ...receipt, hook: { ...receipt.hook, detached: true } }, true, "codex").catch(() => { kept.push("hook_receipt_not_updated"); });
  }
  return uninstalled(receipt, removed, kept);
}
