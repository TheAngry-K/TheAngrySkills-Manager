import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { classify, type Classification } from "./categories.js";
import { maxSkillNameChars } from "./skill-name.js";
import { digestOf, overrideKey, type TypeEntry, type TypeStore } from "./type-store.js";

/**
 * Owner-vault mode: the operator's own skill folder served read-only through the five router operations.
 * It is deliberately NOT the governed V2 path: no policy, no approvals, no certification. Every response says so.
 */
export const vaultSchema = "theangryskills.owner-vault.v1";
export const vaultLabel = { mode: "owner_vault", governed: false, certified: false } as const;

const maxSkills = 2000;
const maxEntriesExamined = 20000;
const maxSkillBytes = 1024 * 1024;
const maxResourceBytes = 1024 * 1024;
export const maxResources = 200;
const maxDepth = 4;
const rescanAfterMs = 1000;

export type VaultSkill = {
  handle: string;
  /** The vault folder this skill lives in (what pins and overrides are named by). */
  folder: string;
  /** Hash of the skill text: what a stored model or operator classification is keyed by. */
  hash: string;
  name: string;
  description: string;
  type: string | null;
  /** False when the skill says `disable-model-invocation: true`: only a person starts it by name, a model is never pointed at it. */
  modelInvocable: boolean;
  category: Classification;
  dir: string;
  body: Buffer;
  resources: Array<{ handle: string; path: string; size: number }>;
  tokens: Map<string, number>;
};

type Resource = VaultSkill["resources"][number];

/** Which skills a caller may see. The default is all of them; a harness's scope narrows it (see gateway/scope.ts). */
export type Allow = (skill: VaultSkill) => boolean;
export const everything: Allow = () => true;

/** A search candidate's description is cut here: enough for the "Use when" clause that decides a match, not the whole page. */
export const searchDescriptionChars = 280;
export const hintExcerptChars = 700;
const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
export function bodyExcerpt(body: Buffer, chars: number): string {
  return body.toString("utf8").replace(frontmatter, "").replace(/\s+/g, " ").trim().slice(0, chars);
}
export type HintSkill = { name: string; folder: string; description: string; full: string; excerpt: string };
/** `load` lists this many of a skill's files; `describe` has them all. */
export const loadResourceCap = 30;
/** Handles of skills that changed or went, remembered so a stale handle can be told from a wrong one. */
const retiredCap = 2000;

// Words that open nearly every skill description ("Use when the user ...") or glue sentences together say nothing about
// which skill is wanted, so neither the index nor a query counts them.
const stopwords = new Set(["a", "an", "the", "to", "of", "and", "or", "for", "in", "on", "with", "is", "are", "be", "it", "this", "that",
  "i", "you", "my", "your", "from", "by", "as", "at", "use", "used", "using", "when", "user", "users", "skill", "skills", "want", "wants",
  "do", "does", "can", "will", "should", "how", "what", "me", "we", "not", "any", "all", "also", "into", "if", "so"]);

export function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !stopwords.has(word));
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) return v.slice(1, -1);
  return v;
}

/** Just enough frontmatter for `name`, `description` and `metadata.type`; anything cleverer is ignored, never executed. */
export function parseFrontmatter(text: string): { name?: string; description?: string; type?: string; disableModelInvocation?: true } {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end < 0) return {};
  const out: { name?: string; description?: string; type?: string; disableModelInvocation?: true } = {};
  let block: string | null = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i]!;
    const top = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (top) {
      block = top[1]!;
      let value = top[2]!;
      if (block === "name" || block === "description") {
        if (/^[>|][+-]?$/.test(value.trim()) || value.trim() === "") {
          const parts: string[] = [];
          while (i + 1 < end && /^\s+\S/.test(lines[i + 1]!)) parts.push(lines[++i]!.trim());
          value = parts.join(" ");
        }
        out[block] = unquote(value);
      }
      if (block === "disable-model-invocation" && unquote(value).trim() === "true") out.disableModelInvocation = true;
      continue;
    }
    const nested = /^\s+type:\s*(.+)$/.exec(line);
    if (block === "metadata" && nested) out.type = unquote(nested[1]!);
  }
  return out;
}

