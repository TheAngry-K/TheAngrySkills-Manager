import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { hostHome } from "../home.js";
import { fileURLToPath } from "node:url";
import { resolveHostBinary } from "./host-binary.js";
import { chosenHome, createFile, identityChange, installGateway, isSha256, openUninstall, overlapsVault, parseReceiptFor, plainDirectory, readReceipt, receiptPath, removeFiles, removeTokenFile, resolveLanding, runHost, uninstalled, vaultRealPath, type Attempt, type Change, type InstallResult, type InstallRun, type ReceiptCommon, type RemoteInstall } from "./install-common.js";
import { exists } from "./owned-file.js";
import { hashToken, revokeHarness } from "./registry.js";
import { routerSkillName } from "./router-skill.js";

/**
 * OpenClaw, through OpenClaw's own commands and nothing else (its configuration file is never edited here). A new install puts
 * the native plugin (integrations/openclaw)
 * in a folder of its own under the gateway folder and links OpenClaw to it:
 *   openclaw plugins install --link --force --accept-capabilities <folder>   (without both flags OpenClaw cancels: a local path is outside ClawHub review)
 *   openclaw config set plugins.entries.theangry-skills.config.<key> <value>  (one key at a time: gatewayUrl, tokenFile, vaultRoot)
 *   openclaw plugins enable theangry-skills
 * and checks the result with `openclaw plugins inspect theangry-skills --json` and `openclaw config get`. The token is kept in a
 * private file the plugin reads, never in openclaw.json. `openclaw plugins uninstall --force` removes the plugin settings, install
 * record and load path and leaves the linked folder's files, which this installer removes itself while they are what it wrote.
 * Every command used was observed to behave as described in OpenClaw 2026.11.6, in an isolated state directory
 * (OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH).
 *
 * Receipts of the first design (schema v1: a router skill from `openclaw skills install --global` plus an MCP server from
 * `openclaw mcp add`) are still understood, and uninstalled the way they were installed. OpenClaw has no command to remove an
 * installed skill; removing it means deleting the folder OpenClaw wrote, done only while that folder is exactly what was installed.
 */
const receiptSchemaV1 = "theangryskills.gateway-install-openclaw.v1";
const receiptSchema = "theangryskills.gateway-install-openclaw.v2";
const commandTimeoutMs = 180_000; // OpenClaw's CLI takes ten to twenty seconds to start
const skillMarker = path.join(".openclaw", "source-origin.json");
const pluginId = "theangry-skills";
/** The files of the plugin, as they sit in integrations/openclaw. Nothing else is copied. */
/** Paths relative to the plugin folder, "/" separated. The entry skill sits in a folder of its own, as OpenClaw reads plugin skills. */
const pluginFileNames = ["openclaw.plugin.json", "package.json", "index.js", "hint.js", "README.md", "skills/skill-vault/SKILL.md"] as const;
const configKeys = ["gatewayUrl", "tokenFile", "vaultRoot"] as const;

export type OpenclawInstallOptions = {
  gatewayDir: string;
  vaultRoot: string;
  port: number;
  /** An explicit OpenClaw state directory (what a test points at a throwaway one); otherwise OPENCLAW_STATE_DIR, otherwise ~/.openclaw. */
  openclawState: string | null;
  /** An absolute path to the openclaw executable, for an install that is not in a standard place. */
  openclawBin?: string | null;
  serveCommand: string;
  /** Set when the gateway is on another machine (reached through an SSH tunnel) and the token was made there. */
  remote?: RemoteInstall | null;
};

type Receipt = ReceiptCommon & {
  schema_version: typeof receiptSchema;
  target: "openclaw";
  /** The effective state directory used, or null for OpenClaw's default location (where the environment variables must stay unset). */
  state_dir: string | null;
  /** The configuration file OpenClaw saves to, which follows from the state directory; null until the install has finished. */
  config_path: string | null;
  plugin_id: typeof pluginId;
  /** The copy of the plugin OpenClaw is linked to. */
  plugin_dir: string;
  /** Over the copied files' names and bytes (see hashPluginFiles). */
  plugin_sha256: string;
  /** The private file the plugin reads the harness token from. */
  token_file: string;
};

