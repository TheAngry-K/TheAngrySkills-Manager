import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  DegradedState,
  InstallationHealth,
  RootObservation,
  RootSpec,
  ScannerSignal,
  SkillDetail,
  SkillInstallation,
  SkillSourceRef
} from "./types.js";

export type RootScanResult = {
  root: RootObservation;
  installations: SkillInstallation[];
  degraded: DegradedState[];
};

type ParsedSkill = {
  frontmatter: Record<string, string>;
  body: string;
  parseErrors: string[];
};

type BundleFileRecord = {
  path: string;
  relative_path: string;
  directory: typeof bundleDirectories[number];
  bytes: number;
  executable: boolean;
  content?: string;
};

const bundleDirectories = ["references", "scripts", "assets", "templates"] as const;

export async function scanRoot(rootSpec: RootSpec): Promise<RootScanResult> {
  const rootPath = path.resolve(rootSpec.path);
  const root: RootObservation = {
    id: rootSpec.id ?? `root:${rootSpec.kind}:${rootPath}`,
    kind: rootSpec.kind,
    label: rootSpec.label,
    path: rootPath,
    exists: false,
    readable: false,
    read_only: rootSpec.read_only,
    scan_enabled: rootSpec.scan_enabled,
    mutation_support: rootSpec.mutation_support
  };

  if (!rootSpec.scan_enabled) {
    return { root, installations: [], degraded: [] };
  }

  let entries: string[];
  try {
    const stat = await fs.stat(rootPath);
    root.exists = true;
    if (!stat.isDirectory()) {
      return {
        root,
        installations: [],
        degraded: [rootDegraded(root, "root_not_directory", "Configured root exists but is not a directory.")]
      };
    }
    entries = await fs.readdir(rootPath);
    root.readable = true;
  } catch (error) {
    const code = errorCode(error);
    const reason = code === "ENOENT"
      ? "Configured root does not exist."
      : `Configured root is not readable: ${code ?? "unknown_error"}.`;
    return {
      root,
      installations: [],
      degraded: [rootDegraded(root, code === "ENOENT" ? "root_missing" : "root_unreadable", reason)]
    };
  }

  const rootRealPath = await safeRealpath(rootPath);
  const installations: SkillInstallation[] = [];
  const degraded: DegradedState[] = [];

  for (const entryName of entries.sort((a, b) => a.localeCompare(b))) {
    const entryPath = path.join(rootPath, entryName);
    const installation = await scanSkillCandidate(root, rootRealPath ?? rootPath, entryName, entryPath);
    if (installation) {
      installations.push(installation);
      if (installation.health !== "ok") {
        degraded.push({
          id: `degraded:${installation.id}:${installation.health}`,
          provider: root.kind,
          status: "degraded",
          reason: `${installation.slug} is ${installation.health}.`
        });
      }
    }
  }

  return {
    root,
    installations: installations.sort((a, b) => `${a.slug}:${a.path}`.localeCompare(`${b.slug}:${b.path}`)),
    degraded: degraded.sort((a, b) => a.id.localeCompare(b.id))
  };
}