/**
 * Opens `target`, then proves the open file is a regular file that really lives inside `root`: the path resolved AFTER
 * the open must be inside root and must be the very file that was opened (same device and inode). O_NOFOLLOW only covers
 * the last path component, so a parent directory swapped for a symlink, even one swapped back again, is caught here.
 */
async function readInside(root: string, target: string, limit: number): Promise<Buffer | null> {
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) return null;
    const real = await fs.realpath(target).catch(() => null);
    if (!real || !real.startsWith(root + path.sep)) return null;
    const there = await fs.lstat(real).catch(() => null);
    if (!there || there.dev !== stat.dev || there.ino !== stat.ino) return null;
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function listResources(root: string, handlePrefix: string): Promise<Resource[]> {
  const found: Resource[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || found.length >= maxResources) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= maxResources) return;
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!entry.isFile()) continue; // symlinks and specials are never served
      const relative = path.relative(root, full);
      if (relative === "SKILL.md") continue;
      const stat = await fs.lstat(full).catch(() => null);
      if (!stat || !stat.isFile()) continue;
      found.push({ handle: `r:${digestOf(`${handlePrefix}\0${relative}`).slice(0, 24)}`, path: relative.split(path.sep).join("/"), size: stat.size });
    }
  };
  await walk(root, 0);
  return found;
}

export class OwnerVault {
  private skills = new Map<string, VaultSkill>();
  private resources = new Map<string, { skill: VaultSkill; resource: Resource }>();
  private scannedAt = 0;
  private complete = false;
  private scanning: Promise<void> | null = null;
  private document: Map<string, number> = new Map();
  private retired = new Map<string, string>(); // a handle that no longer names anything -> the folder it named

  /**
   * `readTypes` supplies the classifications kept outside the skill files (a model's answer, the operator's override); `readTerms`
   * the search terms built for each skill's content (see terms.ts), so a request in other words than the description's still finds it.
   */
  constructor(
    readonly root: string,
    private readonly readTypes: () => Promise<TypeStore> = async () => new Map(),
    private readonly readTerms: () => Promise<ReadonlyMap<string, { terms: readonly string[] }>> = async () => new Map(),
  ) {}

  /** Rescans at most once a second, so a skill installed a moment ago is found without a restart. */
  async refresh(force = false): Promise<void> {
    if (!force && Date.now() - this.scannedAt < rescanAfterMs) return;
    this.scanning ??= this.scan().finally(() => { this.scanning = null; });
    await this.scanning;
  }