type ReceiptV1 = ReceiptCommon & {
  schema_version: typeof receiptSchemaV1;
  target: "openclaw";
  state_dir: string | null;
  config_path: string | null;
  skill_slug: string;
  skill_dir: string;
  /** Where the router skill was read from when installed; OpenClaw records it in the skill's marker. */
  source_dir: string;
  skill_sha256: string;
};

const slug = routerSkillName;
const homeOf = (state: string | null) => state ?? path.join(hostHome(), ".openclaw");
const skillDirFor = (state: string | null) => path.join(homeOf(state), "skills", slug);
const sourceDirFor = (gatewayDir: string) => path.join(gatewayDir, "installs", "openclaw-skill", slug);
const configFor = (state: string | null) => path.join(homeOf(state), "openclaw.json");
const pluginDirName = "openclaw-plugin";
const tokenFileName = "openclaw.token";
const pluginDirFor = (gatewayDir: string) => path.join(gatewayDir, "installs", pluginDirName);
const tokenFileFor = (gatewayDir: string) => path.join(gatewayDir, "installs", tokenFileName);

/** OpenClaw reads its location from the environment: an explicit state directory moves its config with it, and the default means neither is set. */
function run(bin: string, args: string[], state: string | null, configPath: string | null) {
  const result = runHost(bin, args, { OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: state && (configPath ?? configFor(state)) }, commandTimeoutMs);
  // OpenClaw prints "[skills] Skipping invalid skill" notices about its own plugin skills on every command: not ours.
  return { ...result, text: result.text.split("\n").filter((line) => !line.startsWith("[skills] Skipping invalid skill")).join("\n") };
}

type Entry = { url?: string; transport?: string; headers?: Record<string, string> };

/**
 * `openclaw mcp show`: one header line naming the configuration file ("OpenClaw-managed MCP server[s] ... (<path>):"), then the
 * JSON. The payload is whatever follows that line, not whatever follows the first brace in the text: a path may itself hold
 * braces or parentheses, and the header line ends with the path's closing parenthesis and a colon.
 */
function parseShow(stdout: string): { configPath: string; payload: unknown } | null {
  const lines = stdout.split("\n");
  const at = lines.findIndex((line) => /^OpenClaw-managed MCP server/.test(line));
  const header = at < 0 ? null : /\((.*)\):\s*$/.exec(lines[at]!);
  if (!header) return null;
  try {
    return { configPath: header[1]!, payload: JSON.parse(lines.slice(at + 1).join("\n")) as unknown };
  } catch {
    return null;
  }
}

/** The state directory is absolute and printable, and where OpenClaw's configuration lives follows from it: a receipt cannot point later commands anywhere else. */
function stateAndConfig(row: Record<string, unknown>): boolean {
  const state = row.state_dir === null ? null : typeof row.state_dir === "string" && path.isAbsolute(row.state_dir) && !/[\u0000-\u001f\u007f]/.test(row.state_dir) ? row.state_dir : undefined;
  const config = row.config_path === null ? null : typeof row.config_path === "string" && state !== undefined && row.config_path === configFor(state) ? row.config_path : undefined;
  return state !== undefined && config !== undefined;
}

function parseReceiptV1(text: string): ReceiptV1 {
  return parseReceiptFor(text, receiptSchemaV1, "openclaw", (row, str) => {
    const state = row.state_dir === null ? null : row.state_dir as string;
    return stateAndConfig(row) && str("skill_slug") === slug && str("skill_dir") === skillDirFor(state)
      && path.isAbsolute(str("source_dir")) && path.basename(str("source_dir")) === slug && isSha256(str("skill_sha256"));
  });
}

function parseReceiptV2(text: string): Receipt {
  return parseReceiptFor(text, receiptSchema, "openclaw", (row, str) => stateAndConfig(row) && str("plugin_id") === pluginId
    && path.isAbsolute(str("plugin_dir")) && path.basename(str("plugin_dir")) === pluginDirName && isSha256(str("plugin_sha256"))
    && path.isAbsolute(str("token_file")) && path.basename(str("token_file")) === tokenFileName);
}

