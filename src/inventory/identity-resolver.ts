import { createHash } from "node:crypto";
import type {
  CollisionGroup,
  DriftGroup,
  SkillAlias,
  SkillIdentity,
  SkillInstallation,
  SkillSourceRef
} from "./types.js";

export type IdentityResolution = {
  identities: SkillIdentity[];
  collision_groups: CollisionGroup[];
  drift_groups: DriftGroup[];
};

export function resolveIdentityModel(installations: SkillInstallation[]): IdentityResolution {
  const identitiesByKey = new Map<string, SkillIdentity>();

  for (const installation of installations) {
    const key = identityKeyFor(installation);
    const current = identitiesByKey.get(key);
    if (current) {
      mergeIdentity(current, installation);
    } else {
      identitiesByKey.set(key, newIdentity(key, installation));
    }
  }

  const identities = Array.from(identitiesByKey.values())
    .map(finalizeIdentity)
    .sort((a, b) => a.id.localeCompare(b.id));

  const collisionGroups = deriveCollisionGroups(installations);
  const driftGroups = deriveDriftGroups(installations);
  markIdentityDrift(identities, driftGroups);

  return {
    identities,
    collision_groups: collisionGroups,
    drift_groups: driftGroups
  };
}

function identityKeyFor(installation: SkillInstallation): string {
  const canonical = installation.source_refs.canonical?.value;
  if (canonical) {
    return `canonical:${installation.slug}:${canonical}`;
  }

  const installed = installation.source_refs.installed?.value;
  if (installed) {
    return `installed:${installation.slug}:${installed}`;
  }

  const hash = installation.content_hash;
  if (hash) {
    return `local:${installation.slug}:${hash}`;
  }

  return `local-untracked:${installation.slug}:${installation.id}`;
}

function newIdentity(key: string, installation: SkillInstallation): SkillIdentity {
  const sourceRefs = { ...installation.source_refs };
  const displayNames = installation.detail.name ? [installation.detail.name] : [];
  return {
    id: `identity:${installation.slug}:${hashToken(key)}`,
    slug: installation.slug,
    display_names: displayNames,
    aliases: [...installation.aliases],
    purpose: installation.detail.purpose,
    description: installation.detail.description,
    source_refs: sourceRefs,
    content_hashes: installation.content_hash ? [installation.content_hash] : [],
    installation_ids: [installation.id],
    confidence: identityConfidence(installation),
    drift_status: "none"
  };
}

function mergeIdentity(identity: SkillIdentity, installation: SkillInstallation): void {
  pushUnique(identity.installation_ids, installation.id);
  if (installation.content_hash) {
    pushUnique(identity.content_hashes, installation.content_hash);
  }
  if (installation.detail.name) {
    pushUnique(identity.display_names, installation.detail.name);
  }
  for (const alias of installation.aliases) {
    pushAlias(identity.aliases, alias);
  }
  mergeSourceRefs(identity.source_refs, installation.source_refs);

  if (!identity.purpose && installation.detail.purpose) {
    identity.purpose = installation.detail.purpose;
  }
  if (!identity.description && installation.detail.description) {
    identity.description = installation.detail.description;
  }

  const installationConfidence = identityConfidence(installation);
  identity.confidence = lowerConfidence(identity.confidence, installationConfidence);
}

function finalizeIdentity(identity: SkillIdentity): SkillIdentity {
  identity.installation_ids.sort();
  identity.content_hashes.sort();
  identity.display_names.sort();
  identity.aliases.sort((a, b) => `${a.value}:${a.source}`.localeCompare(`${b.value}:${b.source}`));
  return identity;
}