  private async scan(): Promise<void> {
    const skills = new Map<string, VaultSkill>();
    const resources = new Map<string, { skill: VaultSkill; resource: Resource }>();
    // A store that cannot be read must not take the vault down: skills then keep their declared or rule category.
    const stored = await this.readTypes().catch(() => new Map() as TypeStore);
    // Terms that cannot be read only make search narrower again, never the vault unavailable.
    const termsByHash = await this.readTerms().catch(() => new Map<string, { terms: readonly string[] }>());
    // `complete` is true only if every entry was positively accounted for: a skill, or plainly not one. Anything unreadable,
    // any limit reached, and the scan proves nothing about what is absent (the classifier prunes only on a complete scan).
    let complete = true;
    let listing: string[] = [];
    try {
      listing = await fs.readdir(this.root);
    } catch {
      complete = false;
    }
    const names = listing.filter((name) => !name.startsWith(".")).sort();
    if (names.length > maxEntriesExamined) complete = false;
    for (const entry of names.slice(0, maxEntriesExamined)) {
      if (skills.size >= maxSkills) { complete = false; break; }
      const lexical = path.join(this.root, entry);
      const dir = await fs.realpath(lexical).catch(() => null);
      const info = dir ? await fs.stat(dir).catch(() => null) : null;
      if (!dir || !info) { complete = false; continue; }
      if (!info.isDirectory()) continue;
      const skillFile = path.join(dir, "SKILL.md");
      const exists = await fs.lstat(skillFile).then(() => true, (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? false : null));
      if (exists === false) continue; // a folder with no SKILL.md is plainly not a skill
      const body = await readInside(dir, skillFile, maxSkillBytes);
      if (!body) { complete = false; continue; }
      const meta = parseFrontmatter(body.toString("utf8"));
      const name = (meta.name || entry).slice(0, maxSkillNameChars);
      const handle = `v:${digestOf(`${dir}\0${digestOf(body.toString("latin1"))}`).slice(0, 24)}`;
      const description = (meta.description ?? "").slice(0, 1024);
      const hash = digestOf(body.toString("latin1")).slice(0, 32);
      const skill: VaultSkill = {
        handle, folder: entry, hash, name, description, type: meta.type ?? null, modelInvocable: !meta.disableModelInvocation, dir, body,
        category: this.categoryOf({ declared: meta.type ?? null, nameWords: [...words(name), ...words(entry)], descriptionWords: words(description) }, stored.get(overrideKey(entry)) ?? stored.get(hash)),
        resources: await listResources(dir, handle), tokens: new Map(),
      };
      // a skill's search terms weigh no more than its description: they widen what finds it, they never outrank its own name
      const terms = (termsByHash.get(hash)?.terms ?? []).join(" ");
      for (const [text, weight] of [[name, 4], [entry, 2], [skill.description, 1], [terms, 1]] as const) {
        // A word counts once per field, so a long repetitive name or description cannot outscore a precise one.
        for (const word of new Set(words(text))) skill.tokens.set(word, (skill.tokens.get(word) ?? 0) + weight);
      }
      // Two folders can lead to one skill (a symlink alias): they share a handle, and one entry has to stand for it. The real
      // folder does, so the skill keeps its own name (otherwise the first by name); an operator override placed on any of its
      // folders still reaches it.
      const held = skills.get(handle);
      if (held) {
        const real = (row: VaultSkill) => path.basename(row.dir) === row.folder;
        const [keep, other] = real(skill) && !real(held) ? [skill, held] : [held, skill];
        if (other.category.source === "operator" && keep.category.source !== "operator") keep.category = other.category;
        if (keep === held) continue;
      }
      skills.set(handle, skill);
      for (const resource of skill.resources) resources.set(resource.handle, { skill, resource });
    }
    const document = new Map<string, number>();
    for (const skill of skills.values()) for (const word of skill.tokens.keys()) document.set(word, (document.get(word) ?? 0) + 1);
    // what the last scan served and this one does not: remembered by folder, so a caller holding it is told it is stale, not wrong
    for (const [handle, skill] of this.skills) if (!skills.has(handle)) this.retire(handle, skill.folder);
    for (const [handle, found] of this.resources) if (!resources.has(handle)) this.retire(handle, found.skill.folder);
    for (const handle of [...skills.keys(), ...resources.keys()]) this.retired.delete(handle);
    this.skills = skills;
    this.resources = resources;
    this.document = document;
    this.complete = complete;
    this.scannedAt = Date.now();
  }

  private retire(handle: string, folder: string): void {
    this.retired.delete(handle);
    this.retired.set(handle, folder);
    while (this.retired.size > retiredCap) this.retired.delete(this.retired.keys().next().value as string);
  }

  /** Every current skill. */
  all(): VaultSkill[] {
    return [...this.skills.values()];
  }

  /**
   * A skill's SKILL.md and every listed file, as raw bytes, each opened the way readResource opens one; null if any cannot be read,
   * so a caller never builds a manifest that is missing a file.
   */
  async files(skill: VaultSkill, limit = maxResourceBytes): Promise<Array<{ path: string; bytes: Buffer }> | null> {
    const out = [{ path: "SKILL.md", bytes: skill.body }];
    for (const resource of skill.resources) {
      const bytes = await readInside(skill.dir, path.join(skill.dir, ...resource.path.split("/")), limit);
      if (!bytes) return null;
      out.push({ path: resource.path, bytes });
    }
    return out;
  }

  /** The skill a skill handle or one of its resource handles belongs to, if it is current. */
  skillOf(handle: string): VaultSkill | null {
    return this.skills.get(handle) ?? this.resources.get(handle)?.skill ?? null;
  }