/** Either design's receipt: an uninstall has to understand what an earlier version installed. */
function parseReceipt(text: string): Receipt | ReceiptV1 {
  const schema = (JSON.parse(text) as { schema_version?: unknown } | null)?.schema_version;
  return schema === receiptSchemaV1 ? parseReceiptV1(text) : parseReceiptV2(text);
}

/**
 * The plugin's own folder in this repository, found by walking up from this module: src/gateway/ when run from source, dist/src/gateway/
 * when run from the build. The first folder above that holds integrations/openclaw/openclaw.plugin.json is the repository.
 */
export async function openclawPluginSource(): Promise<string | null> {
  for (let dir = path.dirname(fileURLToPath(import.meta.url)); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "integrations", "openclaw");
    if (await exists(path.join(candidate, "openclaw.plugin.json"))) return candidate;
    if (dir === path.dirname(dir)) return null;
  }
}

type PluginFile = { name: string; bytes: Buffer };

/** One hash over the plugin's files: each name and length, then its bytes, in name order, so neither a rename nor a moved byte keeps it. */
export function hashPluginFiles(files: PluginFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    hash.update(`${file.name}\0${file.bytes.length}\0`);
    hash.update(file.bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function readPluginSource(): Promise<{ dir: string; files: PluginFile[] } | null> {
  const dir = await openclawPluginSource();
  if (!dir) return null;
  try {
    return { dir, files: await Promise.all(pluginFileNames.map(async (name) => ({ name, bytes: await fs.readFile(path.join(dir, ...name.split("/"))) }))) };
  } catch {
    return null;
  }
}

type Inspected = { kind: "missing" } | { kind: "unavailable" } | { kind: "present"; id: string | undefined; enabled: boolean | undefined; installPath: string | undefined };

/**
 * `openclaw plugins inspect theangry-skills --json`: exit 0 and a JSON document (possibly after noise lines, so parsed from the first
 * brace) for a plugin OpenClaw knows, exit 1 for one it does not. Any other way of failing says nothing about the plugin.
 */
function inspectPlugin(bin: string, state: string | null): Inspected {
  const result = run(bin, ["plugins", "inspect", pluginId, "--json"], state, null);
  if (!result.ok) return result.code === 1 ? { kind: "missing" } : { kind: "unavailable" };
  try {
    const row = JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))) as { plugin?: { id?: unknown; enabled?: unknown }; install?: { installPath?: unknown } };
    const id = typeof row.plugin?.id === "string" ? row.plugin.id : undefined;
    return { kind: "present", id, enabled: typeof row.plugin?.enabled === "boolean" ? row.plugin.enabled : undefined, installPath: typeof row.install?.installPath === "string" ? row.install.installPath : undefined };
  } catch {
    return { kind: "unavailable" };
  }
}

/** `openclaw config get`: the value as it prints (a string prints bare; JSON-quoted is accepted too). */
function configGet(bin: string, state: string | null, key: string): string | null {
  const result = run(bin, ["config", "get", `plugins.entries.${pluginId}.config.${key}`], state, null);
  if (!result.ok) return null;
  const line = result.stdout.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
  try { const parsed: unknown = JSON.parse(line); return typeof parsed === "string" ? parsed : line; } catch { return line; }
}

const sameFolder = async (a: string, b: string) => (await fs.realpath(a).catch(() => path.resolve(a))) === (await fs.realpath(b).catch(() => path.resolve(b)));

