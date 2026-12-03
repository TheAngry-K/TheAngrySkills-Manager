import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { hostHome } from "../home.js";
import { resolveHostBinary } from "./host-binary.js";
import { chosenHome, identityChange, installGateway, isSha256, openUninstall, overlapsVault, parseReceiptFor, plainDirectory, readReceipt, receiptPath, remoteUninstallNote, removeFiles, resolveLanding, runHost, uninstalled, vaultRealPath, type Attempt, type Change, type InstallResult, type InstallRun, type ReceiptCommon, type RemoteInstall } from "./install-common.js";
import { exists } from "./owned-file.js";
import { hashToken, revokeHarness } from "./registry.js";
import { codexSkillText, defaultMcpName, routerSkillName } from "./router-skill.js";

/**
 * Hermes, through Hermes's own `config` commands for the MCP entry, and one plain skill folder.
 *
 * `hermes mcp add` cannot be used: it asks questions (does the server need authentication, the token, which tools to enable),
 * takes no token as an argument, and writes the token to the profile's .env even when it then fails to connect and saves
 * nothing. `hermes config set` does the same job without a prompt: `mcp_servers.<name>.url`, `mcp_servers.<name>.headers.Authorization`
 * (the template `Bearer ${MCP_<NAME>_API_KEY}`, which is what Hermes itself writes) and the token under that name in .env. Hermes
 * expands the template when it connects. The token never goes into config.yaml; it is in .env (private) and, while the command runs,
 * in the argument list of `hermes config set`, which any process of the same account can read: it is a local, per-harness,
 * read-only owner-vault token that is revoked on uninstall.
 *
 * Hermes has no command that removes a hand-placed skill (`skills uninstall` is for hub skills only), and lists a folder in its
 * skills folder holding a SKILL.md as a local skill, enabled. The folder is written here and removed only while it is exactly
 * what was written. Every command used was observed to behave as described in Hermes v0.22.5 in an isolated HERMES_HOME.
 * No reminder hook: Hermes's hook behaviour is not established.
 */
const receiptSchema = "theangryskills.gateway-install-hermes.v1";
const commandTimeoutMs = 180_000;

export type HermesInstallOptions = {
  gatewayDir: string;
  vaultRoot: string;
  port: number;
  /** An explicit Hermes home (what a test points at a throwaway one); otherwise HERMES_HOME, otherwise ~/.hermes. */
  hermesHome: string | null;
  /** An absolute path to the hermes executable, for an install that is not in a standard place. */
  hermesBin?: string | null;
  serveCommand: string;
  /** Set when the gateway is on another machine (reached through an SSH tunnel) and the token was made there. */
  remote?: RemoteInstall | null;
};

type Receipt = ReceiptCommon & {
  schema_version: typeof receiptSchema;
  target: "hermes";
  /** The effective Hermes home used, or null for Hermes's default location (where HERMES_HOME must stay unset). */
  hermes_home: string | null;
  env_key: string;
  /** How Hermes displays the stored token (first four and last four characters): enough to tell it is still this install's. */
  token_mask: string;
  skill_slug: string;
  skill_dir: string;
  skill_sha256: string;
};

const slug = routerSkillName;
const homeOf = (home: string | null) => home ?? path.join(hostHome(), ".hermes");
const skillDirFor = (home: string | null) => path.join(homeOf(home), "skills", slug);
/** Hermes names the .env variable after the server: upper-cased, every other character an underscore. */
const envKeyFor =(mcpName: string) => `MCP_${mcpName.toUpperCase().replace(/[^A-Z0-9_]/g, "_").replace(/^_+|_+$/g, "")}_API_KEY`;
/** Hermes prints a stored credential as its first four and last four characters. */
const maskOf = (value: string) => `${value.slice(0, 4)}...${value.slice(-4)}`;
const headerTemplate = (envKey: string) => `Bearer \${${envKey}}`;
/**
 * What `hermes config get mcp_servers.<name>` prints for exactly the entry this install writes while the token is stored: Hermes expands
 * the ${NAME} template when it reads a header and shows a credential as its first and last four characters. This proves that Hermes
 * itself reads the entry back, and that the template reaches the token; it proves nothing about who owns an entry (a different header
 * that ends in the same four characters prints the same), which is decided from the raw file below.
 */
