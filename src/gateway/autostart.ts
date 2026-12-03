import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import { hostHome } from "../home.js";
import path from "node:path";
import { claim, createIfAbsent, discard, readOwned, removeIfSame, restore, wasClaimed, type Claim, type Identity } from "./owned-file.js";
import { prepareGatewayDir } from "./registry.js";

export const defaultLabel = "com.theangryskills.gateway";
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const marker = "<!-- managed by theangryskills gateway autostart: edit it and `autostart` will refuse to overwrite it -->";
const isOurs = (text: string) => text.includes(marker);

export type AutostartOptions = {
  gatewayDir: string;
  port: number;
  label: string;
  launchAgentsDir: string;
  /** The cli entry the agent runs; resolved by the caller from how this process was started. */
  cliPath: string;
};
export type AutostartResult = { status: "preview" | "ok" | "blocked" | "denied" | "unavailable"; reason: string; [key: string]: unknown };

export function defaultLaunchAgentsDir(): string {
  return path.join(hostHome(), "Library", "LaunchAgents");
}

export function validLabel(label: string): boolean {
  return labelPattern.test(label);
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * The versioned Homebrew path (/opt/homebrew/Cellar/node/26.1.2/bin/node) disappears on the next `brew upgrade`, which would
 * silently stop the gateway. A `node` found on PATH that resolves to the same binary survives the upgrade, so it is preferred.
 */
async function stableNode(): Promise<string> {
  const real = await fs.realpath(process.execPath).catch(() => process.execPath);
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "node");
    if (await fs.realpath(candidate).then((resolved) => resolved === real, () => false)) return candidate;
  }
  return process.execPath;
}