export async function planOpenclawInstall(options: OpenclawInstallOptions) {
  const stateDir = chosenHome(options.openclawState, process.env.OPENCLAW_STATE_DIR);
  const url = `http://127.0.0.1:${options.port}/mcp`;
  const gatewayDir = path.resolve(options.gatewayDir);
  const pluginDir = pluginDirFor(gatewayDir);
  const tokenFile = tokenFileFor(gatewayDir);
  const vaultReal = await vaultRealPath(options);
  const bin = options.openclawBin ?? await resolveHostBinary("openclaw");
  const unsafe = async (target: string) => {
    const landing = await resolveLanding(target);
    return Boolean(vaultReal && landing && overlapsVault(landing, vaultReal));
  };
  const existing = await readReceipt(gatewayDir, "openclaw", parseReceipt);
  // The state directory goes to OpenClaw through the environment and is written into the receipt: one with a line break (or any control character) cannot be read back.
  const unrepresentable = stateDir !== null && /[\u0000-\u001f\u007f]/.test(stateDir);
  const source = await readPluginSource();
  let taken = false;
  let unreachable = false;
  if (bin) {
    const inspected = inspectPlugin(bin, stateDir);
    if (inspected.kind === "present") taken = true; else if (inspected.kind === "unavailable") unreachable = true;
  }
  const homeStat = await fs.stat(homeOf(stateDir)).catch(() => null);
  const state = unrepresentable ? "openclaw_state_invalid"
    : existing === "invalid" ? "receipt_invalid"
    : existing?.state === "installed" ? "already_installed"
    : existing?.state === "installing" ? "incomplete_install"
    : (homeStat && !homeStat.isDirectory()) || await unsafe(homeOf(stateDir)) || await unsafe(pluginDir) ? "openclaw_state_unsafe"
    : !source ? "plugin_source_missing"
    : await exists(pluginDir) ? "plugin_source_exists"
    : await exists(tokenFile) ? "token_file_exists"
    : bin && unreachable ? "openclaw_unavailable"
    : taken ? "plugin_id_taken" : "ready";
  const configure = (key: string, value: string, why: string): Change => ({ kind: "run_command", description: why, detail: `openclaw config set plugins.entries.${pluginId}.config.${key} ${value}` });
  const changes: Change[] = [
    identityChange(options),
    { kind: "write_plugin_source", description: `Copy the OpenClaw plugin (${pluginFileNames.join(", ")}) into a folder of its own that OpenClaw is linked to; an existing folder is never adopted`, detail: pluginDir },
    { kind: "write_token_file", description: "Write the harness token to a private file (mode 0600) the plugin reads on each call. The token goes there, not into openclaw.json", detail: tokenFile },
    { kind: "run_command", description: "Link the plugin into OpenClaw. --force and --accept-capabilities are passed because the plugin is a local path, which OpenClaw treats as outside ClawHub review: without both it cancels", detail: `openclaw plugins install --link --force --accept-capabilities ${pluginDir}` },
    configure("gatewayUrl", url, "Tell the plugin where the gateway is"),
    configure("tokenFile", tokenFile, "Tell the plugin which file holds the token"),
    vaultReal
      ? configure("vaultRoot", vaultReal, "Tell the plugin the vault folder, so each load is recorded in OpenClaw's skill memory under the skill's file")
      : { kind: "note", description: "This install is remote, so there is no vault on this machine: vaultRoot is not set, and the plugin records each load in OpenClaw's skill memory under a stand-in path (/theangryskills-vault/<skill folder>/SKILL.md)", detail: "plugins.entries.theangry-skills.config.vaultRoot (left unset)" },
    { kind: "run_command", description: "Enable the plugin", detail: `openclaw plugins enable ${pluginId}` },
    { kind: "run_command", description: "Check the result", detail: `openclaw plugins inspect ${pluginId} --json (linked to ${pluginDir}, enabled), then openclaw config get for gatewayUrl, tokenFile and vaultRoot` },
    { kind: "write_receipt", description: "Record what was installed so it can be undone", detail: receiptPath(gatewayDir, "openclaw") },
  ];
  return { mcpName: pluginId, stateDir, pluginDir, tokenFile, url, source, changes, state, vaultReal, bin, gatewayDir };
}