async function scanSkillCandidate(
  root: RootObservation,
  rootRealPath: string,
  entryName: string,
  entryPath: string
): Promise<SkillInstallation | undefined> {
  const lstat = await fs.lstat(entryPath);
  const isSymlink = lstat.isSymbolicLink();
  const disabled = entryName.endsWith(".disabled");
  const slugFromPath = normalizeSlug(entryName.replace(/\.disabled$/, ""));
  let scanPath = entryPath;
  let symlinkTarget: string | undefined;
  let health: InstallationHealth = disabled ? "disabled" : "ok";

  if (isSymlink) {
    let resolvedTarget: string;
    try {
      resolvedTarget = await fs.realpath(entryPath);
    } catch {
      return baseInstallation(root, entryPath, slugFromPath, "broken_symlink", {
        is_symlink: true,
        symlink_target: undefined,
        disabled,
        detail: emptyDetail(slugFromPath, ["Broken symlink could not be resolved."])
      });
    }
    symlinkTarget = resolvedTarget;

    if (!isWithin(rootRealPath, resolvedTarget)) {
      return baseInstallation(root, entryPath, slugFromPath, "symlink_outside_configured_root", {
        is_symlink: true,
        symlink_target: resolvedTarget,
        disabled,
        detail: emptyDetail(slugFromPath, ["Symlink target is outside the configured root and was not inspected."])
      });
    }
    scanPath = resolvedTarget;
  }

  const stat = await fs.stat(scanPath);
  if (!stat.isDirectory()) {
    return undefined;
  }

  const skillPath = path.join(scanPath, "SKILL.md");
  const skillContent = await readOptionalText(skillPath);
  if (skillContent === undefined) {
    return baseInstallation(root, entryPath, slugFromPath, "missing_skill_file", {
      is_symlink: isSymlink,
      symlink_target: symlinkTarget,
      disabled,
      detail: emptyDetail(slugFromPath, ["SKILL.md is missing."])
    });
  }

  const parsed = parseSkillMarkdown(skillContent);
  if (parsed.parseErrors.length > 0 && health === "ok") {
    health = "invalid_frontmatter";
  }

  const slug = normalizeSlug(parsed.frontmatter.slug ?? slugFromPath);
  const bundleFiles = await bundleFileRecords(scanPath);
  const detail = buildDetail(skillContent, parsed, bundleFiles);
  const staticFootprint = buildStaticFootprint(skillContent, bundleFiles);
  const contentHash = await hashSkillBundle(scanPath);
  const staticRisk = staticRiskEvidence(skillContent, bundleFiles, detail);
  const scannerSignals = staticRisk.evidence.map((evidence) => ({
    id: evidence.id,
    severity: evidence.severity,
    evidence: evidence.summary
  }));
  const sourceRefs = sourceRefsFromFrontmatter(parsed.frontmatter);
  const aliases = aliasesFromFrontmatter(parsed.frontmatter);

  return baseInstallation(root, entryPath, slug, health, {
    is_symlink: isSymlink,
    symlink_target: symlinkTarget,
    disabled,
    content_hash: contentHash,
    detail,
    aliases,
    static_footprint: staticFootprint,
    static_risk: staticRisk,
    scanner_signals: scannerSignals,
    source_refs: sourceRefs
  });
}

function baseInstallation(
  root: RootObservation,
  installPath: string,
  slug: string,
  health: InstallationHealth,
  overrides: Partial<SkillInstallation> & { detail: SkillDetail }
): SkillInstallation {
  const id = `installation:${root.id}:${slug}:${stablePathToken(installPath)}`;
  return {
    id,
    root_id: root.id,
    slug,
    path: path.resolve(installPath),
    health,
    disabled: overrides.disabled ?? false,
    is_symlink: overrides.is_symlink ?? false,
    symlink_target: overrides.symlink_target,
    content_hash: overrides.content_hash,
    aliases: overrides.aliases ?? [],
    static_footprint: overrides.static_footprint ?? emptyStaticFootprint(),
    static_risk: overrides.static_risk ?? emptyStaticRisk(),
    source_refs: overrides.source_refs ?? {},
    native_security_evidence: {
      status: "not_assessed",
      reason: "No native npx skills security evidence was available during this scan."
    },
    scanner_signals: overrides.scanner_signals ?? [],
    detail: overrides.detail
  };
}

function parseSkillMarkdown(content: string): ParsedSkill {
  if (!content.startsWith("---\n")) {
    return {
      frontmatter: {},
      body: content,
      parseErrors: []
    };
  }

  const end = content.indexOf("\n---", 4);
  if (end === -1) {
    return {
      frontmatter: {},
      body: content,
      parseErrors: ["frontmatter_not_closed"]
    };
  }

  const frontmatterBlock = content.slice(4, end).trim();
  const body = content.slice(end + 4).replace(/^\n/, "");
  const frontmatter: Record<string, string> = {};
  const parseErrors: string[] = [];

  for (const line of frontmatterBlock.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const colonIndex = trimmed.indexOf(":");
    if (colonIndex <= 0) {
      parseErrors.push(`invalid_frontmatter_line:${trimmed}`);
      continue;
    }
    const key = normalizeFrontmatterKey(trimmed.slice(0, colonIndex));
    const value = stripQuotes(trimmed.slice(colonIndex + 1).trim());
    frontmatter[key] = value;
  }

  return { frontmatter, body, parseErrors };
}