  /** For a handle that no longer names anything: the folder it named, and that folder's skill now, if there is one the caller may see. */
  stale(handle: string, allow: Allow = everything): { folder: string; current: VaultSkill | null } | null {
    const folder = this.retired.get(handle);
    if (folder === undefined) return null;
    const current = [...this.skills.values()].find((skill) => skill.folder === folder && allow(skill)) ?? null;
    return { folder, current };
  }

  /**
   * A skill by the name a person would type: its folder or its own name, any case. On a miss, the closest names the caller may
   * see (sharing a prefix or contained in one another), so the next call can be right.
   */
  byName(name: string, allow: Allow = everything): { skill: VaultSkill } | { closest: string[] } {
    const wanted = name.trim().toLowerCase();
    const visible = [...this.skills.values()].filter(allow);
    const hit = visible.find((skill) => skill.folder.toLowerCase() === wanted) ?? visible.find((skill) => skill.name.toLowerCase() === wanted);
    if (hit) return { skill: hit };
    const near = (text: string) => {
      const lower = text.toLowerCase();
      return lower.includes(wanted) || wanted.includes(lower) || lower.startsWith(wanted.slice(0, 4));
    };
    const closest = [...new Set(visible.filter((skill) => wanted.length >= 2 && (near(skill.folder) || near(skill.name))).map((skill) => skill.name))].sort().slice(0, 5);
    return { closest };
  }

  /** The operator's override (by folder, or by hash), else what the skill declares, else a rule that was sure, else a model's answer, else unclassified. */
  private categoryOf(input: Parameters<typeof classify>[0], stored: TypeEntry | undefined): Classification {
    if (stored?.source === "operator") return { category: stored.category, source: "operator", confidence: 1 };
    const base = classify(input);
    if (base.source !== "none" || !stored || stored.category === "unclassified") return base;
    return { category: stored.category, source: "model", confidence: 0.5 };
  }

  /** True when the last scan accounted for every entry in the vault, so a skill missing from it really is gone. */
  scanComplete(): boolean {
    return this.complete;
  }

  /** Every skill with the category it currently has; the classify command picks the ones still unplaced. */
  skillsForClassification(): VaultSkill[] {
    return [...this.skills.values()];
  }

  count(allow: Allow = everything): number {
    if (allow === everything) return this.skills.size;
    let n = 0;
    for (const skill of this.skills.values()) if (allow(skill)) n += 1;
    return n;
  }

  /**
   * Ranked candidates, best first, at most `limit`, each description cut to `searchDescriptionChars` (and marked when it was).
   * `remaining` says how many more matched, so an agent knows whether a wider look could find more.
   */
  search(query: string, limit: number, allow: Allow = everything): {
    candidates: Array<{ handle: string; name: string; description: string; description_truncated?: true; type: string | null; category: string; score: number }>;
    remaining: number;
  } {
    const queryWords = words(query).slice(0, 16);
    const total = Math.max(this.skills.size, 1);
    const scored: Array<{ skill: VaultSkill; score: number }> = [];
    for (const skill of this.skills.values()) {
      if (!allow(skill)) continue;
      let score = 0;
      for (const word of queryWords) {
        const idf = Math.log(1 + total / (1 + (this.document.get(word) ?? 0)));
        const exact = skill.tokens.get(word);
        if (exact) { score += exact * idf; continue; }
        if (word.length >= 3) {
          for (const [token, weight] of skill.tokens) if (token.startsWith(word)) { score += weight * idf * 0.4; break; }
        }
      }
      if (score > 0) scored.push({ skill, score });
    }
    scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
    const candidates = scored.slice(0, limit).map(({ skill, score }) => {
      const cut = skill.description.length > searchDescriptionChars;
      return {
        handle: skill.handle, name: skill.name, description: cut ? `${skill.description.slice(0, searchDescriptionChars - 1)}…` : skill.description,
        ...(cut ? { description_truncated: true as const } : {}), type: skill.type, category: skill.category.category, score: Math.round(score * 100) / 100,
      };
    });
    return { candidates, remaining: Math.max(0, scored.length - candidates.length) };
  }

