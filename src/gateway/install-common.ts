import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { enrollHarness, hashToken, prepareGatewayDir, reserveIdentity, revokeHarness, type Reserved } from "./registry.js";

/**
 * What the four gateway installers (Claude Code, Codex, OpenClaw, Hermes) have in common: the receipt that journals an
 * install, the checks before one, the rollback after a failed one, and how an uninstall starts. Each target keeps its own
 * steps and passes them in.
 */

export type Change = { kind: string; description: string; detail?: string };

export type InstallResult = { status: "preview" | "ok" | "blocked" | "denied" | "unavailable"; reason: string; [key: string]: unknown };

/**
 * A harness identity that was made on another machine, the one that runs the gateway (`v2 gateway enroll` there), and brought here. The
 * gateway only listens on that machine's loopback, so this machine reaches it through an SSH tunnel to its own 127.0.0.1; nothing is
 * enrolled here and there is no vault here. A preview has no identity yet; an apply needs one.
 */
export type RemoteInstall = { identity: { harnessId: string; token: string } | null; sshTarget?: string | null };

/** Why a remote install cannot go ahead, or null. The id must be one `enroll --host <host>` made, and the token the 64 hex characters it shows once. */
function remoteProblem(host: string, remote: RemoteInstall | null | undefined, apply: boolean): string | null {
  if (!remote) return null;
  if (!remote.identity) return apply ? "remote_identity_required" : null;
  if (!new RegExp(`^${host}-[0-9a-f]{16}$`).test(remote.identity.harnessId) || !/^[0-9a-f]{64}$/.test(remote.identity.token)) return "remote_identity_invalid";
  return null;
}

/** The identity an install uses: the one brought from the gateway's machine, or a new one made here (which is then enrolled here). */
export function identityFor(host: string, remote: RemoteInstall | null | undefined): Reserved {
  return remote?.identity ? { id: remote.identity.harnessId, token: remote.identity.token } : reserveIdentity(host);
}

/**
 * An install on another machine that did not finish (refused, blocked or rolled back) after the gateway's machine had already made the identity:
 * nothing here holds that identity and nothing here can revoke it, but it is valid there. The result says so, with the id and where to revoke it.
 */
export function remoteLeftover(result: InstallResult, remote: RemoteInstall | null | undefined, host: string): InstallResult {
  if (!remote?.identity || result.status === "ok" || result.status === "preview" || remoteProblem(host, remote, true) !== null) return result;
  return {
    ...result, harness_id: remote.identity.harnessId,
    remote_note: `This install did not finish, so the identity just made on the machine that runs the gateway is not in use, but it is still valid there. Revoke it there: v2 gateway revoke --harness-id ${remote.identity.harnessId}`,
  };
}

/** What `uninstall` says when the token was made on another machine: this machine cannot revoke it. */
export function remoteUninstallNote(harnessId: string): string {
  return `This harness's token was made on the machine that runs the gateway and is still valid there. Revoke it there: v2 gateway revoke --harness-id ${harnessId}`;
}

/** The identity from the output of `v2 gateway enroll --json` on the gateway's machine (anything printed around that JSON, such as an SSH banner, is ignored). */
export function identityFromEnroll(text: string, host: string): { harnessId: string; token: string } | null {
  const candidates = [text.trim(), ...text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("{")).reverse()];
  for (const candidate of candidates) {
    try {
      const row = JSON.parse(candidate) as { status?: unknown; reason?: unknown; host?: unknown; harness_id?: unknown; token?: unknown };
      // `enroll` prints the host it made the identity for as well as the id, and the two must agree with each other and with the harness being installed.
      if (row.status === "ok" && row.reason === "harness_enrolled" && row.host === host && typeof row.harness_id === "string" && typeof row.token === "string"
        && new RegExp(`^${host}-[0-9a-f]{16}$`).test(row.harness_id) && /^[0-9a-f]{64}$/.test(row.token)) return { harnessId: row.harness_id, token: row.token };
    } catch { /* not the JSON line */ }
  }
  return null;
}

/** The real path of the vault to install against, or null on another machine: there is no vault there, and an empty path would resolve to the current directory and make that the "vault". */
export async function vaultRealPath(options: { vaultRoot: string; remote?: RemoteInstall | null }): Promise<string | null> {
  return options.remote ? null : await fs.realpath(path.resolve(options.vaultRoot)).catch(() => null);
}

