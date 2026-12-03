import { spawn } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHostBinary } from "../gateway/host-binary.js";
import type { Runner } from "./classify.js";

/**
 * The models the classifier can ask. One entry per provider: what to call it, the default model, and how to build a runner.
 * A provider that is declared but not wired up says so instead of pretending, so adding Cursor or Grok later is one entry here.
 */
export type Provider = { id: string; description: string; implemented: boolean; defaultModel: string; create(model: string, bin?: string): Promise<Runner> };

const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const callTimeoutMs = 180_000;
const maxOutputBytes = 1024 * 1024;
const budgetPerCallUsd = "0.50";

/** An operator-chosen executable (a non-standard install): an absolute path to an executable regular file, symlinks resolved. */
async function explicitBinary(candidate: string): Promise<string | null> {
  if (!path.isAbsolute(candidate)) return null;
  try {
    if (!(await fs.stat(candidate)).isFile()) return null;
    await fs.access(candidate, constants.X_OK);
    return await fs.realpath(candidate);
  } catch {
    return null;
  }
}

/**
 * `claude -p` on the operator's own login, one call per batch: no tools, no skills, no MCP servers, no settings (so none of
 * the operator's hooks run), no session kept. `--bare` is deliberately not used: it would drop the subscription login.
 */
async function claudeRunner(model: string, chosen?: string): Promise<Runner> {
  if (!modelPattern.test(model)) throw new Error("model_invalid");
  const bin = chosen ? await explicitBinary(chosen) : await resolveHostBinary("claude");
  if (!bin) throw new Error("provider_not_installed");
  const args = ["-p", "--model", model, "--tools", "", "--disable-slash-commands", "--no-session-persistence", "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "", "--output-format", "json", "--max-budget-usd", budgetPerCallUsd];
  return {
    provider: "claude", model,
    run: (prompt) => new Promise<string>((resolve, reject) => {
      const child = spawn(bin, args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      let size = 0;
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("model_timeout")); }, callTimeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxOutputBytes) { child.kill("SIGKILL"); return; }
        out += chunk.toString("utf8");
      });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 || size > maxOutputBytes) { reject(new Error("model_failed")); return; }
        try {
          const row = JSON.parse(out) as { result?: unknown; is_error?: unknown };
          if (row.is_error === true || typeof row.result !== "string") reject(new Error("model_failed"));
          else resolve(row.result);
        } catch {
          reject(new Error("model_failed"));
        }
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(prompt);
    }),
  };
}

const notImplemented = (id: string, description: string): Provider => ({
  id, description, implemented: false, defaultModel: "",
  create: async () => { throw new Error("provider_not_implemented"); },
});

export const providers: Record<string, Provider> = {
  claude: { id: "claude", description: "Claude Code headless (your subscription)", implemented: true, defaultModel: "haiku", create: claudeRunner },
  cursor: notImplemented("cursor", "Cursor models through cursor-agent (not wired up yet)"),
  grok: notImplemented("grok", "Grok models through the grok CLI (not wired up yet)"),
};