/** Without `apply` this only describes the changes. With it, every step is undone again if a later one fails. */
export async function installOpenclaw(options: OpenclawInstallOptions, apply: boolean): Promise<InstallResult> {
  const plan = await planOpenclawInstall(options);
  const common = { changes: plan.changes, serve_command: options.serveCommand };
  let configPath: string | null = null;
  const steps = async ({ bin, token, done }: InstallRun<Receipt>) => {
    const files = plan.source!.files;
    // Not recursive: a folder that is already there is somebody's (the plan refused it), and is never adopted, written into or removed.
    await fs.mkdir(plan.pluginDir, { mode: 0o700 });
    const created: string[] = [];
    try {
      for (const file of files) {
        const target = path.join(plan.pluginDir, ...file.name.split("/"));
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }); // inside the folder just made, so every level is this call's own
        await createFile(target, file.bytes, 0o644);
        created.push(target);
      }
    } catch (error) {
      // The folder and everything written into it so far are this call's own: take them back out before failing.
      await removeFiles(created, plan.pluginDir).catch(() => undefined);
      throw error;
    }
    done.push("write_plugin_source");
    await createFile(plan.tokenFile, `${token}\n`, 0o600);
    done.push("write_token_file");
    if (!run(bin, ["plugins", "install", "--link", "--force", "--accept-capabilities", plan.pluginDir], plan.stateDir, null).ok) throw new Error("plugins_install_failed");
    done.push("plugins_install");
    const values: Partial<Record<typeof configKeys[number], string>> = { gatewayUrl: plan.url, tokenFile: plan.tokenFile, ...(plan.vaultReal ? { vaultRoot: plan.vaultReal } : {}) };
    const keys = configKeys.filter((key) => values[key] !== undefined);
    for (const key of keys) if (!run(bin, ["config", "set", `plugins.entries.${pluginId}.config.${key}`, values[key]!], plan.stateDir, null).ok) throw new Error("config_set_failed");
    done.push("config_set");
    if (!run(bin, ["plugins", "enable", pluginId], plan.stateDir, null).ok) throw new Error("plugins_enable_failed");
    done.push("plugins_enable");
    // OpenClaw must report the plugin as the one just linked, enabled, and hold each value that was set.
    const inspected = inspectPlugin(bin, plan.stateDir);
    if (inspected.kind !== "present" || inspected.id !== pluginId || inspected.enabled !== true || !inspected.installPath || !(await sameFolder(inspected.installPath, plan.pluginDir))) throw new Error("openclaw_did_not_accept_the_plugin");
    for (const key of keys) if (configGet(bin, plan.stateDir, key) !== values[key]) throw new Error("openclaw_did_not_keep_the_setting");
    configPath = configFor(plan.stateDir);
    return { config_path: configPath };
  };
  const rollback = async ({ bin, gatewayDir, receipt }: InstallRun<Receipt>, attempt: Attempt) => {
    // A plugin of that id that does not point at our copy is not ours to take out, and not a failed cleanup either.
    await attempt("plugin", async () => { await undoPlugin(bin, receipt); });
    await attempt("token_file", async () => { if ((await removeTokenFile(receipt.token_file, receipt.token_sha256)) === "kept") throw new Error("token_file_changed"); });
    await attempt("plugin_copy", async () => { if ((await removePluginCopy(receipt.plugin_dir, receipt.plugin_sha256)) === "kept") throw new Error("plugin_copy_changed"); });
  };
  return installGateway<Receipt>({
    host: "openclaw", schema: receiptSchema, options, apply, plan, steps, rollback,
    refused: { plugin_dir: plan.pluginDir },
    preview: { ...common, undo: "gateway uninstall --target openclaw", note: "Run again with --apply to make these changes. The gateway should be running, so the plugin can reach it once OpenClaw loads it." },
    fields: () => ({ state_dir: plan.stateDir, config_path: null, plugin_id: pluginId, plugin_dir: plan.pluginDir, plugin_sha256: hashPluginFiles(plan.source?.files ?? []), token_file: plan.tokenFile }),
    installed: () => ({
      plugin_id: pluginId, plugin_dir: plan.pluginDir, token_file: plan.tokenFile, config_path: configPath, url: plan.url,
      governed: false, certified: false, serve_command: options.serveCommand,
      note: "A running OpenClaw Gateway picks the plugin up on its next start (`openclaw gateway restart`). The plugin reads the token from the token file on each call; if its tools report the gateway unreachable, it is not running: " + options.serveCommand,
    }),
  });
}

