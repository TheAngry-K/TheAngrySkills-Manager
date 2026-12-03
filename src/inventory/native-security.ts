import { promises as fs } from "node:fs";
import path from "node:path";
import type { DegradedState, NativeSecurityEvidence, SkillInstallation } from "./types.js";
import { stableToken } from "./identity-resolver.js";

export type NativeSecurityEvidenceSpec = {
  path: string;
};

type NativeSecurityEvidenceManifest = {
  evidence?: Array<{
    installation_id?: string;
    slug?: string;
    source?: string;
    evidence_id: string;
    source_provider: "npx_skills" | "fixture";
    verdict: NativeSecurityEvidence["verdict"];
    summary: string;
  }>;
};

export function normalizeNativeSecurityEvidenceSpec(rawValue: string): NativeSecurityEvidenceSpec {
  return { path: path.resolve(rawValue) };
}

export async function applyNativeSecurityEvidence(
  installations: SkillInstallation[],
  specs: NativeSecurityEvidenceSpec[]
): Promise<DegradedState[]> {
  const degraded: DegradedState[] = [];

  for (const spec of specs) {
    let raw: string;
    try {
      raw = await fs.readFile(spec.path, "utf8");
    } catch {
      degraded.push({
        id: `degraded:native-security:${stableToken(spec.path)}:missing`,
        provider: "native_security_evidence",
        status: "degraded",
        reason: `Native security evidence file is unavailable: ${spec.path}.`
      });
      continue;
    }

    let manifest: NativeSecurityEvidenceManifest;
    try {
      manifest = JSON.parse(raw) as NativeSecurityEvidenceManifest;
    } catch {
      degraded.push({
        id: `degraded:native-security:${stableToken(spec.path)}:invalid-json`,
        provider: "native_security_evidence",
        status: "degraded",
        reason: `Native security evidence file is invalid JSON: ${spec.path}.`
      });
      continue;
    }

    for (const evidence of manifest.evidence ?? []) {
      const matched = installations.filter((installation) => evidenceMatchesInstallation(evidence, installation));
      for (const installation of matched) {
        installation.native_security_evidence = {
          status: "present",
          source_provider: evidence.source_provider,
          evidence_id: evidence.evidence_id,
          verdict: evidence.verdict,
          summary: evidence.summary
        };
      }
    }
  }

  return degraded.sort((a, b) => a.id.localeCompare(b.id));
}

function evidenceMatchesInstallation(
  evidence: NonNullable<NativeSecurityEvidenceManifest["evidence"]>[number],
  installation: SkillInstallation
): boolean {
  if (evidence.installation_id && evidence.installation_id === installation.id) {
    return true;
  }
  if (evidence.slug && evidence.slug !== installation.slug) {
    return false;
  }
  if (!evidence.source) {
    return evidence.slug === installation.slug;
  }
  return installation.source_refs.canonical?.value === evidence.source
    || installation.source_refs.installed?.value === evidence.source
    || installation.source_refs.upstream?.value === evidence.source
    || installation.source_refs.mirror?.value === evidence.source;
}