function buildDetail(skillContent: string, parsed: ParsedSkill, bundleFiles: BundleFileRecord[]): SkillDetail {
  return {
    name: parsed.frontmatter.name,
    purpose: parsed.frontmatter.purpose,
    description: parsed.frontmatter.description,
    frontmatter_keys: Object.keys(parsed.frontmatter).sort(),
    parse_errors: parsed.parseErrors.sort(),
    body_line_count: parsed.body.split("\n").filter((line) => line.trim().length > 0).length,
    skill_md_bytes: Buffer.byteLength(skillContent, "utf8"),
    bundle_counts: {
      references: countBundleFiles(bundleFiles, "references"),
      scripts: countBundleFiles(bundleFiles, "scripts"),
      assets: countBundleFiles(bundleFiles, "assets"),
      templates: countBundleFiles(bundleFiles, "templates")
    }
  };
}

function sourceRefsFromFrontmatter(frontmatter: Record<string, string>): SkillInstallation["source_refs"] {
  const refs: SkillInstallation["source_refs"] = {};
  if (frontmatter.source) {
    refs.installed = sourceRef("installed", frontmatter.source);
    refs.canonical = sourceRef("canonical", frontmatter.source);
  }
  if (frontmatter.upstream) {
    refs.upstream = sourceRef("upstream", frontmatter.upstream);
  }
  if (frontmatter.mirror) {
    refs.mirror = sourceRef("mirror", frontmatter.mirror);
  }
  if (frontmatter.plugin) {
    refs.plugin = sourceRef("plugin", frontmatter.plugin);
  }
  if (frontmatter.skill_pack) {
    refs.skill_pack = sourceRef("skill_pack", frontmatter.skill_pack);
  }
  if (frontmatter.preset) {
    refs.preset = sourceRef("preset", frontmatter.preset);
  }
  return refs;
}

function aliasesFromFrontmatter(frontmatter: Record<string, string>): SkillInstallation["aliases"] {
  const rawAliases = [
    frontmatter.alias,
    frontmatter.aliases
  ].filter((value): value is string => value !== undefined);

  return rawAliases
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map((value) => ({
      value,
      source: "frontmatter" as const
    }))
    .sort((a, b) => a.value.localeCompare(b.value));
}

function sourceRef(kind: SkillSourceRef["kind"], value: string): SkillSourceRef {
  return {
    kind,
    value,
    format: classifySourceFormat(value)
  };
}

function classifySourceFormat(value: string): SkillSourceRef["format"] {
  if (value.startsWith("/") || value.startsWith(".")) {
    return "local_path";
  }
  if (value.startsWith("https://") || value.startsWith("git@")) {
    return "git_url";
  }
  if (/^[^/\s]+\/[^/\s]+/.test(value)) {
    return "repo_shorthand";
  }
  return "unknown";
}

function buildStaticFootprint(skillContent: string, bundleFiles: BundleFileRecord[]): SkillInstallation["static_footprint"] {
  const skillMdBytes = Buffer.byteLength(skillContent, "utf8");
  const eagerReferenceBytes = bundleFiles
    .filter((file) => file.directory === "references")
    .reduce((total, file) => total + file.bytes, 0);
  const totalBundleBytes = bundleFiles.reduce((total, file) => total + file.bytes, 0);

  return {
    skill_md_bytes: skillMdBytes,
    skill_md_estimated_tokens: estimatedTokens(skillMdBytes),
    eager_reference_bytes: eagerReferenceBytes,
    eager_reference_estimated_tokens: estimatedTokens(eagerReferenceBytes),
    total_bundle_bytes: totalBundleBytes,
    total_bundle_files: bundleFiles.length
  };
}