/**
 * Takes the plugin out of OpenClaw if it is still the one this install linked (the plugin folder it points at is ours); a plugin of the same
 * id linked from somewhere else is somebody else's. OpenClaw leaves the linked folder's files, and the plugin must be gone from it afterwards.
 */
async function undoPlugin(bin: string, receipt: Receipt): Promise<"removed" | "gone" | "changed"> {
  const state = receipt.state_dir;
  const inspected = inspectPlugin(bin, state);
  if (inspected.kind === "missing") return "gone";
  // An answer that cannot be read is not evidence that the plugin changed: it is a failure to find out, and says so.
  if (inspected.kind === "unavailable") throw new Error("openclaw_unavailable");
  if (!inspected.installPath || !(await sameFolder(inspected.installPath, receipt.plugin_dir))) return "changed";
  if (!run(bin, ["plugins", "uninstall", "--force", pluginId], state, null).ok) throw new Error("plugins_uninstall_failed");
  if (inspectPlugin(bin, state).kind !== "missing") throw new Error("plugin_still_installed");
  return "removed";
}

/**
 * Removes the plugin copy, and only while it is exactly what was installed: a real folder holding plain files and folders only (no
 * link anywhere in it) whose files hash to what was recorded. The receipt's hash decides, not today's file list, so a copy made by an
 * earlier version of the plugin is still recognised. Then the folders, which are empty by then.
 */
async function removePluginCopy(pluginDir: string, sha256: string): Promise<"removed" | "gone" | "kept"> {
  const parent = path.dirname(pluginDir);
  if ((await exists(parent)) && !(await plainDirectory(parent))) return "kept";
  const real = await plainDirectory(pluginDir);
  if (!real) return (await exists(pluginDir)) ? "kept" : "gone";
  const files = await readPlainTree(real);
  if (!files || hashPluginFiles(files) !== sha256) return "kept";
  await removeFiles(files.map((file) => path.join(real, ...file.name.split("/"))), real);
  return (await exists(real)) ? "kept" : "removed";
}

/**
 * Every file under `root`, named by its "/" separated path; null when anything in it is not a plain file or folder, or a folder holds
 * no file at any depth (the hash covers files only, so a folder somebody added would otherwise go unnoticed). Bounded in size.
 */
async function readPlainTree(root: string): Promise<PluginFile[] | null> {
  const files: PluginFile[] = [];
  const walk = async (dir: string, prefix: string): Promise<boolean> => {
    const before = files.length;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) { if (!(await walk(path.join(dir, entry.name), `${name}/`))) return false; continue; }
      if (!entry.isFile() || files.length >= 64) return false;
      files.push({ name, bytes: await fs.readFile(path.join(dir, entry.name)) });
    }
    return prefix === "" || files.length > before;
  };
  // A folder or file that cannot be read is a failure to find out, not a sign of change: that error is the caller's to report.
  return (await walk(root, "")) ? files : null;
}

/** Takes the registration out if it is still the one this install made (the same URL); a server another URL answers to is somebody else's. */
async function undoRegistration(bin: string, receipt: ReceiptV1): Promise<"removed" | "gone" | "changed"> {
  const shown = run(bin, ["mcp", "show", receipt.mcp_name], receipt.state_dir, receipt.config_path);
  if (!shown.ok) {
    if (shown.code === 1 && /No MCP server named/.test(shown.text)) return "gone";
    throw new Error("openclaw_unavailable");
  }
  // Output that cannot be read is not evidence that the registration changed: it is a failure to find out, and says so.
  const parsed = parseShow(shown.stdout);
  if (!parsed || !parsed.payload || typeof parsed.payload !== "object") throw new Error("openclaw_output_unreadable");
  if ((parsed.payload as Entry).url !== receipt.url) return "changed";
  if (!run(bin, ["mcp", "unset", receipt.mcp_name], receipt.state_dir, receipt.config_path).ok) throw new Error("mcp_unset_failed");
  return "removed";
}

