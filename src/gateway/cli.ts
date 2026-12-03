import { promises as fs } from "node:fs";
import path from "node:path";
import { enrollHarness, hasRegistryEntries, readRegistry, revokeHarness } from "./registry.js";
import type { CodexInstallOptions } from "./install-codex.js";
import { identityFromEnroll, type InstallResult, type RemoteInstall } from "./install-common.js";
import type { HermesInstallOptions } from "./install-hermes.js";
import type { OpenclawInstallOptions } from "./install-openclaw.js";
import type { InstallOptions } from "./install.js";
import { shellQuote } from "./router-skill.js";
import { maxIdentityBytes, readLimited } from "./stdin.js";

import { startGateway } from "./server.js";

const schema = "theangryskills.gateway.v1";
const defaultPort = 4791;

function out(status: string, reason: string, extra: object = {}): number {
  process.stdout.write(`${JSON.stringify({ schema_version: schema, status, reason, ...extra })}\n`);
  return status === "ok" || status === "listening" || status === "preview" ? 0 : 1;
}

const valueFlags = ["--gateway-dir", "--port", "--host", "--harness-id", "--mode", "--vault-root", "--target", "--claude-config-dir", "--label", "--launch-agents-dir", "--provider", "--model", "--batch-size", "--max-calls", "--provider-bin", "--action", "--harness", "--skill", "--skills-dir", "--category", "--days", "--limit", "--codex-home", "--codex-bin", "--claude-bin", "--openclaw-state-dir", "--openclaw-bin", "--hermes-home", "--hermes-bin", "--ssh-target", "--key-file", "--base-url", "--predict-model", "--predict-base-url", "--predict-key-file", "--agent", "--trigger"];

/** What every target's installer may read: each takes the options of its own and ignores the rest. */
type TargetOptions = InstallOptions & CodexInstallOptions & OpenclawInstallOptions & HermesInstallOptions;
type Installer = { install: (options: TargetOptions, apply: boolean) => Promise<InstallResult>; uninstall: (options: TargetOptions) => Promise<InstallResult> };

/** The install targets, each with the one flag that names its home (no other target takes it) and where its installer lives. */
const targets: Record<string, { homeFlag: string; load: () => Promise<Installer> }> = {
  claude: { homeFlag: "--claude-config-dir", load: () => import("./install.js").then((m) => ({ install: m.installClaude, uninstall: m.uninstallClaude })) },
  codex: { homeFlag: "--codex-home", load: () => import("./install-codex.js").then((m) => ({ install: m.installCodex, uninstall: m.uninstallCodex })) },
  openclaw: { homeFlag: "--openclaw-state-dir", load: () => import("./install-openclaw.js").then((m) => ({ install: m.installOpenclaw, uninstall: m.uninstallOpenclaw })) },
  hermes: { homeFlag: "--hermes-home", load: () => import("./install-hermes.js").then((m) => ({ install: m.installHermes, uninstall: m.uninstallHermes })) },
};

/**
 * v2 gateway serve|enroll|list|revoke|install|uninstall|autostart|autostart-remove|classify|index|pins|scope|types|usage|hint|assign|skills. `serve` runs the one shared daemon; `enroll` issues a harness its token
 * (printed once, with the MCP entry to paste).
 */