export function plistText(options: { label: string; node: string; cliPath: string; gatewayDir: string; port: number }): string {
  const args = [options.node, options.cliPath, "v2", "gateway", "serve", "--gateway-dir", options.gatewayDir, "--port", String(options.port), "--json"];
  const log = path.join(options.gatewayDir, "gateway.log");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    marker,
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${xml(options.label)}</string>`,
    "  <key>ProgramArguments</key>",
    `  <array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>`,
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "  <key>ThrottleInterval</key><integer>10</integer>",
    `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

type Launchctl = { code: number; stdout: string };

function launchctl(args: string[]): Promise<Launchctl> {
  return new Promise((resolve) => {
    execFile("launchctl", args, { encoding: "utf8", timeout: 15000 }, (error, stdout) => {
      // A non-zero exit reports its status as `code`; a launchctl that could not start, or was killed, has none.
      const status: unknown = (error as { code?: unknown } | null)?.code;
      resolve({ code: error ? (typeof status === "number" ? status : -1) : 0, stdout });
    });
  });
}

const domain = () => `gui/${process.getuid?.() ?? 0}`;
const notFound = 113; // launchctl print: "Could not find service"

/** What launchd says about a label. `unknown` (launchctl missing, killed, or any other failure) is never read as "absent". */
type Job = { state: "absent" } | { state: "unknown" } | { state: "present"; path: string | null; running: boolean };

async function job(label: string): Promise<Job> {
  const { code, stdout } = await launchctl(["print", `${domain()}/${label}`]);
  if (code === notFound) return { state: "absent" };
  if (code !== 0) return { state: "unknown" };
  return { state: "present", path: /^\s*path = (.+)$/m.exec(stdout)?.[1]?.trim() ?? null, running: /^\s*state = running$/m.test(stdout) };
}

/** launchd reports the resolved path (/private/var/...), so both sides are resolved before they are compared. */
async function sameFile(reported: string | null, file: string): Promise<boolean> {
  if (!reported) return false;
  const resolve = (target: string) => fs.realpath(target).catch(() => target);
  return await resolve(reported) === await resolve(file);
}

/** `bootout` can return while launchd is still tearing the job down; a bootstrap or a "stopped" report must wait that out. */
async function unload(label: string): Promise<boolean> {
  await launchctl(["bootout", `${domain()}/${label}`]);
  for (let i = 0; i < 100; i += 1) {
    if ((await job(label)).state === "absent") return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Ready means launchd reports our job running AND the port answers, so an unrelated listener on the port is not mistaken for it. */
async function ready(label: string, port: number): Promise<boolean> {
  for (let i = 0; i < 40; i += 1) {
    const current = await job(label);
    if (current.state === "present" && current.running && await answers(port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

async function inspect(file: string): Promise<{ text: string } | null | "untrusted" | "foreign"> {
  try {
    const existing = await readOwned(file);
    return existing && !isOurs(existing.text) ? "foreign" : existing;
  } catch {
    return "untrusted";
  }
}

export async function enableAutostart(options: AutostartOptions, apply: boolean): Promise<AutostartResult> {
  if (process.platform !== "darwin") return { status: "blocked", reason: "autostart_needs_macos_launchd" };
  if (!validLabel(options.label)) return { status: "blocked", reason: "invalid_label" };
  const file = path.join(options.launchAgentsDir, `${options.label}.plist`);
  const common = { plist: file, label: options.label, port: options.port, log: path.join(options.gatewayDir, "gateway.log") };
  const existing = await inspect(file);
  if (existing === "untrusted") return { status: "blocked", reason: "agent_file_untrusted", plist: file };
  if (existing === "foreign") return { status: "blocked", reason: "agent_file_not_ours", plist: file };
  const current = await job(options.label);
  if (current.state === "unknown") return { status: "unavailable", reason: "launchd_unreadable", ...common };
  // A job already loaded under this label must be the one our own agent file describes; anything else is not ours to stop.
  if (current.state === "present" && (!existing || !(await sameFile(current.path, file)))) return { status: "blocked", reason: "label_in_use", ...common };
  const text = plistText({ label: options.label, node: await stableNode(), cliPath: options.cliPath, gatewayDir: options.gatewayDir, port: options.port });
  const loaded = current.state === "present";
  const changes = [
    { kind: "write_plist", description: existing ? (existing.text === text ? "agent file already up to date" : "update our agent file") : "create the login agent", detail: file },
    { kind: "launchctl", description: "load the agent now and at every login", detail: `launchctl bootstrap ${domain()} ${file}` },
  ];
  // While our own agent is running it holds its port, so the port can only be judged once that agent is stopped.
  if (!apply) return { status: "preview", reason: "nothing_changed", changes, port_in_use: loaded ? null : await answers(options.port), ...common };

  let held: Claim | null = null;
  let created: Identity | null = null;
  let leftAt: string | null = null;
  const extra = () => (leftAt ? { left_at: leftAt } : {});
  // Undoes whatever this run did, on any failure path: removes only the file it made, puts the original back only into an
  // empty spot (never deleting it otherwise), and restarts the old agent only if the file there is still the old one.
  const rollback = async () => {
    if (created) await removeIfSame(file, created);
    if (held && !(await restore(held.held, file))) leftAt = held.held;
    if (loaded && leftAt === null) {
      const now = await inspect(file);
      if (now && typeof now === "object" && now.text === existing?.text) await launchctl(["bootstrap", domain(), file]);
    }
  };
  const failed = async (status: AutostartResult["status"], reason: string): Promise<AutostartResult> => {
    await rollback();
    return { status, reason, ...common, ...extra() };
  };
  try {
    await prepareGatewayDir(options.gatewayDir);
    await fs.mkdir(options.launchAgentsDir, { recursive: true });
    if (loaded && !(await unload(options.label))) return await failed("unavailable", "launchctl_bootout_failed");
    if (await answers(options.port)) return await failed("blocked", "port_in_use");
    if (existing) {
      const claimed = await claim(file, isOurs);
      if (!wasClaimed(claimed)) { leftAt = claimed.leftAt; return await failed("blocked", "agent_file_changed"); }
      held = claimed;
    }
    created = await createIfAbsent(file, text);
    if (!created) return await failed("blocked", "agent_file_changed");
    if ((await launchctl(["bootstrap", domain(), file])).code !== 0) return await failed("unavailable", "launchctl_bootstrap_failed");
    if (held) leftAt = await discard(held.held);
    const listening = await ready(options.label, options.port);
    return {
      status: listening ? "ok" : "unavailable",
      reason: listening ? "autostart_enabled" : "autostart_not_ready_check_gateway_log",
      listening, ...common, ...extra(),
    };
  } catch {
    return await failed("unavailable", "autostart_failed");
  }
}

export async function disableAutostart(options: Pick<AutostartOptions, "label" | "launchAgentsDir">): Promise<AutostartResult> {
  if (process.platform !== "darwin") return { status: "blocked", reason: "autostart_needs_macos_launchd" };
  if (!validLabel(options.label)) return { status: "blocked", reason: "invalid_label" };
  const file = path.join(options.launchAgentsDir, `${options.label}.plist`);
  const existing = await inspect(file);
  if (existing === "untrusted") return { status: "blocked", reason: "agent_file_untrusted", plist: file };
  if (existing === "foreign") return { status: "blocked", reason: "agent_file_not_ours", plist: file };
  if (!existing) return { status: "ok", reason: "autostart_not_enabled", plist: file, label: options.label };
  const current = await job(options.label);
  if (current.state === "unknown") return { status: "unavailable", reason: "launchd_unreadable", plist: file, label: options.label };
  if (current.state === "present" && !(await sameFile(current.path, file))) return { status: "blocked", reason: "label_in_use", plist: file, label: options.label };
  const claimed = await claim(file, isOurs);
  const here = { plist: file, label: options.label };
  if (!wasClaimed(claimed)) return { status: "blocked", reason: "agent_file_changed", ...here, ...(claimed.leftAt ? { left_at: claimed.leftAt } : {}) };
  // Stop it while the file is held aside: if it will not stop, the file goes back and nothing was removed.
  if (current.state === "present" && !(await unload(options.label))) {
    const back = await restore(claimed.held, file);
    return { status: "unavailable", reason: "launchctl_bootout_failed", ...here, ...(back ? {} : { left_at: claimed.held }) };
  }
  // Stopped and gone from its name either way; if the held copy could not be deleted, say where it is.
  const stuck = await discard(claimed.held);
  return { status: "ok", reason: "autostart_disabled", ...here, ...(stuck ? { left_at: stuck } : {}) };
}