const shownEntry = (url: string, tokenMask: string) => `url: ${url}\nheaders:\n  Authorization: Bear...${tokenMask.slice(-4)}`;

type EntryState = "url" | "full" | "other";

/**
 * Whether the file has a construct under which lines that look like our entry could belong to something else, or the effective mapping
 * could be a different one from what lines show: a quoted scalar that runs over several lines, a block scalar (`|` or `>`), a complex key
 * (`? `), a tag, a flow-style line at the top level. Quoted strings that open and close on one line (an ordinary configuration is full of
 * them) are fine. When in doubt this says yes, and the entry is then left alone.
 */
/** Windows line endings (`\r\n`) are ordinary and read as `\n`; a carriage return on its own is a boundary to some readers and not to others, so null. */
function normalizeEol(text: string): string | null {
  const plain = text.replace(/\r\n/g, "\n");
  return plain.includes("\r") ? null : plain;
}

function yamlHazard(lines: string[]): boolean {
  for (const line of lines) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    let closed = line.replace(/"(?:[^"\\]|\\.)*"/g, "").replace(/'(?:[^']|'')*'/g, "");
    // What follows a comment marker is a comment, whatever it contains (an apostrophe, a `!`): cut it off, unless a quote opens before it
    const opener = closed.search(/(^|[\s:[{,-])["']/);
    const comment = closed.search(/\s#/);
    if (opener >= 0 && (comment < 0 || opener <= comment)) return true; // a quote that opens and does not close on this line
    if (comment >= 0) closed = closed.slice(0, comment);
    if (/(:|-)\s+[|>][+-]?[0-9]?[+-]?\s*(#.*)?$/.test(closed)) return true; // block scalar
    if (/^\s*\?(\s|$)/.test(closed) || /(^|[\s:[,])![!\w<]/.test(closed) || /^[{[]/.test(closed)) return true;
  }
  return false;
}
/**
 * The server entry as it is written in the config file Hermes names, read raw (Hermes only displays a credential masked, and the mask of
 * somebody else's header can equal ours). The entry is "url" when it is exactly the one line this install writes first, "full" when it is
 * exactly that line and the one Authorization template line after it. Anything else (no such entry, a field added or taken away, another
 * header, comments, flow style, a repeated key, tabs, trailing spaces, in any other layout) is "other": not provably ours, so it is never
 * removed or written over.
 */
async function entryState(configFile: string, name: string, url: string, envKey: string): Promise<EntryState> {
  const read = await fs.readFile(configFile, "utf8"); // unreadable: an error (the install rolls back, the uninstall leaves everything), never a guess
  const text = normalizeEol(read);
  if (text === null) return "other";
  const lines = text.split("\n");
  if (yamlHazard(lines)) return "other";
  // More than one document, or a document-start marker after content, and Hermes may read a different mapping than the one found here.
  const meaningful = lines.findIndex((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  if (lines.some((line, index) => /^(---|\.\.\.)(\s|$)/.test(line) && !(line.startsWith("---") && index === meaningful))) return "other";
  const tops = lines.filter((line) => /^["']?mcp_servers["']?\s*:/.test(line));
  if (tops.length !== 1 || tops[0] !== "mcp_servers:") return "other";
  const start = lines.indexOf("mcp_servers:");
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) break;
    block.push(line);
  }
  // Merge keys, anchors and aliases can put another entry under this name, and a quoted key is the same key to a YAML reader.
  if (block.some((line) => /<<\s*:|(^|[\s:[,])[&*][A-Za-z0-9_-]/.test(line))) return "other";
  const heads = block.map((line, index) => ({ line, index })).filter(({ line }) => new RegExp(`^ {2}["']?${name}["']?\\s*:`).test(line));
  if (heads.length !== 1 || heads[0]!.line !== `  ${name}:`) return "other";
  const body: string[] = [];
  for (const line of block.slice(heads[0]!.index + 1)) {
    if (/^ {2}\S/.test(line) || (line.length > 0 && !line.startsWith(" "))) break;
    body.push(line);
  }
  while (body.length > 0 && body[body.length - 1]!.trim() === "") body.pop();
  const want = [`    url: ${url}`, "    headers:", `      Authorization: ${headerTemplate(envKey)}`];
  if (body.length === 1 && body[0] === want[0]) return "url";
  return body.length === 3 && body.every((line, index) => line === want[index]) ? "full" : "other";
}

/** Hermes reads its location from the environment: an explicit home is passed, and the default means the variable is unset. */
function run(bin: string, args: string[], home: string | null) {
  const result = runHost(bin, args, { HERMES_HOME: home }, commandTimeoutMs);
  return { ...result, stdout: result.stdout.trim() };
}

type Read = { kind: "value"; value: string } | { kind: "unset" } | { kind: "unreadable" };

/** Where Hermes says a file lives (`hermes config path`, `hermes config env-path`): the last line it prints, after any preamble on stderr. */
function hermesPath(bin: string, home: string | null, which: "path" | "env-path"): string | null {
  const result = run(bin, ["config", which], home);
  const line = result.ok ? result.stdout.split("\n").pop()?.trim() ?? "" : "";
  return path.isAbsolute(line) && !/[\u0000-\u001f\u007f]/.test(line) ? line : null;
}

type StoredToken = { kind: "one"; value: string } | { kind: "none" } | { kind: "ambiguous" } | { kind: "unparsable" };
/**
 * The token stored for `key`, read from the .env Hermes names (`config get` only shows a mask). Hermes writes it as exactly `KEY=<value>`;
 * the key must be on exactly one line, and that line must be exactly that, with no quoting, spacing, `export`, comment or carriage return
 * (and any other line that could define the same key makes it ambiguous: Hermes uses the last definition, and a parser that picks the
 * first can be fooled). A file with a line that could open a multi-line value or write a key quoted (a quote this reader does not
 * understand) is "unparsable": a line that looks like our assignment may be inside somebody's value, so nothing in such a file is ever
 * treated as this install's. A stray line without a quote (which a dotenv reader ignores) does not matter. Anything that is not
 * unambiguous is never treated as this install's.
 */
async function storedToken(envFile: string, key: string): Promise<StoredToken> {
  const read = await fs.readFile(envFile, "utf8").catch(() => null);
  if (read === null) return { kind: "none" };
  // A carriage return on its own is a boundary to some readers and not to others: a definition can hide after one. Not understood, so not ours.
  const text = normalizeEol(read);
  if (text === null) return { kind: "unparsable" };
  // A key, `=`, then nothing, a double-quoted value, a single-quoted value (a backslash escapes a quote in both), or a value that does not
  // start with a quote; after a quoted value, only a comment. Whitespace cannot be absorbed by the unquoted form, so `KEY= "open` is not simple.
  const simple = /^\s*(export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*(?:"(?:[^"\\]|\\.)*"\s*(?:#.*)?|'(?:[^'\\]|\\.)*'\s*(?:#.*)?|[^\s"'].*)?$/;
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("#") || simple.test(line)) continue;
    if (/["']/.test(line)) return { kind: "unparsable" };
  }
  const definitions = text.split("\n").filter((line) => new RegExp(`^\\s*(export\\s+)?${key}\\s*[=:]`).test(line));
  if (definitions.length === 0) return { kind: "none" };
  if (definitions.length > 1) return { kind: "ambiguous" };
  const exact = new RegExp(`^${key}=([^\\s"'#]+)$`).exec(definitions[0]!);
  return exact ? { kind: "one", value: exact[1]! } : { kind: "ambiguous" };
}

/**
 * `hermes config get <key>`: exit 0 and the value on stdout, or exit 1 and "Config key not set: <key>" as the last line of stderr
 * (a home Hermes has not seen before first prints a few lines about preparing its runtime, there too). Anything else is not an answer.
 */
function configGet(bin: string, home: string | null, key: string): Read {
  const result = run(bin, ["config", "get", key], home);
  if (result.ok) return { kind: "value", value: result.stdout };
  const last = result.text.trim().split("\n").pop();
  if (result.code === 1 && last === `Config key not set: ${key}`) return { kind: "unset" };
  return { kind: "unreadable" };
}

function parseReceipt(text: string): Receipt {
  return parseReceiptFor(text, receiptSchema, "hermes", (row, str) => {
    const home = row.hermes_home === null ? null : typeof row.hermes_home === "string" && path.isAbsolute(row.hermes_home) && !/[\u0000-\u001f\u007f]/.test(row.hermes_home) ? row.hermes_home : undefined;
    return home !== undefined && str("env_key") === envKeyFor(str("mcp_name")) && /^[0-9a-f]{4}\.\.\.[0-9a-f]{4}$/.test(str("token_mask"))
      && str("skill_slug") === slug && str("skill_dir") === skillDirFor(home) && isSha256(str("skill_sha256"));
  });
}

const routerText = (mcpName: string, serveCommand: string) => codexSkillText({ mcpName, serveCommand });
const serverKey = (mcpName: string, leaf: string) => `mcp_servers.${mcpName}${leaf}`;

export async function planHermesInstall(options: HermesInstallOptions) {
  const mcpName = defaultMcpName;
  const home = chosenHome(options.hermesHome, process.env.HERMES_HOME?.trim() ? process.env.HERMES_HOME : null);
  const skillDir = skillDirFor(home);
  const envKey = envKeyFor(mcpName);
  const url = `http://127.0.0.1:${options.port}/mcp`;
  const gatewayDir = path.resolve(options.gatewayDir);
  const vaultReal = await vaultRealPath(options);
  const bin = options.hermesBin ?? await resolveHostBinary("hermes");
  // Where writing to `target` would really land, following a link at the end even when it leads nowhere yet (a write through it
  // creates the file at the far end), and a chain of them; too many links in a row is not safe, and a link that cannot be read is an error, not a pass.
  const unsafe = async (target: string) => {
    let current = target;
    for (let hops = 0; hops < 9; hops++) {
      const landing = await resolveLanding(current);
      if (vaultReal && landing && overlapsVault(landing, vaultReal)) return true;
      const stat = await fs.lstat(current).catch(() => null);
      if (!stat?.isSymbolicLink()) return false;
      current = path.resolve(path.dirname(current), await fs.readlink(current));
    }
    return true;
  };
  const existing = await readReceipt(gatewayDir, "hermes", parseReceipt);
  // A home with a line break or other control character cannot be passed on reliably: refuse it before anything is registered.
  const unrepresentable = home !== null && /[\u0000-\u001f\u007f]/.test(home);
  let entry: Read = { kind: "unreadable" };
  let envValue: Read = { kind: "unreadable" };
  // Hermes names the two files it writes: they must be where this install expects them (directly in the home), and nowhere near the vault.
  let configFile: string | null = null;
  let envFile: string | null = null;
  let anyUnsafe = false;
  if (await unsafe(skillDir)) anyUnsafe = true;
  if (bin && !unrepresentable) {
    configFile = hermesPath(bin, home, "path");
    envFile = hermesPath(bin, home, "env-path");
    for (const location of [configFile, envFile]) if (location && await unsafe(location)) anyUnsafe = true;
    entry = configGet(bin, home, serverKey(mcpName, ""));
    envValue = configGet(bin, home, envKey);
  }
  const skillsStat = await fs.stat(path.dirname(skillDir)).catch(() => null);
  const elsewhere = Boolean(bin) && !unrepresentable && (configFile !== path.join(homeOf(home), "config.yaml") || envFile !== path.join(homeOf(home), ".env"));
  const locations = [skillDir, ...(configFile ? [configFile] : []), ...(envFile ? [envFile] : [])];
  // The token goes into .env: a file other users can read would expose it, so it is refused rather than made private behind the operator's back.
  const envStat = envFile ? await fs.stat(envFile).catch(() => null) : null;
  // A token stored in a file this install cannot read line by line could never be proved its own again, so it is not stored there.
  const envParse: StoredToken = envFile ? await storedToken(envFile, envKey) : { kind: "none" };
  const state = unrepresentable ? "hermes_home_invalid"
    : existing === "invalid" ? "receipt_invalid"
    : existing?.state === "installed" ? "already_installed"
    : existing?.state === "installing" ? "incomplete_install"
    : (skillsStat && !skillsStat.isDirectory()) || anyUnsafe ? "hermes_home_unsafe"
    : bin && (entry.kind === "unreadable" || envValue.kind === "unreadable" || !configFile || !envFile) ? "hermes_unavailable"
    : elsewhere ? "hermes_files_elsewhere"
    : envStat && (envStat.mode & 0o077) !== 0 ? "env_file_readable_by_others"
    : envParse.kind === "unparsable" ? "env_file_unparsable"
    : entry.kind === "value" ? "mcp_name_taken"
    // The token goes under a name Hermes derives from the server name; a key already there is the operator's, and is never replaced.
    : envValue.kind === "value" ? "env_key_taken"
    : await exists(skillDir) ? "skill_path_exists" : "ready";
  const skillText = routerText(mcpName, options.serveCommand);
  const changes: Change[] = [
    identityChange(options),
    { kind: "write_skill", description: "Add the router skill to Hermes's skills folder; Hermes lists it as a local skill", detail: `${skillDir}: SKILL.md` },
    { kind: "run_command", description: "Register the gateway as an HTTP MCP server in Hermes's config.yaml", detail: `hermes config set ${serverKey(mcpName, ".url")} ${url}` },
    { kind: "run_command", description: "Point the server at the token by name: config.yaml holds a template, never the token", detail: `hermes config set ${serverKey(mcpName, ".headers.Authorization")} ${headerTemplate(envKey)}` },
    { kind: "run_command", description: "Store the token in Hermes's private .env", detail: `hermes config set ${envKey} <token created at apply>` },
    { kind: "write_receipt", description: "Record what was installed so it can be undone", detail: receiptPath(gatewayDir, "hermes") },
  ];
  return { mcpName, home, skillDir, envKey, url, changes, state, vaultReal, bin, skillText, gatewayDir, locations, envFile, configFile, unsafe };
}

/** Without `apply` this only describes the changes. With it, every step is undone again if a later one fails. */
export async function installHermes(options: HermesInstallOptions, apply: boolean): Promise<InstallResult> {
  const plan = await planHermesInstall(options);
  const common = {
    changes: plan.changes, skill_md: plan.skillText, serve_command: options.serveCommand,
    reminder_hook: "not installed: Hermes's hook behaviour is not established",
    note_backup: "Hermes keeps private backups of its config.yaml; they hold only the token's name, never the token.",
  };
  // What this install has actually written, so that a failure takes out that and nothing else.
  const wrote = { entry: false, token: false };
  const steps = async ({ bin, token, receipt, done }: InstallRun<Receipt>) => {
    await fs.mkdir(path.dirname(plan.skillDir), { recursive: true });
    const skillsReal = await fs.realpath(path.dirname(plan.skillDir));
    // The plan looked at these a moment ago; what they resolve to now must still be clear of the vault.
    for (const location of plan.locations) if (await plan.unsafe(location)) throw new Error("hermes_home_unsafe");
    const skillReal = path.join(skillsReal, slug);
    await fs.mkdir(skillReal);
    const handle = await fs.open(path.join(skillReal, "SKILL.md"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    try { await handle.writeFile(plan.skillText); } finally { await handle.close(); }
    done.push("write_skill");
    // Hermes has no guarded write: the name and the key are looked at again just before each is written, which narrows (but cannot close)
    // the window in which the operator could create either one after the plan looked.
    const free = (key: string) => configGet(bin, plan.home, key).kind === "unset";
    if (!free(serverKey(plan.mcpName, ""))) throw new Error("mcp_name_taken");
    const configFile = plan.configFile!;
    const state = () => entryState(configFile, plan.mcpName, plan.url, plan.envKey);
    for (const [key, value, label] of [
      [serverKey(plan.mcpName, ".url"), plan.url, "set_url"],
      [serverKey(plan.mcpName, ".headers.Authorization"), headerTemplate(plan.envKey), "set_header"],
      [plan.envKey, token, "set_token"],
    ] as const) {
      // Each write goes ahead only while the entry is still exactly what this install has written so far: something added to it in between is
      // the operator's, and is not written over.
      if (label === "set_header" && (await state()) !== "url") throw new Error("mcp_entry_changed");
      if (label === "set_token") {
        if ((await state()) !== "full") throw new Error("mcp_entry_changed");
        if (!free(plan.envKey)) throw new Error("env_key_taken");
        wrote.token = true; // from here on a failure may have left the token behind
      } else wrote.entry = true;
      if (!run(bin, ["config", "set", key, value], plan.home).ok) throw new Error(`${label}_failed`);
      done.push(label);
    }
    // Hermes itself must read the result back as exactly this server and nothing more, the stored token must be exactly the one made
    // here (compared by hash, from the file Hermes wrote it to), that file must be private, and the skill must be listed enabled.
    const shown = configGet(bin, plan.home, serverKey(plan.mcpName, ""));
    const stored = plan.envFile ? await storedToken(plan.envFile, plan.envKey) : { kind: "none" } as StoredToken;
    const envMode = plan.envFile ? (await fs.stat(plan.envFile).catch(() => null))?.mode : undefined;
    if (shown.kind !== "value" || shown.value !== shownEntry(plan.url, receipt.token_mask) || (await state()) !== "full"
      || stored.kind !== "one" || hashToken(stored.value) !== receipt.token_sha256 || envMode === undefined || (envMode & 0o077) !== 0) {
      throw new Error("hermes_did_not_accept_the_entry");
    }
    const listed = run(bin, ["skills", "list", "--source", "local"], plan.home);
    if (!listed.ok || !listed.text.split("\n").some((line) => line.includes(slug) && /enabled/.test(line))) throw new Error("skill_not_listed");
  };
  const rollback = async ({ bin, receipt }: InstallRun<Receipt>, attempt: Attempt) => {
    // Something of this install's that no longer reads back as it was written cannot be taken out safely: it is reported, not forgotten.
    if (wrote.entry || wrote.token) await attempt("config", async () => { const left = await undoConfig(bin, receipt, { configFile: plan.configFile, envFile: plan.envFile }, wrote); if (left.entry === "changed" || left.token === "changed") throw new Error("config_changed"); });
    await attempt("skill", async () => { if ((await removeSkill(receipt)) === "kept") throw new Error("skill_changed"); });
  };
  return installGateway<Receipt>({
    host: "hermes", schema: receiptSchema, options, apply, plan, steps, rollback,
    refused: { skill_dir: plan.skillDir },
    preview: {
      ...common, undo: "gateway uninstall --target hermes",
      note: "Run again with --apply to make these changes. Hermes does not connect while saving: after applying, `hermes mcp test " + plan.mcpName + "` checks the gateway is reachable.",
    },
    fields: (token) => ({ hermes_home: plan.home, env_key: plan.envKey, token_mask: maskOf(token), skill_slug: slug, skill_dir: plan.skillDir, skill_sha256: hashToken(plan.skillText) }),
    installed: () => ({
      skill_dir: plan.skillDir, mcp_name: plan.mcpName, url: plan.url, env_key: plan.envKey,
      governed: false, certified: false, serve_command: options.serveCommand, reminder_hook: common.reminder_hook, note_backup: common.note_backup,
      note: `Start a new Hermes session, or /reload-mcp in an open one. \`hermes mcp test ${plan.mcpName}\` checks the gateway is reachable; if it is not, start it: ${options.serveCommand}`,
    }),
  });
}

type Outcome = "removed" | "gone" | "changed";

/**
 * Takes the entry out, but only the parts that are still this install's, each judged on its own before anything is written, from the raw
 * files Hermes names (what Hermes displays is masked, and a mask can match somebody else's credential): the server entry (only while it is
 * exactly what this install wrote: a field added or taken away, or a different header, makes it theirs; a rollback also accepts the entry
 * with just the URL in it, which is a stage of the install itself) and the token (only while its key is on one line of the .env, written
 * as this install wrote it, and hashes to the one made here). When the entry is not ours the token stays too: that entry may be using it.
 */
async function undoConfig(bin: string, receipt: Receipt, known: { configFile: string | null; envFile: string | null } | null, written?: { entry: boolean; token: boolean }): Promise<{ entry: Outcome; token: Outcome }> {
  // Rolling back an install that stopped half way: only what it wrote is looked at.
  const parts = written ?? { entry: true, token: true };
  const entryRead = parts.entry ? configGet(bin, receipt.hermes_home, serverKey(receipt.mcp_name, "")) : { kind: "unset" } as Read;
  const tokenRead = parts.token ? configGet(bin, receipt.hermes_home, receipt.env_key) : { kind: "unset" } as Read;
  if (entryRead.kind === "unreadable" || tokenRead.kind === "unreadable") throw new Error("hermes_unavailable");
  const configFile = known?.configFile ?? hermesPath(bin, receipt.hermes_home, "path");
  const envFile = known?.envFile ?? hermesPath(bin, receipt.hermes_home, "env-path");
  if (configFile !== path.join(homeOf(receipt.hermes_home), "config.yaml") || envFile !== path.join(homeOf(receipt.hermes_home), ".env")) throw new Error("hermes_unavailable");
  let entry: Outcome = "gone";
  if (entryRead.kind === "value") {
    const state = await entryState(configFile, receipt.mcp_name, receipt.url, receipt.env_key);
    entry = state === "full" || (written !== undefined && state === "url") ? "removed" : "changed";
  }
  let stored: Outcome = "gone";
  if (tokenRead.kind === "value") {
    const found = await storedToken(envFile, receipt.env_key);
    stored = found.kind === "one" && hashToken(found.value) === receipt.token_sha256 && entry !== "changed" ? "removed" : "changed";
  }
  // A key that has vanished between the read and the removal is what was wanted.
  const unset = (key: string) => {
    if (!run(bin, ["config", "unset", key], receipt.hermes_home).ok && configGet(bin, receipt.hermes_home, key).kind !== "unset") throw new Error("config_unset_failed");
  };
  if (entry === "removed") unset(serverKey(receipt.mcp_name, ""));
  if (stored === "removed") unset(receipt.env_key);
  return { entry, token: stored };
}

/** Deletes the skill folder, only while it is a real directory holding nothing but SKILL.md, unchanged. */
async function removeSkill(receipt: Receipt): Promise<"removed" | "gone" | "kept"> {
  const real = await plainDirectory(receipt.skill_dir);
  if (!real) return (await exists(receipt.skill_dir)) ? "kept" : "gone";
  const entries = await fs.readdir(real);
  const file = path.join(real, "SKILL.md");
  const stat = await fs.lstat(file).catch(() => null);
  const content = stat?.isFile() ? await fs.readFile(file).catch(() => null) : null;
  if (entries.join(",") !== "SKILL.md" || content === null || hashToken(content) !== receipt.skill_sha256) return "kept";
  await removeFiles([file], real);
  return "removed";
}

/** Removes only what the receipt lists and only if it is still ours; anything the operator changed since is left and reported. */
export async function uninstallHermes(options: HermesInstallOptions): Promise<InstallResult> {
  const opened = await openUninstall(options.gatewayDir, "hermes", parseReceipt, { asked: options.hermesHome, installed: (receipt) => receipt.hermes_home, mismatch: "hermes_home_mismatch" });
  if ("status" in opened) return opened;
  const { gatewayDir, receipt } = opened;
  const removed: string[] = [];
  const kept: string[] = [];
  const step = async (label: string, work: () => Promise<void>) => { try { await work(); } catch { kept.push(label); } };

  // The token goes first and on its own, before Hermes is even looked for: whatever else fails below, nothing can leave it alive.
  await step("harness_not_revoked", async () => { if (!receipt.remote && (await revokeHarness(gatewayDir, receipt.harness_id))) removed.push("harness"); });
  const given = options.hermesBin ?? null;
  const bin = given ? (await fs.access(given, constants.X_OK).then(() => given, () => null)) : await resolveHostBinary("hermes");
  // Without Hermes its configuration cannot be read, so it is left, and so is the receipt that records it.
  if (!bin) return { status: "blocked", reason: "hermes_not_found", removed, kept, note: `${receipt.remote ? remoteUninstallNote(receipt.harness_id) : "The gateway token is revoked."} Hermes's config entry and .env key are still there. Run the uninstall again where Hermes can be found.` };
  await step("config_not_removed", async () => {
    const outcome = await undoConfig(bin, receipt, null);
    if (outcome.entry === "removed") removed.push("config_entry"); else if (outcome.entry === "gone") removed.push("config_entry_already_gone"); else kept.push("config_entry_changed_kept");
    if (outcome.token === "removed") removed.push("token"); else if (outcome.token === "changed" && outcome.entry !== "changed") kept.push("token_changed_kept");
  });
  await step("skill_not_removed", async () => {
    const skill = await removeSkill(receipt);
    if (skill === "removed") removed.push("skill"); else if (skill === "gone") removed.push("skill_already_gone"); else kept.push("skill_changed_kept");
  });
  // The receipt stays while the token or the config entry may still be out there: it is the only record of them. A token somebody
  // else replaced is not ours to record.
  if (!kept.includes("config_not_removed") && !kept.includes("config_entry_changed_kept") && !kept.includes("harness_not_revoked")) await fs.rm(receiptPath(gatewayDir, "hermes"), { force: true });
  return uninstalled(receipt, removed, kept);
}
