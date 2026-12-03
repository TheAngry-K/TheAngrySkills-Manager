import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { maxSkillNameChars } from "./skill-name.js";
import { parseFrontmatter } from "./skills.js";

/**
 * Naming the skills of a vault: by folder, or by the skill's own name. The vault's folders are often prefixed
 * (`gstack-benchmark-models`) while the name a person knows, and search shows, is the skill's own (`benchmark-models`),
 * so anything that takes a typed skill name (pins, overrides) resolves it here the same way.
 */
export const folderNamePattern = new RegExp(`^(?!\\.)[^\\\\/\\u0000-\\u001f]{1,${maxSkillNameChars}}$`, "u");
const fold = (text: string) => text.normalize("NFC");

/** The skills in the vault, by folder name: a folder with a SKILL.md that is a regular file. */
export async function vaultNames(vaultRoot: string): Promise<Set<string>> {
  const found = new Set<string>();
  for (const name of await fs.readdir(vaultRoot)) {
    if (!folderNamePattern.test(name)) continue;
    const skill = await fs.lstat(path.join(vaultRoot, name, "SKILL.md")).catch(() => null);
    if (skill?.isFile()) found.add(name);
  }
  return found;
}

/** What a typed name came to: a folder, or why it is not one. */
export type Resolution = { folder: string } | { problem: "invalid_name" | "unknown_skill" | "ambiguous_name" };

/** A name is typed by a person: refuse anything that could read as a path or is not plainly a name, before it is matched against anything. */
const plainName = (name: string) => folderNamePattern.test(name);

async function frontmatterNames(root: string, folders: Iterable<string>): Promise<Map<string, string[]>> {
  const byName = new Map<string, string[]>();
  for (const folder of folders) {
    // Non-blocking and not through a symlink, and only a regular file is read: a FIFO or device put there cannot make this wait.
    const handle = await fs.open(path.join(root, folder, "SKILL.md"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => null);
    if (!handle) continue;
    try {
      if (!(await handle.stat()).isFile()) continue;
      const buffer = Buffer.alloc(16 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const name = parseFrontmatter(buffer.subarray(0, bytesRead).toString("utf8")).name?.trim();
      if (name) byName.set(fold(name), [...(byName.get(fold(name)) ?? []), folder]);
    } finally {
      await handle.close();
    }
  }
  return byName;
}

/**
 * Resolves typed names to folders: a folder name in `exact` matches exactly; otherwise a skill's own name (its frontmatter
 * `name`, which is what search shows) matches if exactly one folder in `aliasPool` has it.
 * Names that resolve to the same folder are one request.
 */
export async function resolveRequested(vaultRoot: string, requested: string[], exact: ReadonlySet<string>, aliasPool: ReadonlySet<string> = exact): Promise<Map<string, Resolution>> {
  const out = new Map<string, Resolution>();
  const seen = new Set<string>();
  let names: Map<string, string[]> | null = null;
  for (const name of requested) {
    if (out.has(name)) continue;
    if (!plainName(name)) { out.set(name, { problem: "invalid_name" }); continue; }
    // A folder with that exact name always wins, whether or not it is among the ones an alias may be looked for in.
    // Typed text and a folder name may differ only in how an accent is encoded (é as one character or as e plus a mark).
    const same = exact.has(name) ? [name] : [...exact].filter((candidate) => fold(candidate) === fold(name));
    if (same.length > 1) { out.set(name, { problem: "ambiguous_name" }); continue; }
    let folder: string | null = same[0] ?? null;
    if (!folder) {
      names ??= await frontmatterNames(vaultRoot, aliasPool);
      const found = names.get(fold(name)) ?? [];
      if (found.length > 1) { out.set(name, { problem: "ambiguous_name" }); continue; }
      folder = found[0] ?? null;
    }
    if (!folder) out.set(name, { problem: "unknown_skill" });
    else if (!seen.has(folder)) { seen.add(folder); out.set(name, { folder }); }
  }
  return out;
}

