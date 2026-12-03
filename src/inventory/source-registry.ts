import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  DegradedState,
  SkillInstallation,
  SkillSourceRef,
  SourceCandidate,
  SourceProvider,
  SourceProviderKind,
  TrustLabel
} from "./types.js";
import { stableToken } from "./identity-resolver.js";

export type SourceProviderSpec = {
  id: string;
  manifest_path: string;
};

type SourceManifest = {
  provider?: {
    id?: string;
    kind?: SourceProviderKind;
    label?: string;
    trust_label?: TrustLabel;
  };
  candidates?: Array<{
    slug: string;
    source: string;
    description?: string;
    purpose?: string;
    upstream?: string;
    mirror?: string;
    trust_label?: TrustLabel;
    files?: string[];
  }>;
};

export type SourceRegistryResult = {
  providers: SourceProvider[];
  degraded: DegradedState[];
};

const defaultProviderIds = new Set([
  "npx-skills",
  "theangryskills",
  "openclaw-mirror",
  "github-local-folder",
  "skills-sh",
  "clawhub"
]);

export function normalizeSourceManifestSpec(rawValue: string): SourceProviderSpec {
  const firstEquals = rawValue.indexOf("=");
  if (firstEquals <= 0) {
    return {
      id: `local-manifest:${stableToken(rawValue)}`,
      manifest_path: path.resolve(rawValue)
    };
  }

  return {
    id: rawValue.slice(0, firstEquals),
    manifest_path: path.resolve(rawValue.slice(firstEquals + 1))
  };
}

export async function buildSourceRegistry(
  installations: SkillInstallation[],
  specs: SourceProviderSpec[]
): Promise<SourceRegistryResult> {
  const configuredProviders = await Promise.all(specs.map((spec) => providerFromManifest(spec, installations)));
  const providers = mergeProviders(defaultProviders(), configuredProviders)
    .sort((a, b) => a.id.localeCompare(b.id));

  const degraded = providers
    .filter((provider) => provider.status === "degraded")
    .map((provider) => ({
      id: `degraded:source-provider:${provider.id}`,
      provider: provider.id,
      status: "degraded" as const,
      reason: provider.reason ?? "Provider unavailable."
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return { providers, degraded };
}

function defaultProviders(): SourceProvider[] {
  return [
    degradedProvider(
      "npx-skills",
      "npx_skills",
      "npx skills",
      "Native read-only reconciliation requires a safe local executable path; implicit package download is forbidden."
    ),
    degradedProvider(
      "theangryskills",
      "theangryskills",
      "TheAngrySkills",
      "No local TheAngrySkills source manifest is configured for this scan."
    ),
    degradedProvider(
      "openclaw-mirror",
      "openclaw_mirror",
      "OpenClaw mirror",
      "No local OpenClaw mirror manifest is configured for this scan."
    ),
    degradedProvider(
      "github-local-folder",
      "github_local_folder",
      "GitHub/local folder",
      "No local folder source manifest is configured for this scan."
    ),
    degradedProvider(
      "skills-sh",
      "skills_sh",
      "Skills.sh",
      "Network-backed Skills.sh discovery is future/degraded without an explicit gate."
    ),
    degradedProvider(
      "clawhub",
      "clawhub",
      "ClawHub",
      "Network-backed ClawHub discovery is future/degraded without an explicit gate."
    )
  ];
}

async function providerFromManifest(
  spec: SourceProviderSpec,
  installations: SkillInstallation[]
): Promise<SourceProvider> {
  let raw: string;
  try {
    raw = await fs.readFile(spec.manifest_path, "utf8");
  } catch {
    return degradedProvider(
      spec.id,
      "local_manifest",
      spec.id,
      `Configured source manifest is unavailable: ${spec.manifest_path}.`,
      spec.manifest_path
    );
  }

  let manifest: SourceManifest;
  try {
    manifest = JSON.parse(raw) as SourceManifest;
  } catch {
    return degradedProvider(
      spec.id,
      "local_manifest",
      spec.id,
      `Configured source manifest is invalid JSON: ${spec.manifest_path}.`,
      spec.manifest_path
    );
  }

  const providerId = manifest.provider?.id ?? spec.id;
  const kind = manifest.provider?.kind ?? "local_manifest";
  const candidates = (manifest.candidates ?? [])
    .map((candidate) => candidateFromManifest(providerId, candidate, installations))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    id: providerId,
    kind,
    label: manifest.provider?.label ?? providerId,
    status: "available",
    data_only: true,
    mutation_support: "none",
    capabilities: noMutationCapabilities(),
    trust_label: manifest.provider?.trust_label ?? "not_assessed",
    manifest_path: spec.manifest_path,
    candidates
  };
}

function candidateFromManifest(
  providerId: string,
  candidate: NonNullable<SourceManifest["candidates"]>[number],
  installations: SkillInstallation[]
): SourceCandidate {
  const canonical = sourceRef("canonical", candidate.source);
  const linkedInstallationIds = installations
    .filter((installation) => sourceMatchesInstallation(canonical, installation))
    .map((installation) => installation.id)
    .sort();

  return {
    id: `source-candidate:${providerId}:${candidate.slug}:${stableToken(candidate.source)}`,
    provider_id: providerId,
    slug: candidate.slug,
    description: candidate.description,
    purpose: candidate.purpose,
    source_ref: canonical,
    upstream_ref: candidate.upstream ? sourceRef("upstream", candidate.upstream) : undefined,
    mirror_ref: candidate.mirror ? sourceRef("mirror", candidate.mirror) : undefined,
    trust_label: candidate.trust_label ?? "not_assessed",
    manifest_files: [...(candidate.files ?? [])].sort(),
    installed_state: linkedInstallationIds.length > 0 ? "installed" : "candidate_only",
    linked_installation_ids: linkedInstallationIds
  };
}

function sourceMatchesInstallation(source: SkillSourceRef, installation: SkillInstallation): boolean {
  return installation.source_refs.canonical?.value === source.value
    || installation.source_refs.installed?.value === source.value
    || installation.source_refs.upstream?.value === source.value
    || installation.source_refs.mirror?.value === source.value;
}

function mergeProviders(defaults: SourceProvider[], configured: SourceProvider[]): SourceProvider[] {
  const byId = new Map(defaults.map((provider) => [provider.id, provider]));
  for (const provider of configured) {
    byId.set(provider.id, provider);
    if (defaultProviderIds.has(provider.id)) {
      byId.set(provider.id, provider);
    }
  }
  return Array.from(byId.values());
}

function degradedProvider(
  id: string,
  kind: SourceProviderKind,
  label: string,
  reason: string,
  manifestPath?: string
): SourceProvider {
  return {
    id,
    kind,
    label,
    status: "degraded",
    data_only: true,
    mutation_support: "none",
    capabilities: noMutationCapabilities(),
    trust_label: "not_assessed",
    reason,
    manifest_path: manifestPath,
    candidates: []
  };
}

function noMutationCapabilities(): SourceProvider["capabilities"] {
  return {
    can_install: false,
    can_update: false,
    can_remove: false,
    can_disable: false,
    can_enable: false
  };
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