/**
 * Deletes the skill folder OpenClaw wrote, and only while it is exactly what was installed: the folder is a real directory (not a
 * link elsewhere), holds nothing but SKILL.md (unchanged) and OpenClaw's own marker, and the marker names this slug and this source.
 */
async function removeSkill(receipt: ReceiptV1): Promise<"removed" | "gone" | "kept"> {
  const real = await plainDirectory(receipt.skill_dir);
  if (!real) return (await exists(receipt.skill_dir)) ? "kept" : "gone";
  const entries = (await fs.readdir(real)).sort();
  const marker = path.join(real, skillMarker);
  const skillFile = path.join(real, "SKILL.md");
  const content = await fs.readFile(skillFile).catch(() => null);
  type Origin = { source?: string; slug?: string; spec?: string };
  let origin: Origin | null = null;
  try { origin = JSON.parse(await fs.readFile(marker, "utf8")) as Origin; } catch { /* no marker, or not readable */ }
  const markerDirStat = await fs.lstat(path.join(real, ".openclaw")).catch(() => null);
  const markerDir = markerDirStat?.isDirectory() && !markerDirStat.isSymbolicLink() ? await fs.readdir(path.join(real, ".openclaw")).catch(() => null) : null;
  const plain = async (file: string) => { const stat = await fs.lstat(file).catch(() => null); return Boolean(stat?.isFile()); };
  const intact = entries.join(",") === ".openclaw,SKILL.md" && content !== null && hashToken(content) === receipt.skill_sha256 && markerDir?.join(",") === "source-origin.json"
    && await plain(skillFile) && await plain(marker) && origin?.slug === receipt.skill_slug && origin?.source === "path" && origin?.spec === receipt.source_dir;
  if (!intact) return "kept";
  await removeFiles([skillFile, marker], real);
  return "removed";
}

/**
 * The router skill this install kept for OpenClaw to read from: the one file that was written, only while it is unchanged, and
 * then the two folders only if nothing else is in them. Anything the operator put there is left, and reported.
 */
async function removeSource(gatewayDir: string, receipt: ReceiptV1): Promise<"removed" | "gone" | "kept"> {
  const source = sourceDirFor(gatewayDir);
  // Every folder on the way down must itself be a real directory: a link at any level would lead the deletion somewhere else.
  for (const dir of [path.dirname(path.dirname(source)), path.dirname(source), source]) {
    if ((await exists(dir)) && !(await plainDirectory(dir))) return "kept";
  }
  const file = path.join(source, "SKILL.md");
  const stat = await fs.lstat(file).catch(() => null);
  let outcome: "removed" | "gone" | "kept" = "gone";
  if (stat) {
    const content = stat.isFile() ? await fs.readFile(file).catch(() => null) : null;
    if (content !== null && hashToken(content) === receipt.skill_sha256) { await fs.unlink(file); outcome = "removed"; } else outcome = "kept";
  }
  for (const dir of [source, path.dirname(source)]) {
    const left = await fs.readdir(dir).catch(() => null);
    if (left === null) continue;
    if (left.length === 0) await fs.rmdir(dir).catch(() => undefined); else outcome = "kept";
  }
  return outcome;
}