/** The first change of every install plan: where the harness identity comes from. */
export function identityChange(options: { gatewayDir: string; port: number; remote?: RemoteInstall | null }): Change {
  return options.remote
    ? { kind: "use_remote_identity", description: "Use the harness identity made on the machine that runs the gateway (its token arrives on standard input); nothing is enrolled here", detail: `reached through an SSH tunnel to 127.0.0.1:${options.port}` }
    : { kind: "enroll_harness", description: "Create a read-only owner-vault harness entry and token in the gateway directory", detail: path.resolve(options.gatewayDir) };
}

/** The location an install was asked for: the explicit option, else the host's environment variable, else null for the host's own default. */
export function chosenHome(explicit: string | null, fromEnv: string | null | undefined): string | null {
  const chosen = explicit ?? fromEnv ?? null;
  return chosen ? path.resolve(chosen) : null;
}

/**
 * Runs the host's own command. `locations` are the environment variables that tell it where its files are: a chosen location is
 * passed on, and the default location means the variable is not set at all.
 */
export function runHost(bin: string, args: string[], locations: Record<string, string | null>, timeout: number) {
  const env = { ...process.env };
  for (const [name, value] of Object.entries(locations)) if (value) env[name] = value; else delete env[name];
  const child = spawnSync(bin, args, { encoding: "utf8", timeout, env });
  const stdout = child.stdout ?? "";
  return { ok: child.status === 0, code: child.status, stdout, text: `${stdout}${child.stderr ?? ""}` };
}

export function receiptPath(gatewayDir: string, target: string): string {
  return path.join(gatewayDir, "installs", `${target}.json`);
}

export const isSha256 = (value: string) => /^[0-9a-f]{64}$/.test(value);

/** What every install receipt has: the first five fields and the last four (the target's own sit between them). */
export type ReceiptCommon = {
  schema_version: string;
  state: "installing" | "installed";
  target: string;
  harness_id: string;
  mcp_name: string;
  url: string;
  token_sha256: string;
  installed_at: number;
  remote?: boolean;
};

/** Strict: a receipt is data from disk, and what uninstall deletes is decided from it. `own` judges the fields only this target has. */
export function parseReceiptFor<R extends ReceiptCommon>(text: string, schema: string, target: string, own: (row: Record<string, unknown>, str: (key: string) => string) => boolean): R {
  const row = JSON.parse(text) as Record<string, unknown>;
  const str = (key: string) => (typeof row[key] === "string" ? row[key] as string : "");
  const valid = row.schema_version === schema && (row.state === "installing" || row.state === "installed") && row.target === target
    && /^[a-z][a-z0-9-]{0,31}-[0-9a-f]{16}$/.test(str("harness_id")) && /^[A-Za-z0-9_-]{1,64}$/.test(str("mcp_name"))
    && /^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(str("url")) && isSha256(str("token_sha256")) && typeof row.installed_at === "number" && own(row, str);
  if (!valid) throw new Error("receipt_invalid");
  return row as unknown as R;
}

export async function readReceipt<R>(gatewayDir: string, target: string, parse: (text: string) => R): Promise<R | "invalid" | null> {
  const text = await fs.readFile(receiptPath(gatewayDir, target), "utf8").catch(() => null);
  if (text === null) return null;
  try { return parse(text); } catch { return "invalid"; }
}

/** First publication fails if a receipt exists; later updates replace it. Either way a reader never sees half of one. */
export async function publishReceipt(gatewayDir: string, receipt: object, replace: boolean, target: string): Promise<void> {
  const dir = path.join(gatewayDir, "installs");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(receipt)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (replace) await fs.rename(temporary, receiptPath(gatewayDir, target)); else await fs.link(temporary, receiptPath(gatewayDir, target));
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Removes the receipt only if it is the one this install wrote: another install's journal is not ours to delete. */
async function removeReceiptIfOurs(gatewayDir: string, target: string, harnessId: string): Promise<void> {
  const text = await fs.readFile(receiptPath(gatewayDir, target), "utf8").catch(() => null);
  if (text === null) return;
  let ours = false;
  try {
    ours = (JSON.parse(text) as { harness_id?: unknown }).harness_id === harnessId;
  } catch {
    /* not a receipt of ours */
  }
  // Outside the try: a removal that fails is a failure the caller must see, not "nothing to do".
  if (ours) await fs.rm(receiptPath(gatewayDir, target), { force: true });
}

/** The real path `target` would have once created: its nearest existing ancestor, resolved, plus the part that does not exist yet. */
export async function resolveLanding(target: string): Promise<string | null> {
  const rest: string[] = [];
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    const real = await fs.realpath(current).catch(() => null);
    if (real) return path.join(real, ...rest.reverse());
    if (current === path.dirname(current)) return null;
    rest.push(path.basename(current));
  }
}