  /** Skills per category, "unclassified" included; the digest and the catalog tool are made from this. */
  /** Every skill the caller may see, by name and the description search shows, in name order. Bounded by the vault itself. */
  library(allow: Allow = everything): Array<{ name: string; description: string }> {
    return [...this.skills.values()].filter(allow)
      .map((skill) => ({ name: skill.name, description: skill.description.slice(0, searchDescriptionChars) }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  hintLibrary(allow: Allow = everything): HintSkill[] {
    return [...this.skills.values()].filter(allow)
      .map((skill) => ({
        name: skill.name, folder: skill.folder, description: skill.description.slice(0, searchDescriptionChars), full: skill.description,
        excerpt: bodyExcerpt(skill.body, hintExcerptChars),
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  categoryCounts(allow: Allow = everything): Map<string, number> {
    const counts = new Map<string, number>();
    for (const skill of this.skills.values()) if (allow(skill)) counts.set(skill.category.category, (counts.get(skill.category.category) ?? 0) + 1);
    return counts;
  }

  /** The skills of one category (or "unclassified"), by name; descriptions are cut short so a whole category stays small. */
  catalog(category: string, limit: number, allow: Allow = everything, offset = 0): { category: string; total: number; offset: number; remaining: number; skills: Array<{ handle: string; name: string; description: string; source: string }> } {
    const inside = [...this.skills.values()].filter((skill) => skill.category.category === category && allow(skill))
      .sort((a, b) => a.name.localeCompare(b.name));
    const page = inside.slice(offset, offset + limit);
    return {
      category, total: inside.length, offset, remaining: Math.max(0, inside.length - offset - page.length),
      skills: page.map((skill) => ({ handle: skill.handle, name: skill.name, description: skill.description.slice(0, 140), source: skill.category.source })),
    };
  }

  /** Which vault folder and content a skill handle (or one of its resource handles) belongs to, for counting use. */
  identify(handle: string): { folder: string; hash: string } | null {
    const skill = this.skills.get(handle) ?? this.resources.get(handle)?.skill;
    return skill ? { folder: skill.folder, hash: skill.hash } : null;
  }

  describe(handle: string) {
    const skill = this.skills.get(handle);
    if (!skill) return null;
    return {
      handle, name: skill.name, description: skill.description, type: skill.type, category: skill.category.category, size: skill.body.length,
      resources: skill.resources.map(({ handle: id, path: file, size }) => ({ handle: id, path: file, size })),
    };
  }

  /**
   * The skill's instructions, its vault folder name (not a path: a harness joins it to its own vault root), its revision (the content
   * hash usage is counted by), and its files, so a skill that points at one can
   * be followed without a describe first. A skill with very many files lists the first `loadResourceCap`; describe has them all.
   */
  load(handle: string): { handle: string; name: string; folder: string; revision: string; body: string; resources: Array<{ handle: string; path: string; size: number }>; resources_total: number } | null {
    const skill = this.skills.get(handle);
    if (!skill) return null;
    return {
      handle, name: skill.name, folder: skill.folder, revision: skill.hash, body: skill.body.toString("utf8"),
      resources: skill.resources.slice(0, loadResourceCap).map(({ handle: id, path: file, size }) => ({ handle: id, path: file, size })),
      resources_total: skill.resources.length,
    };
  }

  /** Reads a listed resource; the file actually opened must be inside the skill folder (see readInside). */
  async readResource(handle: string): Promise<{ handle: string; path: string; encoding: "utf8" | "base64"; content: string } | null> {
    const found = this.resources.get(handle);
    if (!found) return null;
    const bytes = await readInside(found.skill.dir, path.join(found.skill.dir, ...found.resource.path.split("/")), maxResourceBytes);
    if (!bytes) return null;
    const text = bytes.toString("utf8");
    const binary = text.includes("�") || bytes.includes(0);
    return { handle, path: found.resource.path, encoding: binary ? "base64" : "utf8", content: binary ? bytes.toString("base64") : text };
  }
}