/** Removes only what the receipt lists and only if it is still ours; anything the operator changed since is left and reported. */
export async function uninstallOpenclaw(options: OpenclawInstallOptions): Promise<InstallResult> {
  const opened = await openUninstall(options.gatewayDir, "openclaw", parseReceipt, { asked: options.openclawState, installed: (receipt) => receipt.state_dir, mismatch: "openclaw_state_mismatch" });
  if ("status" in opened) return opened;
  const { gatewayDir, receipt } = opened;
  // What an earlier version installed is removed the way it was installed.
  if (receipt.schema_version === receiptSchemaV1) return uninstallRouterSkill(options, gatewayDir, receipt);
  // The plugin copy and the token file are removed from where THIS gateway folder keeps them, never from a path the receipt names.
  if (receipt.plugin_dir !== pluginDirFor(gatewayDir) || receipt.token_file !== tokenFileFor(gatewayDir)) return { status: "denied", reason: "receipt_invalid" };
  const bin = options.openclawBin ?? await resolveHostBinary("openclaw");
  if (!bin) return { status: "blocked", reason: "openclaw_not_found" };
  const removed: string[] = [];
  const kept: string[] = [];
  const step = async (label: string, work: () => Promise<void>) => { try { await work(); } catch { kept.push(label); } };
  const outcome = (name: string, result: "removed" | "gone" | "kept" | "changed") => {
    if (result === "removed") removed.push(name); else if (result === "gone") removed.push(`${name}_already_gone`); else kept.push(`${name}_changed_kept`);
  };

  // The token goes first and on its own: whatever else fails below, nothing can leave it alive.
  await step("harness_not_revoked", async () => { if (!receipt.remote && (await revokeHarness(gatewayDir, receipt.harness_id))) removed.push("harness"); });
  await step("plugin_not_removed", async () => outcome("plugin", await undoPlugin(bin, receipt)));
  // A plugin that is still linked is left its files and its token file: taking them away would only break it.
  const linked = kept.includes("plugin_not_removed");
  await step("token_file_not_removed", async () => { if (linked) throw new Error("plugin_still_linked"); outcome("token_file", await removeTokenFile(receipt.token_file, receipt.token_sha256)); });
  await step("plugin_copy_not_removed", async () => { if (linked) throw new Error("plugin_still_linked"); outcome("plugin_copy", await removePluginCopy(receipt.plugin_dir, receipt.plugin_sha256)); });
  // The receipt stays while the token or the plugin may still be out there: it is the only record of them.
  if (!kept.some((label) => label.endsWith("_not_removed") || label === "harness_not_revoked")) await fs.rm(receiptPath(gatewayDir, "openclaw"), { force: true });
  return uninstalled(receipt, removed, kept);
}

/** An install of the first design (a router skill and an MCP server): the way it was always removed. */
async function uninstallRouterSkill(options: OpenclawInstallOptions, gatewayDir: string, receipt: ReceiptV1): Promise<InstallResult> {
  // The skill source is removed from where THIS gateway folder keeps it, never from a path the receipt names.
  if (receipt.source_dir !== sourceDirFor(gatewayDir)) return { status: "denied", reason: "receipt_invalid" };
  const bin = options.openclawBin ?? await resolveHostBinary("openclaw");
  if (!bin) return { status: "blocked", reason: "openclaw_not_found" };
  const removed: string[] = [];
  const kept: string[] = [];
  const step = async (label: string, work: () => Promise<void>) => { try { await work(); } catch { kept.push(label); } };

  // The token goes first and on its own: whatever else fails below, nothing can leave it alive.
  await step("harness_not_revoked", async () => { if (!receipt.remote && (await revokeHarness(gatewayDir, receipt.harness_id))) removed.push("harness"); });
  await step("mcp_server_not_removed", async () => {
    const outcome = await undoRegistration(bin, receipt);
    if (outcome === "removed") removed.push("mcp_server"); else if (outcome === "gone") removed.push("mcp_server_already_gone"); else kept.push("mcp_server_changed_kept");
  });
  await step("skill_not_removed", async () => {
    const skill = await removeSkill(receipt);
    if (skill === "removed") removed.push("skill"); else if (skill === "gone") removed.push("skill_already_gone"); else kept.push("skill_changed_kept");
  });
  await step("skill_source_not_removed", async () => {
    const source = await removeSource(gatewayDir, receipt);
    if (source === "kept") kept.push("skill_source_changed_kept"); else removed.push("skill_source");
  });
  // The receipt stays while the token or the registration may still be out there: it is the only record of them.
  if (!kept.includes("mcp_server_not_removed") && !kept.includes("harness_not_revoked")) await fs.rm(receiptPath(gatewayDir, "openclaw"), { force: true });
  return uninstalled(receipt, removed, kept);
}