export function overlapsVault(landing: string, vaultReal: string): boolean {
  return landing === vaultReal || landing.startsWith(vaultReal + path.sep) || vaultReal.startsWith(landing + path.sep);
}

/**
 * The real path of an install's folder, but only if it is a plain directory: the last name on the path is not a symlink.
 * A folder that was moved elsewhere and replaced by a link must not be followed (what is inside the link's target is not
 * ours to delete), so anything else is null.
 */
export async function plainDirectory(dir: string): Promise<string | null> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  const parent = await fs.realpath(path.dirname(dir)).catch(() => null);
  const real = await fs.realpath(dir).catch(() => null);
  return parent && real && real === path.join(parent, path.basename(dir)) ? real : null;
}

/** Writes `bytes` to a file that must not exist yet; whatever a failed write leaves is removed again (the file is this call's own). */
export async function createFile(file: string, bytes: Buffer | string, mode: number): Promise<void> {
  const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    try { await handle.writeFile(bytes); } finally { await handle.close(); }
  } catch (error) {
    await fs.rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Removes a token file while it still holds the token whose hash the receipt recorded; anything else there is not ours. */
export async function removeTokenFile(file: string, tokenSha256: string): Promise<"removed" | "gone" | "kept"> {
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat) return "gone";
  const content = stat.isFile() ? await fs.readFile(file, "utf8").catch(() => null) : null;
  if (content === null || hashToken(content.trim()) !== tokenSha256) return "kept";
  await fs.unlink(file);
  return "removed";
}

/** Removes the given files, then any directory under `root` they leave empty, then `root` itself if it is empty. */
export async function removeFiles(files: string[], root: string): Promise<void> {
  for (const file of files) await fs.rm(file, { force: true });
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) await walk(path.join(dir, entry.name));
    await fs.rmdir(dir).catch(() => undefined);
  };
  await walk(root);
}

export type Attempt = (label: string, undo: () => unknown) => Promise<void>;

/** What a target's steps get: the host's command, the prepared gateway folder, this install's token and journal receipt, the steps done so far, and fields for the failure answer. */
export type InstallRun<R extends ReceiptCommon> = { bin: string; gatewayDir: string; token: string; receipt: R; done: string[]; failure: Record<string, unknown> };

/** What a target gives the shared install flow: its plan, what it answers at each point, and its own steps. */
export type Install<R extends ReceiptCommon> = {
  host: string;
  schema: string;
  options: { gatewayDir: string; remote?: RemoteInstall | null };
  apply: boolean;
  plan: { state: string; bin: string | null; vaultReal: string | null; mcpName: string; url: string };
  /** What a refusal carries next to its reason. */
  refused: Record<string, unknown>;
  /** What a preview answers after its status and reason. */
  preview: Record<string, unknown>;
  /** The receipt's own fields. */
  fields: (token: string) => Omit<R, keyof ReceiptCommon>;
  /** The target's own steps, in order; a failing one throws. Whatever this returns is merged into the receipt that is finally published. */
  steps: (run: InstallRun<R>) => Promise<Partial<R> | void>;
  /** Undoes what `steps` did, each part through `attempt` so that one failing leaves the others to run. */
  rollback: (run: InstallRun<R>, attempt: Attempt) => Promise<void>;
  /** What a finished install answers after its status, reason and harness id. */
  installed: (run: InstallRun<R>) => Record<string, unknown>;
};

/**
 * Without `apply` this only describes the changes. With it, the receipt is journaled first as `installing` (so a crash mid-install leaves
 * something `uninstall` can clean up instead of a live registration nobody remembers), the target's steps run, and the receipt is replaced
 * atomically by `installed`. Every step is undone again if a later one fails.
 */
export async function installGateway<R extends ReceiptCommon>(install: Install<R>): Promise<InstallResult> {
  return remoteLeftover(await runInstall(install), install.options.remote, install.host);
}

