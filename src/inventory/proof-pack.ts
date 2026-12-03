import type {
  DegradedState,
  InventorySnapshot,
  ProofPack,
  SkillIdentity,
  SkillInstallation
} from "./types.js";

export function buildProofPack(snapshot: InventorySnapshot): ProofPack {
  return {
    schema_version: "theangryskills.proof.v1",
    producer: {
      name: "theangryskills-manager",
      version: snapshot.producer.version
    },
    run_policy: {
      read_only: true,
      bounded_roots_only: true,
      broad_home_scan: false,
      fixture_tests_required_before_smoke: true,
      mutation_success_claim: "not_claimed_without_observed_delta"
    },
    inventory_counts: {
      roots: snapshot.roots.length,
      agent_runtimes: snapshot.agent_runtimes.length,
      installations: snapshot.installations.length,
      identities: snapshot.identities.length,
      source_providers: snapshot.source_catalogs.length,
      mutation_plans: snapshot.mutation_plans.length,
      mutation_plan_groups: snapshot.mutation_plan_groups.length
    },
    agent_visibility_summary: snapshot.agent_runtimes.map((runtime) => ({
      runtime_id: runtime.id,
      root_ids: [...runtime.root_ids].sort(),
      visible_installations: snapshot.installations.filter((installation) => runtime.root_ids.includes(installation.root_id)).length,
      read_only: runtime.read_only
    })).sort((a, b) => a.runtime_id.localeCompare(b.runtime_id)),
    observed_facts: {
      filesystem: {
        existing_roots: snapshot.roots.filter((root) => root.exists).length,
        missing_roots: snapshot.roots.filter((root) => !root.exists).length,
        readable_roots: snapshot.roots.filter((root) => root.readable).length,
        disabled_installations: snapshot.installations.filter((installation) => installation.disabled).length,
        symlink_installations: snapshot.installations.filter((installation) => installation.is_symlink).length,
        broken_or_missing_installations: snapshot.installations.filter((installation) => (
          installation.health === "broken_symlink"
          || installation.health === "missing_skill_file"
          || installation.health === "symlink_outside_configured_root"
        )).length
      },
      native_security_evidence: {
        present: snapshot.installations.filter((installation) => installation.native_security_evidence.status === "present").length,
        not_assessed: snapshot.installations.filter((installation) => installation.native_security_evidence.status === "not_assessed").length
      },
      static_footprint: {
        total_bundle_files: sum(snapshot.installations, (installation) => installation.static_footprint.total_bundle_files),
        total_bundle_bytes: sum(snapshot.installations, (installation) => installation.static_footprint.total_bundle_bytes),
        total_skill_md_bytes: sum(snapshot.installations, (installation) => installation.static_footprint.skill_md_bytes)
      },
      static_risk: {
        none: countRisk(snapshot.installations, "none"),
        info: countRisk(snapshot.installations, "info"),
        warning: countRisk(snapshot.installations, "warning"),
        blocker: countRisk(snapshot.installations, "blocker")
      }
    },
    inferred_provenance: {
      confidence: {
        low: countConfidence(snapshot.identities, "low"),
        medium: countConfidence(snapshot.identities, "medium"),
        high: countConfidence(snapshot.identities, "high")
      },
      identities_with_source_refs: snapshot.identities.filter((identity) => Object.keys(identity.source_refs).length > 0).length,
      local_untracked_identities: snapshot.identities.filter((identity) => Object.keys(identity.source_refs).length === 0).length,
      collision_groups: snapshot.collision_groups.length,
      drift_groups: snapshot.drift_groups.length
    },
    ledger_derived_facts: {
      configured: snapshot.provenance_ledger.configured,
      summary: snapshot.provenance_ledger.summary
    },
    degraded_summary: degradedSummary(snapshot.degraded),
    projection_summary: {
      graph_available: snapshot.projections.graph.nodes.length > 0 && snapshot.projections.graph.edges.length > 0,
      graph_nodes: snapshot.projections.graph.nodes.length,
      graph_edges: snapshot.projections.graph.edges.length,
      matrix_available: snapshot.projections.matrix.rows.length > 0 && snapshot.projections.matrix.columns.length > 0,
      matrix_rows: snapshot.projections.matrix.rows.length,
      matrix_columns: snapshot.projections.matrix.columns.length
    },
    forbidden_actions_occurred: snapshot.forbidden_actions.some((action) => action.occurred) ? "yes" : "no",
    forbidden_actions: snapshot.forbidden_actions,
    proof_claims: [
      {
        claim: "Inventory smoke used configured roots only.",
        proof_level: "runtime_proven",
        evidence: "Proof pack was built from a bounded InventorySnapshot."
      },
      {
        claim: "Graph and matrix projections are available.",
        proof_level: "runtime_proven",
        evidence: "Projection node/edge and row/column counts are reported from the snapshot."
      },
      {
        claim: "Mutation execution success is not claimed by this proof pack.",
        proof_level: "implemented",
        evidence: "Proof pack run policy requires an observed delta before mutation success claims."
      }
    ]
  };
}

function countRisk(installations: SkillInstallation[], severity: "none" | "info" | "warning" | "blocker"): number {
  return installations.filter((installation) => installation.static_risk.max_severity === severity).length;
}

function countConfidence(identities: SkillIdentity[], confidence: SkillIdentity["confidence"]): number {
  return identities.filter((identity) => identity.confidence === confidence).length;
}

function degradedSummary(degraded: DegradedState[]): ProofPack["degraded_summary"] {
  const byProvider = new Map<string, string[]>();
  for (const entry of degraded) {
    const current = byProvider.get(entry.provider) ?? [];
    current.push(entry.reason);
    byProvider.set(entry.provider, current);
  }

  return Array.from(byProvider.entries())
    .map(([provider, reasons]) => ({
      provider,
      count: reasons.length,
      reasons: Array.from(new Set(reasons)).sort()
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider));
}

function sum<T>(values: T[], selector: (value: T) => number): number {
  return values.reduce((total, value) => total + selector(value), 0);
}