function deriveCollisionGroups(installations: SkillInstallation[]): CollisionGroup[] {
  const bySlug = new Map<string, SkillInstallation[]>();
  for (const installation of installations) {
    const current = bySlug.get(installation.slug) ?? [];
    current.push(installation);
    bySlug.set(installation.slug, current);
  }

  const groups: CollisionGroup[] = [];
  for (const [slug, slugInstallations] of bySlug.entries()) {
    const canonicalSources = unique(
      slugInstallations
        .map((installation) => installation.source_refs.canonical?.value)
        .filter((value): value is string => value !== undefined)
    ).sort();

    if (canonicalSources.length <= 1) {
      continue;
    }

    const installationIds = slugInstallations
      .filter((installation) => installation.source_refs.canonical)
      .map((installation) => installation.id)
      .sort();

    groups.push({
      id: `collision:${slug}:${hashToken(canonicalSources.join("|"))}`,
      slug,
      canonical_sources: canonicalSources,
      installation_ids: installationIds,
      severity: "blocker",
      reason: "Same slug is backed by different canonical sources and must not be treated as an update target."
    });
  }

  return groups.sort((a, b) => a.id.localeCompare(b.id));
}

function deriveDriftGroups(installations: SkillInstallation[]): DriftGroup[] {
  const bySource = new Map<string, SkillInstallation[]>();
  for (const installation of installations) {
    const canonical = installation.source_refs.canonical?.value;
    if (!canonical) {
      continue;
    }
    const key = `${installation.slug}:${canonical}`;
    const current = bySource.get(key) ?? [];
    current.push(installation);
    bySource.set(key, current);
  }

  const groups: DriftGroup[] = [];
  for (const [key, sourceInstallations] of bySource.entries()) {
    const contentHashes = unique(
      sourceInstallations
        .map((installation) => installation.content_hash)
        .filter((value): value is string => value !== undefined)
    ).sort();

    if (contentHashes.length <= 1) {
      continue;
    }

    const [slug, canonicalSource] = splitDriftKey(key);
    groups.push({
      id: `drift:${slug}:${hashToken(canonicalSource)}`,
      slug,
      canonical_source: canonicalSource,
      content_hashes: contentHashes,
      installation_ids: sourceInstallations.map((installation) => installation.id).sort(),
      classification: "content_drift",
      reason: "Same canonical source is installed with different content hashes."
    });
  }

  return groups.sort((a, b) => a.id.localeCompare(b.id));
}

function markIdentityDrift(identities: SkillIdentity[], driftGroups: DriftGroup[]): void {
  const driftInstallationIds = new Set(driftGroups.flatMap((group) => group.installation_ids));
  for (const identity of identities) {
    if (identity.installation_ids.some((id) => driftInstallationIds.has(id))) {
      identity.drift_status = "content_drift";
    }
  }
}

function identityConfidence(installation: SkillInstallation): SkillIdentity["confidence"] {
  if (installation.source_refs.canonical && installation.content_hash) {
    return "high";
  }
  if (installation.source_refs.canonical || installation.source_refs.installed) {
    return "medium";
  }
  return "low";
}

function lowerConfidence(
  current: SkillIdentity["confidence"],
  candidate: SkillIdentity["confidence"]
): SkillIdentity["confidence"] {
  const order: SkillIdentity["confidence"][] = ["low", "medium", "high"];
  return order[Math.min(order.indexOf(current), order.indexOf(candidate))] ?? "low";
}

function mergeSourceRefs(
  target: SkillIdentity["source_refs"],
  source: SkillInstallation["source_refs"]
): void {
  for (const key of ["canonical", "installed", "upstream", "mirror", "plugin", "skill_pack", "preset"] as const) {
    const value = source[key];
    if (!value) {
      continue;
    }
    if (!target[key]) {
      target[key] = value;
    }
  }
}

function pushAlias(target: SkillAlias[], alias: SkillAlias): void {
  if (!target.some((current) => current.value === alias.value && current.source === alias.source)) {
    target.push(alias);
  }
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) {
    target.push(value);
  }
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

function hashToken(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 12);
}

function splitDriftKey(key: string): [string, string] {
  const separator = key.indexOf(":");
  return [key.slice(0, separator), key.slice(separator + 1)];
}

export function stableToken(input: string): string {
  return input.replace(/[^a-zA-Z0-9_.-]/g, "-").toLowerCase();
}