async function runInstall<R extends ReceiptCommon>({ host, schema, options, apply, plan, refused, preview, fields, steps, rollback, installed }: Install<R>): Promise<InstallResult> {
  if (plan.state !== "ready") return { status: "denied", reason: plan.state, ...refused };
  if (!options.remote && (!plan.vaultReal || !(await fs.stat(plan.vaultReal)).isDirectory())) return { status: "denied", reason: "vault_root_not_a_directory" };
  const problem = remoteProblem(host, options.remote, apply);
  if (problem) return { status: "denied", reason: problem };
  if (!plan.bin) return { status: "blocked", reason: `${host}_not_found` };
  if (!apply) return { status: "preview", reason: "nothing_changed", ...preview };

  const gatewayDir = await prepareGatewayDir(options.gatewayDir);
  // The identity is chosen first and journaled before anything exists, so a crash at any later point leaves a record uninstall can read.
  const reserved = identityFor(host, options.remote);
  const receipt = {
    schema_version: schema, state: "installing", target: host, harness_id: reserved.id, mcp_name: plan.mcpName, ...fields(reserved.token),
    url: plan.url, token_sha256: hashToken(reserved.token), installed_at: Date.now(), ...(options.remote ? { remote: true } : {}),
  } as unknown as R;
  try {
    await publishReceipt(gatewayDir, receipt, false, host);
  } catch {
    // Whatever receipt is there may be another install's (two installs can plan at once): only one with this install's own identity is removed.
    await removeReceiptIfOurs(gatewayDir, host, reserved.id).catch(() => undefined);
    return { status: "unavailable", reason: "install_rolled_back", failed_after: [] };
  }
  const context: InstallRun<R> = { bin: plan.bin, gatewayDir, token: reserved.token, receipt, done: ["write_receipt_journal"], failure: {} };
  try {
    if (!options.remote) await enrollHarness(gatewayDir, { mode: "owner_vault", host, vaultRoot: plan.vaultReal! }, reserved);
    context.done.push(options.remote ? "use_remote_identity" : "enroll_harness");
    const patch = await steps(context);
    await publishReceipt(gatewayDir, { ...receipt, ...(patch || {}), state: "installed" }, true, host);
    context.done.push("write_receipt");
  } catch {
    // Each undo step is attempted on its own; one failing must not leave the token enrolled.
    const incomplete: string[] = [];
    const attempt = async (label: string, undo: () => unknown) => { try { await undo(); } catch { incomplete.push(label); } };
    await rollback(context, attempt);
    // A remote identity was made on the gateway's machine: there is nothing to revoke here, and this machine's registry is not touched.
    if (!options.remote) await attempt("harness", async () => { await revokeHarness(gatewayDir, receipt.harness_id); });
    // The journal is the only record of what is still out there, so it stays until everything is gone.
    if (incomplete.length === 0) await attempt("receipt", () => removeReceiptIfOurs(gatewayDir, host, reserved.id));
    return { status: "unavailable", reason: "install_rolled_back", failed_after: context.done, ...context.failure, ...(incomplete.length ? { incomplete_cleanup: incomplete, journal_kept: true } : {}) };
  }
  return { status: "ok", reason: "installed", harness_id: reserved.id, ...installed(context) };
}

/**
 * How every uninstall starts: with the receipt, which has to exist, be valid, and be for the home that was asked about (`asked`, when
 * one was). Returns the refusal to answer with, or the gateway folder and the receipt to work from.
 */
export async function openUninstall<R extends ReceiptCommon>(
  gatewayDir: string, target: string, parse: (text: string) => R, home: { asked: string | null; installed: (receipt: R) => string | null; mismatch: string },
): Promise<InstallResult | { gatewayDir: string; receipt: R }> {
  const prepared = await prepareGatewayDir(gatewayDir);
  const receipt = await readReceipt(prepared, target, parse);
  if (!receipt) return { status: "denied", reason: "not_installed" };
  if (receipt === "invalid") return { status: "denied", reason: "receipt_invalid" };
  const installed = home.installed(receipt);
  if (home.asked && path.resolve(home.asked) !== installed) return { status: "denied", reason: home.mismatch, installed_for: installed ?? "default" };
  return { gatewayDir: prepared, receipt };
}

/** What a finished uninstall answers: what went, what stayed, and where a token made on another machine still lives. */
export function uninstalled(receipt: ReceiptCommon, removed: string[], kept: string[]): InstallResult {
  return { status: "ok", reason: kept.length ? "uninstalled_with_leftovers" : "uninstalled", removed, kept, ...(receipt.remote ? { note: remoteUninstallNote(receipt.harness_id) } : {}) };
}