export async function runGatewayCommand(argv: string[]): Promise<number> {
  const [operation, ...args] = argv;
  if (!["serve", "enroll", "list", "revoke", "install", "uninstall", "autostart", "autostart-remove", "classify", "index", "pins", "scope", "types", "usage", "hint", "assign", "skills"].includes(operation ?? "")) return out("invalid_request", "unknown_operation");
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]!;
    if (flags.has(flag)) return out("invalid_request", "duplicate_flag");
    if (flag === "--json" || flag === "--apply" || flag === "--remote") { flags.set(flag, "true"); continue; }
    if (!valueFlags.includes(flag)) return out("invalid_request", operation === "enroll" ? "invalid_arguments" : "unsupported_flag");
    const value = args[++i];
    if (!value || value.startsWith("--")) return out("invalid_request", "missing_value");
    flags.set(flag, value);
  }
  if (!flags.has("--json") || !flags.has("--gateway-dir")) return out("invalid_request", "gateway_dir_and_json_required");
  const gatewayDir = path.resolve(flags.get("--gateway-dir")!);
  if (flags.has("--mode") && flags.get("--mode") !== "owner-vault") return out("invalid_request", "invalid_arguments");
  const allowed: Record<string, string[]> = {
    serve: ["--port"],
    enroll: ["--host", "--mode", "--vault-root"],
    list: [],
    revoke: ["--harness-id"],
    install: ["--target", "--vault-root", "--port", "--claude-config-dir", "--claude-bin", "--codex-home", "--codex-bin", "--openclaw-state-dir", "--openclaw-bin", "--hermes-home", "--hermes-bin", "--remote", "--ssh-target", "--apply"],
    uninstall: ["--target", "--claude-config-dir", "--claude-bin", "--codex-home", "--codex-bin", "--openclaw-state-dir", "--openclaw-bin", "--hermes-home", "--hermes-bin"],
    autostart: ["--port", "--label", "--launch-agents-dir", "--apply"],
    "autostart-remove": ["--label", "--launch-agents-dir"],
    classify: ["--vault-root", "--provider", "--model", "--provider-bin", "--batch-size", "--max-calls", "--apply"],
    index: ["--vault-root", "--provider", "--model", "--provider-bin", "--batch-size", "--max-calls", "--apply"],
    pins: ["--action", "--harness", "--skill", "--skills-dir", "--vault-root", "--days", "--limit", "--apply"],
    assign: ["--action", "--harness", "--agent", "--skill", "--vault-root", "--openclaw-state-dir", "--openclaw-bin", "--apply"],
    scope: ["--action", "--harness-id", "--skill", "--category", "--days", "--limit", "--apply"],
    types: ["--action", "--vault-root", "--skill", "--category", "--apply"],
    usage: ["--action", "--days", "--host", "--limit", "--apply"],
    skills: ["--action", "--vault-root"],
    hint: ["--action", "--key-file", "--model", "--base-url", "--predict-model", "--predict-base-url", "--predict-key-file", "--days", "--trigger", "--host"],
  };
  const given = [...flags.keys()].filter((flag) => flag !== "--json" && flag !== "--gateway-dir");
  const required = operation === "enroll" ? allowed.enroll!.filter((flag) => flag !== "--mode")
    : operation === "revoke" ? allowed.revoke!
    : operation === "install" ? (flags.has("--remote") ? ["--target"] : ["--target", "--vault-root"])
    : operation === "uninstall" ? ["--target"]
    : operation === "classify" || operation === "index" ? ["--vault-root"]
    : operation === "pins" || operation === "assign" ? ["--action", "--harness", "--vault-root"]
    : operation === "scope" ? ["--action", "--harness-id"]
    : operation === "usage" ? ["--action"]
    : operation === "hint" ? ["--action"]
    : operation === "types" || operation === "skills" ? ["--action", "--vault-root"] : [];
  if (given.some((flag) => !allowed[operation!]!.includes(flag)) || required.some((flag) => !flags.has(flag))) {
    return out("invalid_request", "invalid_arguments");
  }
  if ((operation === "install" || operation === "uninstall") && !Object.hasOwn(targets, flags.get("--target") ?? "")) return out("invalid_request", "unsupported_target");
  // each target takes only its own home flag (assign names the harness instead)
  const named = operation === "assign" ? flags.get("--harness") : flags.get("--target");
  for (const [target, { homeFlag }] of Object.entries(targets)) {
    if (named !== target && flags.has(homeFlag)) return out("invalid_request", "invalid_arguments");
  }
  // --remote: the gateway is on another machine, so there is no vault here; its token is read from standard input on --apply (see `identityFromEnroll`)
  if (flags.has("--remote") && flags.has("--vault-root")) return out("invalid_request", "invalid_arguments");
  if (flags.has("--ssh-target") && (!flags.has("--remote") || !/^[A-Za-z0-9._@:-]{1,128}$/.test(flags.get("--ssh-target")!))) return out("invalid_request", "invalid_arguments");
  for (const [flag, target] of [["--claude-bin", "claude"], ["--codex-bin", "codex"]] as const) {
    if (flags.has(flag) && (named !== target || !path.isAbsolute(flags.get(flag)!))) return out("invalid_request", "invalid_arguments");
  }
  if (flags.has("--openclaw-bin") && named !== "openclaw") return out("invalid_request", "invalid_arguments");
  if (flags.has("--openclaw-bin") && !path.isAbsolute(flags.get("--openclaw-bin")!)) return out("invalid_request", "invalid_arguments");
  if (flags.has("--hermes-bin") && flags.get("--target") !== "hermes") return out("invalid_request", "invalid_arguments");
  if (flags.has("--hermes-bin") && !path.isAbsolute(flags.get("--hermes-bin")!)) return out("invalid_request", "invalid_arguments");
  try {
    if (operation === "types") {
      const { typesCommand } = await import("./types-command.js");
      const names = (flags.get("--skill") ?? "").split(",").map((name) => name.trim()).filter(Boolean);
      const { status, reason, ...rest } = await typesCommand({
        gatewayDir, vaultRoot: flags.get("--vault-root")!, action: flags.get("--action")!, names, category: flags.get("--category") ?? null, apply: flags.has("--apply"),
      });
      return out(status, reason, rest);
    }
    if (operation === "usage") {
      const number = (flag: string) => (flags.has(flag) ? Number(flags.get(flag)) : null);
      const { usageCommand } = await import("./usage-command.js");
      const { status, reason, ...rest } = await usageCommand({
        gatewayDir, action: flags.get("--action")!, days: number("--days"), host: flags.get("--host") ?? null, limit: number("--limit"), apply: flags.has("--apply"),
      });
      return out(status, reason, rest);
    }
    if (operation === "hint") {
      const { readHintConfig, removeHintConfig, writeHintConfig } = await import("./hint.js");
      const action = flags.get("--action");
      try {
        const predictFlags = ["--predict-model", "--predict-base-url", "--predict-key-file"].filter((flag) => flags.has(flag));
        const setOnly = flags.has("--key-file") || flags.has("--model") || flags.has("--base-url") || predictFlags.length > 0;
        if (action === "stats" && !setOnly) {
          const { UsageStore, isHintTrigger } = await import("./usage.js");
          const days = flags.has("--days") ? Number(flags.get("--days")) : 30;
          if (!Number.isInteger(days) || days < 1 || days > 365) return out("invalid_request", "invalid_arguments");
          const trigger = flags.get("--trigger");
          if (flags.has("--trigger") && !isHintTrigger(trigger)) return out("invalid_request", "invalid_arguments");
          const host = flags.get("--host");
          if (flags.has("--host") && !(host && /^[a-z]{1,32}$/.test(host))) return out("invalid_request", "invalid_arguments");
          const store = await UsageStore.openReadOnly(gatewayDir);
          try {
            return out("ok", "hint_stats", { days, ...(isHintTrigger(trigger) ? { trigger } : {}), ...(host ? { host } : {}),
              ...(store ? store.hintStats(Date.now() - days * 86_400_000, { trigger: isHintTrigger(trigger) ? trigger : undefined, host }) : { decisions: 0, skipped: 0, actions: {}, outcomes: {}, why: {}, triggers: {} }) });
          } finally { store?.close(); }
        }
        if (flags.has("--days") || flags.has("--trigger") || flags.has("--host")) return out("invalid_request", "invalid_arguments");
        if (action === "show" && !setOnly) {
          const config = await readHintConfig(gatewayDir);
          return out("ok", config ? "hint_configured" : "hint_not_configured", { hint: config });
        }
        if (action === "set" && flags.has("--key-file")) {
          if (predictFlags.length && !(flags.has("--predict-model") && flags.has("--predict-base-url"))) return out("invalid_request", "invalid_arguments");
          const predict = flags.has("--predict-model") ? { model: flags.get("--predict-model")!, baseUrl: flags.get("--predict-base-url")!, keyFile: flags.get("--predict-key-file") } : undefined;
          const config = await writeHintConfig(gatewayDir, { keyFile: flags.get("--key-file")!, model: flags.get("--model"), baseUrl: flags.get("--base-url"), predict });
          return out("ok", "hint_configured", { hint: config });
        }
        if (action === "off" && !setOnly) {
          return out("ok", (await removeHintConfig(gatewayDir)) ? "hint_removed" : "hint_not_configured");
        }
      } catch (error) {
        const reason = (error as Error)?.message;
        return out("invalid_request", typeof reason === "string" && /^hint_[a-z_]+$/.test(reason) ? reason : "hint_failed");
      }
      return out("invalid_request", "invalid_arguments");
    }
    if (operation === "scope") {
      const { scopeCommand } = await import("./scope-command.js");
      const list = (flag: string) => (flags.get(flag) ?? "").split(",").map((item) => item.trim()).filter(Boolean);
      const { status, reason, ...rest } = await scopeCommand({
        gatewayDir, harnessId: flags.get("--harness-id")!, action: flags.get("--action")!, names: list("--skill"), categories: list("--category"), apply: flags.has("--apply"),
        days: flags.has("--days") ? Number(flags.get("--days")) : null, limit: flags.has("--limit") ? Number(flags.get("--limit")) : null,
      });
      return out(status, reason, rest);
    }
    if (operation === "assign") {
      const { assignCommand } = await import("./assign-command.js");
      const names = (flags.get("--skill") ?? "").split(",").map((name) => name.trim()).filter(Boolean);
      const { status, reason, ...rest } = await assignCommand({
        gatewayDir, harness: flags.get("--harness")!, action: flags.get("--action")!, agent: flags.get("--agent") ?? null, names,
        vaultRoot: path.resolve(flags.get("--vault-root")!), openclawState: flags.has("--openclaw-state-dir") ? path.resolve(flags.get("--openclaw-state-dir")!) : null,
        openclawBin: flags.get("--openclaw-bin") ?? null, apply: flags.has("--apply"),
      });
      return out(status, reason, rest);
    }
    if (operation === "skills") {
      // what the MCP skills extension would leave out of a listing, and why; it never changes the vault
      if (flags.get("--action") !== "check") return out("invalid_request", "unknown_action");
      const { OwnerVault } = await import("../vault/skills.js");
      const { unfitSkills, listCap } = await import("../vault/mcp-skills.js");
      const { readStore } = await import("../vault/type-store.js");
      // the same type store the daemon reads, so an operator override picks the same folder for an aliased skill here as there
      const vault = new OwnerVault(path.resolve(flags.get("--vault-root")!), () => readStore(gatewayDir));
      await vault.refresh(true);
      const unfit = await unfitSkills(vault);
      return out("ok", unfit.length ? "some_unfit" : "all_servable", { total_skills: vault.all().length, servable: vault.all().length - unfit.length, list_cap: listCap, unfit });
    }
    if (operation === "pins") {
      const { pinsCommand } = await import("./pins-command.js");
      const names = (flags.get("--skill") ?? "").split(",").map((name) => name.trim()).filter(Boolean);
      const { status, reason, ...rest } = await pinsCommand({
        gatewayDir, harness: flags.get("--harness")!, action: flags.get("--action")!, names, skillsDir: flags.get("--skills-dir") ?? null,
        vaultRoot: flags.get("--vault-root")!, apply: flags.has("--apply"),
        days: flags.has("--days") ? Number(flags.get("--days")) : null, limit: flags.has("--limit") ? Number(flags.get("--limit")) : null,
      });
      return out(status, reason, rest);
    }
    if (operation === "index") {
      const number = (flag: string) => (flags.has(flag) ? Number(flags.get(flag)) : null);
      const { indexVault } = await import("./index-command.js");
      const { status, reason, ...rest } = await indexVault({
        gatewayDir, vaultRoot: flags.get("--vault-root")!, provider: flags.get("--provider") ?? "claude", model: flags.get("--model") ?? null,
        batchSize: number("--batch-size"), maxCalls: number("--max-calls"), providerBin: flags.get("--provider-bin") ?? null,
      }, flags.has("--apply"));
      return out(status, reason, rest);
    }
    if (operation === "classify") {
      const number = (flag: string) => (flags.has(flag) ? Number(flags.get(flag)) : null);
      const { classifyVault } = await import("./classify-command.js");
      const { status, reason, ...rest } = await classifyVault({
        gatewayDir, vaultRoot: flags.get("--vault-root")!, provider: flags.get("--provider") ?? "claude", model: flags.get("--model") ?? null,
        batchSize: number("--batch-size"), maxCalls: number("--max-calls"), providerBin: flags.get("--provider-bin") ?? null,
      }, flags.has("--apply"));
      return out(status, reason, rest);
    }
    if (operation === "autostart" || operation === "autostart-remove") {
      const port = flags.has("--port") ? Number(flags.get("--port")) : defaultPort;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return out("invalid_request", "invalid_port");
      const { defaultLabel, defaultLaunchAgentsDir, enableAutostart, disableAutostart } = await import("./autostart.js");
      const label = flags.get("--label") ?? defaultLabel;
      const launchAgentsDir = path.resolve(flags.get("--launch-agents-dir") ?? defaultLaunchAgentsDir());
      const result = operation === "autostart"
        ? await enableAutostart({ gatewayDir, port, label, launchAgentsDir, cliPath: path.resolve(process.argv[1] ?? "") }, flags.has("--apply"))
        : await disableAutostart({ label, launchAgentsDir });
      const { status, reason, ...rest } = result;
      return out(status, reason, rest);
    }
    if (operation === "install" || operation === "uninstall") {
      const port = flags.has("--port") ? Number(flags.get("--port")) : defaultPort;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return out("invalid_request", "invalid_port");
      const target = flags.get("--target")!;
      const sshTarget = flags.get("--ssh-target") ?? null;
      let remote: RemoteInstall | null = null;
      if (flags.has("--remote")) {
        // The token is made on the gateway's machine and arrives on standard input (the JSON of `v2 gateway enroll --json`), never as an argument or in a file.
        let identity = null;
        if (operation === "install") {
          // --gateway-dir is this machine's own folder for receipts. A folder that holds a gateway's registry is a gateway, and a remote
          // receipt put there would sit beside real enrollments that an uninstall might then be asked to tell apart.
          if (await hasRegistryEntries(gatewayDir)) return out("invalid_request", "gateway_dir_is_a_gateway");
        }
        if (flags.has("--apply") && operation === "install" && !process.stdin.isTTY) {
          const read = await readLimited(process.stdin, maxIdentityBytes);
          if (read.kind !== "ok") return out("invalid_request", read.kind === "too_large" ? "remote_identity_too_large" : "remote_identity_unreadable");
          if (read.text.trim() !== "") {
            identity = identityFromEnroll(read.text, target);
            if (!identity) return out("invalid_request", "remote_identity_unreadable");
          }
        }
        remote = { identity, sshTarget };
      }
      const flag = (name: string) => flags.get(name) ?? null;
      const options: TargetOptions = {
        gatewayDir, vaultRoot: flags.get("--vault-root") ?? "", port, remote,
        claudeConfigDir: flag("--claude-config-dir"), claudeBin: flag("--claude-bin"), codexHome: flag("--codex-home"), codexBin: flag("--codex-bin"), openclawState: flag("--openclaw-state-dir"), openclawBin: flag("--openclaw-bin"),
        hermesHome: flag("--hermes-home"), hermesBin: flag("--hermes-bin"),
        // On another machine the gateway is not started here: what has to be running is the SSH tunnel to it.
        serveCommand: remote
          ? ["ssh", "-N", "-L", `${port}:127.0.0.1:${port}`, sshTarget ?? "<the machine that runs the gateway>"].join(" ")
          : [process.execPath, path.resolve(process.argv[1] ?? ""), "v2", "gateway", "serve", "--gateway-dir", gatewayDir, "--port", String(port), "--json"].map(shellQuote).join(" "),
      };
      const { install, uninstall } = await targets[target]!.load();
      const result = operation === "install" ? await install(options, flags.has("--apply")) : await uninstall(options);
      const { status, reason, ...rest } = result;
      return out(status, reason, rest);
    }
    if (operation === "serve") {
      if (!process.versions.node.startsWith("26.")) return out("blocked", "node_26_required");
      const port = flags.has("--port") ? Number(flags.get("--port")) : defaultPort;
      if (!Number.isInteger(port) || port < 0 || port > 65535) return out("invalid_request", "invalid_port");
      const gateway = await startGateway({ gatewayDir, port });
      out("listening", "gateway_started", { url: `http://127.0.0.1:${gateway.port}/mcp`, port: gateway.port });
      await new Promise<void>((resolve) => {
        const stop = () => { gateway.close().then(resolve); };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return 0;
    }
    if (operation === "enroll") {
      const vaultRoot = await fs.realpath(path.resolve(flags.get("--vault-root")!));
      if (!(await fs.stat(vaultRoot)).isDirectory()) return out("invalid_request", "vault_root_not_a_directory");
      const { entry, token } = await enrollHarness(gatewayDir, { mode: "owner_vault", host: flags.get("--host")!, vaultRoot });
      return out("ok", "harness_enrolled", {
        harness_id: entry.id, host: entry.host, token, mode: "owner_vault", governed: false, certified: false,
        note: "Owner vault: read-only, ungoverned, uncertified. The token is shown once; put it in the harness's MCP entry as `Authorization: Bearer <token>`.",
      });
    }
    if (operation === "list") {
      const harnesses = (await readRegistry(gatewayDir)).map((entry) => ({ id: entry.id, host: entry.host, mode: entry.mode, created_at: entry.created_at }));
      return out("ok", "harnesses_listed", { harnesses });
    }
    return await revokeHarness(gatewayDir, flags.get("--harness-id")!)
      ? out("ok", "harness_revoked") : out("denied", "unknown_harness");
  } catch {
    return out("unavailable", "gateway_operation_failed");
  }
}