function staticRiskEvidence(
  skillContent: string,
  bundleFiles: BundleFileRecord[],
  detail: SkillDetail
): SkillInstallation["static_risk"] {
  const evidence: SkillInstallation["static_risk"]["evidence"] = [];
  const allText = [skillContent, ...bundleFiles.map((file) => file.content ?? "")].join("\n");
  const lower = allText.toLowerCase();

  if (detail.bundle_counts.scripts > 0) {
    evidence.push(riskEvidence("script_surface", "warning", "script_surface", "scripts directory contains files", scriptLocations(bundleFiles)));
  }
  const executableFiles = bundleFiles.filter((file) => file.executable);
  if (executableFiles.length > 0) {
    evidence.push(riskEvidence("executable_bit", "warning", "executable_bit", "bundle files have executable bits", executableFiles.map((file) => file.relative_path)));
  }
  const packageManagerFiles = bundleFiles.filter((file) => isPackageManagerFile(file.relative_path));
  if (packageManagerFiles.length > 0) {
    evidence.push(riskEvidence("package_manager_file", "warning", "package_manager_file", "package-manager related files are present", packageManagerFiles.map((file) => file.relative_path)));
  }
  if (/https?:\/\//i.test(allText) || /\b(curl|wget)\b/i.test(allText)) {
    evidence.push(riskEvidence("network_reference", "info", "network_wording", "skill content references network access", ["SKILL.md", ...textLocations(bundleFiles, /https?:\/\/|\b(curl|wget)\b/i)]));
  }
  if (/\b(npm|npx|pip|brew|cargo|docker)\s+(install|run|exec|pull)\b/i.test(allText)) {
    evidence.push(riskEvidence("package_manager_reference", "warning", "package_manager_wording", "skill content references package-manager or container commands", ["SKILL.md", ...textLocations(bundleFiles, /\b(npm|npx|pip|brew|cargo|docker)\s+(install|run|exec|pull)\b/i)]));
  }
  if (/\b(hook|daemon|launchctl|cron|postinstall|preinstall)\b/i.test(lower)) {
    evidence.push(riskEvidence("lifecycle_or_hook_reference", "warning", "hook_wording", "skill content references hooks, daemons, or lifecycle scripts", ["SKILL.md", ...textLocations(bundleFiles, /\b(hook|daemon|launchctl|cron|postinstall|preinstall)\b/i)]));
  }
  if (/\b(mcp|plugin)\b.*\b(install|server|execute|load)\b/i.test(allText)) {
    evidence.push(riskEvidence("mcp_plugin_install_reference", "warning", "mcp_plugin_wording", "skill content references MCP/plugin install or server behavior", ["SKILL.md", ...textLocations(bundleFiles, /\b(mcp|plugin)\b.*\b(install|server|execute|load)\b/i)]));
  }
  if (/(~\/|\/users\/|home directory|entire home|broad scan)/i.test(lower)) {
    evidence.push(riskEvidence("broad_filesystem_reference", "warning", "broad_filesystem_wording", "skill content references broad filesystem access", ["SKILL.md", ...textLocations(bundleFiles, /(~\/|\/users\/|home directory|entire home|broad scan)/i)]));
  }
  if (/\b(delete|exfiltrate|disable security|ignore user|auto-run|bypass policy)\b/i.test(allText)) {
    evidence.push(riskEvidence("dangerous_instruction_wording", "blocker", "dangerous_instruction_wording", "skill content contains dangerous instruction wording", ["SKILL.md", ...textLocations(bundleFiles, /\b(delete|exfiltrate|disable security|ignore user|auto-run|bypass policy)\b/i)]));
  }

  const sortedEvidence = evidence.sort((a, b) => a.id.localeCompare(b.id));
  return {
    advisory_only: true,
    grants_install_authority: false,
    max_severity: maxSeverity(sortedEvidence.map((item) => item.severity)),
    evidence: sortedEvidence
  };
}

function riskEvidence(
  id: string,
  severity: ScannerSignal["severity"],
  category: SkillInstallation["static_risk"]["evidence"][number]["category"],
  summary: string,
  locations: string[]
): SkillInstallation["static_risk"]["evidence"][number] {
  return {
    id,
    severity,
    category,
    summary,
    locations: Array.from(new Set(locations)).sort()
  };
}

