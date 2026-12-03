import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import nodePath from "node:path";
import { parse as parseYaml } from "yaml";
import { maxSkillNameChars } from "./skill-name.js";
import { maxResources, type OwnerVault, type VaultSkill } from "./skills.js";

/**
 * The MCP skills extension (`io.modelcontextprotocol/skills`, SEP-2640) on protocol revision 2026-07-28: a client such as Claude Code
 * lists the vault's skills natively and reads their files with `resources/read`, so no plugin or router skill is needed.
 *
 * What is served is exactly what is listed in a skill's manifest, read in the same request that builds the manifest, so a digest
 * always covers the bytes the client gets. A skill the extension or Claude Code would reject is left out, never served broken
 * (see `fitness`), and `v2 gateway skills --action check` says why.
 */
export const modernProtocol = "2026-07-28";
export const skillsExtension = "io.modelcontextprotocol/skills";
export const versionKey = "io.modelcontextprotocol/protocolVersion";

/** Claude Code shows at most this many skills per server; the rest stay reachable by URI through `skills/get`. */
export const listCap = 100;
/** The spec's ceiling on all of a skill's files together, which every host must accept. */
export const maxSkillBytes = 16 * 1024 * 1024;
/** Claude Code's limits: 100 KB per text file, 400 KB of text per skill. */
export const maxTextFileBytes = 100 * 1024;
export const maxSkillTextBytes = 400 * 1024;
/** Files Claude Code neither scans nor counts (images, fonts, media, documents, lock files). Any other binary makes it drop the skill. */
const unscanned = /\.(png|jpe?g|gif|bmp|ico|svg|pdf|woff2?|ttf|eot|mp3|mp4|wav|avi|mov)$/i;
const lockFiles = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock", "Cargo.lock", "poetry.lock", "Gemfile.lock", "composer.lock", "uv.lock"]);
/** Claude Code drops a skill that keeps text in a build-output folder. */
const buildFolders = new Set(["dist", "node_modules", "build"]);
/** A folder name that is safe as a URI segment without escaping, so the URI's last segment is the skill's name, byte for byte. */
const uriSafe = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${maxSkillNameChars - 1}}$`);

/** Answers are per harness (its scope, and discover's counts), so a shared cache must never serve one harness's answer to another. */
const freshness = { ttlMs: 60_000, cacheScope: "private" } as const;

export type ManifestEntry = { uri: string; digest: string; size: number };
export type ServedSkill = {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: ManifestEntry[];
};
export type Unfit =
  | "frontmatter_invalid" | "no_name" | "no_description" | "name_mismatch" | "name_not_uri_safe" | "outside_vault" | "too_many_files" | "unreadable"
  | "binary_file" | "build_output" | "file_too_large" | "skill_too_large";
type File = { path: string; uri: string; bytes: Buffer };
type Built = { served: ServedSkill; files: File[] } | { unfit: Unfit; file?: string };

const skillUri = (folder: string) => `skill://${folder}/SKILL.md`;
const fileUri = (folder: string, relative: string) => `skill://${folder}/${relative.split("/").map(encodeURIComponent).join("/")}`;
const digest = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const isText = (bytes: Buffer) => {
  if (bytes.includes(0)) return false;
  try {
    utf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
};

/**
 * The author's frontmatter exactly as a YAML parser reads it. The host parses SKILL.md itself and compares every field with the
 * listing, so anything less than the whole parsed object fails its check. Null when there is none or it is not a mapping.
 */
export function frontmatterOf(body: Buffer): Record<string, unknown> | null {
  const text = body.toString("utf8").replace(/^﻿/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  try {
    const parsed: unknown = parseYaml(match[1]!);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * A skill as the extension serves it, or why it cannot be. The checks are the spec's (frontmatter with name and description, the
 * URI's last segment equal to the name) and Claude Code's (sizes, binaries, build folders), so a listed skill is one it will load.
 */
export async function build(vault: OwnerVault, skill: VaultSkill): Promise<Built> {
  const frontmatter = frontmatterOf(skill.body);
  if (!frontmatter) return { unfit: "frontmatter_invalid" };
  if (typeof frontmatter.name !== "string" || !frontmatter.name) return { unfit: "no_name" };
  if (typeof frontmatter.description !== "string" || !frontmatter.description.trim()) return { unfit: "no_description" };
  if (frontmatter.name !== skill.folder) return { unfit: "name_mismatch" };
  if (!uriSafe.test(skill.folder)) return { unfit: "name_not_uri_safe" };
  // A vault folder that links out of the vault is still found by the tools, but this surface hands out whole folders, so it stays inside.
  const root = await fs.realpath(vault.root).catch(() => null);
  if (!root || !skill.dir.startsWith(root + nodePath.sep)) return { unfit: "outside_vault" };
  // the scan stops listing a folder's files at this many, so a manifest built from a full list may be missing some
  if (skill.resources.length >= maxResources) return { unfit: "too_many_files" };
  const read = await vault.files(skill, maxSkillBytes);
  if (!read) return { unfit: "unreadable" };
  let text = 0;
  let total = 0;
  const files: File[] = [];
  for (const { path, bytes } of read) {
    const segments = path.split("/");
    const base = segments.at(-1)!;
    const counted = !unscanned.test(base) && !lockFiles.has(base);
    total += bytes.length;
    if (counted) {
      if (!isText(bytes)) return { unfit: "binary_file", file: path };
      if (segments.slice(0, -1).some((segment) => buildFolders.has(segment))) return { unfit: "build_output", file: path };
      if (bytes.length > maxTextFileBytes) return { unfit: "file_too_large", file: path };
      text += bytes.length;
    }
    files.push({ path, uri: path === "SKILL.md" ? skillUri(skill.folder) : fileUri(skill.folder, path), bytes });
  }
  if (text > maxSkillTextBytes || total > maxSkillBytes) return { unfit: "skill_too_large" };
  return {
    files,
    served: {
      uri: skillUri(skill.folder),
      frontmatter,
      resources: files.map((file) => ({ uri: file.uri, digest: digest(file.bytes), size: file.bytes.length })),
    },
  };
}

/** The folder a `skill://` URI names, and the file path inside it, or null for anything that is not one. */
export function parseSkillUri(uri: unknown): { folder: string; path: string } | null {
  if (typeof uri !== "string" || uri.length > 2048) return null;
  const match = /^skill:\/\/([^/?#]+)\/([^?#]+)$/.exec(uri);
  if (!match) return null;
  let segments: string[];
  try {
    segments = match[2]!.split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return { folder: match[1]!, path: segments.join("/") };
}

const mimeTypes: Record<string, string> = {
  md: "text/markdown", txt: "text/plain", json: "application/json", yaml: "application/yaml", yml: "application/yaml",
  js: "text/javascript", mjs: "text/javascript", ts: "text/plain", py: "text/x-python", sh: "text/x-shellscript", html: "text/html", css: "text/css",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", pdf: "application/pdf",
};
const mimeOf = (path: string, text: boolean) => mimeTypes[path.split(".").at(-1)?.toLowerCase() ?? ""] ?? (text ? "text/plain" : "application/octet-stream");

export type SkillsRequest = {
  vault: OwnerVault;
  allow: (skill: VaultSkill) => boolean;
  /** Folders in the order the harness wants them listed: its pins first, then what it used most recently. */
  hot: readonly string[];
  /** Called when a served file is read; SKILL.md counts as a load. */
  onRead?: (skill: VaultSkill, op: "load" | "read_resource") => void;
};
type Reply = { result: Record<string, unknown> } | { error: { code: number; message: string } };
const unknown = (message: string): Reply => ({ error: { code: -32602, message } });

/** `skills/list`: the caller's hot set, at most `listCap`, ordered by pin then recent use, then by folder. */
export async function listSkills(request: SkillsRequest): Promise<Reply> {
  const rank = new Map(request.hot.map((folder, index) => [folder, index]));
  const visible = request.vault.all().filter(request.allow)
    .sort((a, b) => (rank.get(a.folder) ?? Infinity) - (rank.get(b.folder) ?? Infinity) || a.folder.localeCompare(b.folder));
  const skills: ServedSkill[] = [];
  for (const skill of visible) {
    if (skills.length >= listCap) break;
    const built = await build(request.vault, skill);
    if ("served" in built) skills.push(built.served);
  }
  return { result: { resultType: "complete", skills, ...freshness } };
}

/** The served skill a URI's folder names, if this caller may see it and it fits the extension. Anything else reads as unknown. */
async function find(request: SkillsRequest, folder: string) {
  const skill = request.vault.all().find((row) => row.folder === folder && request.allow(row));
  if (!skill) return null;
  const built = await build(request.vault, skill);
  return "served" in built ? { skill, ...built } : null;
}

/** `skills/get {uri}`: any skill the caller may see, listed or not. */
export async function getSkill(request: SkillsRequest, uri: unknown): Promise<Reply> {
  const named = parseSkillUri(uri);
  if (!named || named.path !== "SKILL.md") return unknown("Unknown skill");
  const found = await find(request, named.folder);
  return found ? { result: { resultType: "complete", skill: found.served, ...freshness } } : unknown("Unknown skill");
}

/** `resources/read {uri}`: a file of a served skill, the same bytes its manifest digest covers. */
export async function readSkillResource(request: SkillsRequest, uri: unknown): Promise<Reply> {
  const named = parseSkillUri(uri);
  if (!named) return unknown("Unknown resource");
  const found = await find(request, named.folder);
  const file = found?.files.find((row) => row.path === named.path);
  if (!found || !file) return unknown("Unknown resource");
  try {
    request.onRead?.(found.skill, file.path === "SKILL.md" ? "load" : "read_resource");
  } catch {
    /* counting a read never changes the answer */
  }
  const text = isText(file.bytes);
  const content = text ? { text: file.bytes.toString("utf8") } : { blob: file.bytes.toString("base64") };
  return { result: { resultType: "complete", contents: [{ uri: file.uri, mimeType: mimeOf(file.path, text), ...content }], ...freshness } };
}

/** Every skill in the vault the extension would not serve, and why: what `v2 gateway skills --action check` reports. */
export async function unfitSkills(vault: OwnerVault): Promise<Array<{ folder: string; reason: Unfit; file?: string }>> {
  const out: Array<{ folder: string; reason: Unfit; file?: string }> = [];
  for (const skill of [...vault.all()].sort((a, b) => a.folder.localeCompare(b.folder))) {
    const built = await build(vault, skill);
    if ("unfit" in built) out.push({ folder: skill.folder, reason: built.unfit, ...(built.file ? { file: built.file } : {}) });
  }
  return out;
}

/** Its instructions count the caller's skills, so discover is per harness too. */
export const serverDiscover = { capabilities: { tools: {}, resources: {}, extensions: { [skillsExtension]: {} } }, ...freshness } as const;