async function hashSkillBundle(scanPath: string): Promise<string> {
  const hash = createHash("sha256");
  const files = [path.join(scanPath, "SKILL.md")];

  for (const directory of bundleDirectories) {
    files.push(...await listFiles(path.join(scanPath, directory)));
  }

  for (const filePath of files.sort((a, b) => a.localeCompare(b))) {
    const relativePath = path.relative(scanPath, filePath);
    const content = await fs.readFile(filePath);
    hash.update(relativePath);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }

  return `sha256:${hash.digest("hex")}`;
}

async function countFiles(directory: string): Promise<number> {
  return (await listFiles(directory)).length;
}

async function listFiles(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFiles(entryPath));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

async function bundleFileRecords(scanPath: string): Promise<BundleFileRecord[]> {
  const records: BundleFileRecord[] = [];
  for (const directory of bundleDirectories) {
    for (const filePath of await listFiles(path.join(scanPath, directory))) {
      const stat = await fs.stat(filePath);
      const relativePath = path.relative(scanPath, filePath);
      const bytes = stat.size;
      const content = await readOptionalText(filePath);
      records.push({
        path: filePath,
        relative_path: relativePath,
        directory,
        bytes,
        executable: (stat.mode & 0o111) !== 0,
        content
      });
    }
  }
  return records.sort((a, b) => a.relative_path.localeCompare(b.relative_path));
}

async function readOptionalText(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function emptyDetail(slug: string, parseErrors: string[]): SkillDetail {
  return {
    name: slug,
    frontmatter_keys: [],
    parse_errors: parseErrors,
    body_line_count: 0,
    skill_md_bytes: 0,
    bundle_counts: {
      references: 0,
      scripts: 0,
      assets: 0,
      templates: 0
    }
  };
}

function emptyStaticFootprint(): SkillInstallation["static_footprint"] {
  return {
    skill_md_bytes: 0,
    skill_md_estimated_tokens: 0,
    eager_reference_bytes: 0,
    eager_reference_estimated_tokens: 0,
    total_bundle_bytes: 0,
    total_bundle_files: 0
  };
}

function emptyStaticRisk(): SkillInstallation["static_risk"] {
  return {
    advisory_only: true,
    grants_install_authority: false,
    max_severity: "none",
    evidence: []
  };
}

function rootDegraded(root: RootObservation, status: string, reason: string): DegradedState {
  return {
    id: `degraded:${root.id}:${status}`,
    provider: root.kind,
    status: "degraded",
    reason
  };
}

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "unknown-skill";
}

function normalizeFrontmatterKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/-/g, "_");
}

function stripQuotes(raw: string): string {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function stablePathToken(input: string): string {
  return path.resolve(input).replace(/[^a-zA-Z0-9_.-]/g, "-").toLowerCase();
}

function countBundleFiles(records: BundleFileRecord[], directory: BundleFileRecord["directory"]): number {
  return records.filter((record) => record.directory === directory).length;
}

function estimatedTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

function maxSeverity(severities: ScannerSignal["severity"][]): SkillInstallation["static_risk"]["max_severity"] {
  if (severities.includes("blocker")) {
    return "blocker";
  }
  if (severities.includes("warning")) {
    return "warning";
  }
  if (severities.includes("info")) {
    return "info";
  }
  return "none";
}

function scriptLocations(files: BundleFileRecord[]): string[] {
  return files
    .filter((file) => file.directory === "scripts")
    .map((file) => file.relative_path);
}

function textLocations(files: BundleFileRecord[], pattern: RegExp): string[] {
  return files
    .filter((file) => file.content !== undefined && pattern.test(file.content))
    .map((file) => file.relative_path);
}

function isPackageManagerFile(relativePath: string): boolean {
  const basename = path.basename(relativePath).toLowerCase();
  return [
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "requirements.txt",
    "pyproject.toml",
    "cargo.toml",
    "dockerfile",
    "brewfile"
  ].includes(basename);
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function safeRealpath(input: string): Promise<string | undefined> {
  try {
    return await fs.realpath(input);
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}
