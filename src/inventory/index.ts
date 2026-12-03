import { hostHome } from "../home.js";
import path from "node:path";
import { resolveIdentityModel } from "./identity-resolver.js";
import { applyNativeSecurityEvidence } from "./native-security.js";
import type { NativeSecurityEvidenceSpec } from "./native-security.js";
import { buildMutationPlanGroups, buildMutationPlans } from "./mutation-planner.js";
import { evaluateProvenanceLedger } from "./provenance-ledger.js";
import type { ProvenanceLedgerSpec } from "./provenance-ledger.js";
import { scanRoot } from "./scanner.js";
import { buildSourceRegistry } from "./source-registry.js";
import type { SourceProviderSpec } from "./source-registry.js";
import type {
  AgentRuntime,
  DegradedState,
  ForbiddenAction,
  GraphEdge,
  GraphNode,
  InventoryRootKind,
  InventorySnapshot,
  MatrixProjection,
  RootObservation,
  RootSpec,
  SkillIdentity,
  SkillInstallation,
  SourceProvider
} from "./types.js";

type MatrixRow = MatrixProjection["rows"][number];
type MatrixCell = MatrixRow["cells"][number];

export type BuildInventoryOptions = {
  roots: RootSpec[];
  sourceProviders?: SourceProviderSpec[];
  nativeSecurityEvidence?: NativeSecurityEvidenceSpec[];
  provenanceLedger?: ProvenanceLedgerSpec;
};

const runtimeLabels: Record<InventoryRootKind, string> = {
  codex: "Codex skills",
  agents_shared: "Agents shared skills",
  claude: "Claude skills",
  project: "Project-local skills",
  plugin_cache: "Plugin cache skills",
  custom: "Custom skills root"
};

const runtimeReadOnly: Record<InventoryRootKind, boolean> = {
  codex: false,
  agents_shared: false,
  claude: false,
  project: false,
  plugin_cache: true,
  custom: false
};

export function defaultRootSpecs(): RootSpec[] {
  const home = hostHome();
  return [
    normalizeRootSpec("codex", path.join(home, ".codex", "skills")),
    normalizeRootSpec("agents_shared", path.join(home, ".agents", "skills")),
    normalizeRootSpec("claude", path.join(home, ".claude", "skills"))
  ];
}

export function normalizeRootSpec(kind: InventoryRootKind, rawValue: string): RootSpec {
  const { label, value } = splitLabel(rawValue);
  const resolvedPath = path.resolve(value);
  return {
    kind,
    label: label ?? runtimeLabels[kind],
    path: resolvedPath,
    read_only: runtimeReadOnly[kind],
    scan_enabled: true,
    mutation_support: kind === "plugin_cache" ? "read_only" : "human_gate_required"
  };
}

export async function buildInventorySnapshot(options: BuildInventoryOptions): Promise<InventorySnapshot> {
  const orderedSpecs = options.roots
    .map((root, index) => ({ ...root, id: root.id ?? rootIdFor(root, index) }))
    .sort(compareRootSpecs);

  const scanResults = await Promise.all(orderedSpecs.map((root) => scanRoot(root)));
  const roots = scanResults.map((result) => result.root).sort(compareRootObservations);
  const installations = scanResults.flatMap((result) => result.installations).sort(compareInstallations);
  const nativeSecurityDegraded = await applyNativeSecurityEvidence(installations, options.nativeSecurityEvidence ?? []);
  const provenanceLedger = await evaluateProvenanceLedger(installations, options.provenanceLedger);
  const degraded = [
    ...scanResults.flatMap((result) => result.degraded),
    ...nativeSecurityDegraded,
    ...provenanceLedger.degraded
  ].sort(compareDegradedStates);
  const identityModel = resolveIdentityModel(installations);
  const identities = identityModel.identities;
  const sourceRegistry = await buildSourceRegistry(installations, options.sourceProviders ?? []);
  const agentRuntimes = deriveAgentRuntimes(roots);
  const graph = deriveGraph(
    agentRuntimes,
    roots,
    installations,
    identities,
    sourceRegistry.providers,
    identityModel.collision_groups
  );
  const matrix = deriveMatrix(agentRuntimes, roots, installations, identities, identityModel.collision_groups);
  const mutationPlans = buildMutationPlans({
    agentRuntimes,
    roots,
    installations,
    sourceProviders: sourceRegistry.providers,
    provenanceLedger: provenanceLedger.ledger,
    collisionGroups: identityModel.collision_groups,
    driftGroups: identityModel.drift_groups
  });
  const mutationPlanGroups = buildMutationPlanGroups(mutationPlans);

  return {
    schema_version: "theangryskills.inventory.v1",
    producer: {
      name: "theangryskills-manager",
      version: "0.1.0"
    },
    scan_policy: {
      bounded: true,
      configured_roots_only: true,
      package_manager_invocation: "forbidden_during_inventory",
      host_mutation: "forbidden_during_inventory"
    },
    agent_runtimes: agentRuntimes,
    roots,
    installations,
    identities,
    collision_groups: identityModel.collision_groups,
    drift_groups: identityModel.drift_groups,
    provenance_ledger: provenanceLedger.ledger,
    source_catalogs: sourceRegistry.providers,
    mutation_plans: mutationPlans,
    mutation_plan_groups: mutationPlanGroups,
    projections: {
      graph,
      matrix
    },
    degraded: [...degraded, ...sourceRegistry.degraded].sort(compareDegradedStates),
    forbidden_actions: forbiddenActions()
  };
}

function splitLabel(rawValue: string): { label?: string; value: string } {
  const firstEquals = rawValue.indexOf("=");
  if (firstEquals <= 0) {
    return { value: rawValue };
  }
  return {
    label: rawValue.slice(0, firstEquals),
    value: rawValue.slice(firstEquals + 1)
  };
}

function rootIdFor(root: RootSpec, index: number): string {
  return `root:${root.kind}:${index}:${stablePathToken(root.path)}`;
}

function stablePathToken(input: string): string {
  return input
    .split(path.sep)
    .filter(Boolean)
    .slice(-3)
    .join("-")
    .replace(/[^a-zA-Z0-9_.-]/g, "-")
    .toLowerCase();
}

function deriveAgentRuntimes(roots: RootObservation[]): AgentRuntime[] {
  const byKind = new Map<InventoryRootKind, RootObservation[]>();
  for (const root of roots) {
    const current = byKind.get(root.kind) ?? [];
    current.push(root);
    byKind.set(root.kind, current);
  }

  return Array.from(byKind.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, kindRoots]) => ({
      id: `runtime:${kind}`,
      kind,
      label: runtimeLabels[kind],
      root_ids: kindRoots.map((root) => root.id).sort(),
      read_only: kindRoots.every((root) => root.read_only),
      mutation_support: kindRoots.every((root) => root.mutation_support === "read_only")
        ? "read_only"
        : "human_gate_required"
    }));
}

function deriveGraph(
  runtimes: AgentRuntime[],
  roots: RootObservation[],
  installations: SkillInstallation[],
  identities: SkillIdentity[],
  sourceProviders: SourceProvider[],
  collisionGroups: ReturnType<typeof resolveIdentityModel>["collision_groups"]
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [
    {
      id: "machine:local",
      kind: "machine" as const,
      label: "Local machine"
    },
    ...runtimes.map((runtime) => ({
      id: runtime.id,
      kind: "agent_runtime" as const,
      label: runtime.label,
      attributes: {
        read_only: runtime.read_only
      }
    })),
    ...roots.map((root) => ({
      id: root.id,
      kind: "root" as const,
      label: root.label,
      attributes: {
        read_only: root.read_only,
        mutation_support: root.mutation_support
      }
    })),
    ...roots
      .filter((root) => root.read_only)
      .map((root) => ({
        id: `read-only-boundary:${root.id}`,
        kind: "read_only_boundary" as const,
        label: `${root.label} read-only boundary`
      })),
    ...sourceProviders.map((provider) => ({
      id: `source-provider:${provider.id}`,
      kind: "source_provider" as const,
      label: provider.label,
      attributes: {
        status: provider.status,
        data_only: provider.data_only,
        mutation_support: provider.mutation_support
      }
    })),
    ...sourceProviders.flatMap((provider) => provider.candidates.map((candidate) => ({
      id: candidate.id,
      kind: "source_candidate" as const,
      label: candidate.slug,
      attributes: {
        provider_id: provider.id,
        installed_state: candidate.installed_state,
        trust_label: candidate.trust_label
      }
    }))),
    ...installations.map((installation) => ({
      id: installation.id,
      kind: "skill_installation" as const,
      label: installation.slug,
      attributes: {
        health: installation.health,
        risk: installation.static_risk.max_severity
      }
    })),
    ...identities.map((identity) => ({
      id: identity.id,
      kind: "skill_identity" as const,
      label: identity.slug,
      attributes: {
        confidence: identity.confidence,
        drift_status: identity.drift_status
      }
    })),
    ...collisionGroups.map((group) => ({
      id: group.id,
      kind: "collision_group" as const,
      label: group.slug,
      attributes: {
        severity: group.severity
      }
    })),
    ...installations
      .filter((installation) => installation.static_risk.max_severity !== "none")
      .map((installation) => ({
        id: `risk:${installation.id}`,
        kind: "risk_marker" as const,
        label: `${installation.slug} ${installation.static_risk.max_severity}`,
        attributes: {
          severity: installation.static_risk.max_severity,
          advisory_only: installation.static_risk.advisory_only
        }
    }))
  ].sort((a, b) => a.id.localeCompare(b.id));

  const identityByInstallation = new Map<string, string>();
  for (const identity of identities) {
    for (const installationId of identity.installation_ids) {
      identityByInstallation.set(installationId, identity.id);
    }
  }

  const machineEdges: GraphEdge[] = runtimes.map((runtime) => ({
      from: "machine:local",
      to: runtime.id,
      kind: "machine_has_runtime" as const
    }));
  const runtimeEdges: GraphEdge[] = runtimes.flatMap((runtime) => runtime.root_ids.map((rootId) => ({
      from: runtime.id,
      to: rootId,
      kind: "runtime_sees_root" as const
    })));
  const rootEdges: GraphEdge[] = installations.map((installation) => ({
      from: installation.root_id,
      to: installation.id,
      kind: "root_contains_installation" as const
    }));
  const readOnlyEdges: GraphEdge[] = roots
    .filter((root) => root.read_only)
    .map((root) => ({
      from: root.id,
      to: `read-only-boundary:${root.id}`,
      kind: "root_has_read_only_boundary" as const
    }));
  const providerEdges: GraphEdge[] = sourceProviders.flatMap((provider) => provider.candidates.map((candidate) => ({
      from: `source-provider:${provider.id}`,
      to: candidate.id,
      kind: "provider_has_candidate" as const
    })));
  const candidateEdges: GraphEdge[] = sourceProviders.flatMap((provider) => provider.candidates.flatMap((candidate) => candidate.linked_installation_ids.map((installationId) => ({
      from: candidate.id,
      to: installationId,
      kind: "candidate_matches_installation" as const
    }))));
  const collisionEdges: GraphEdge[] = collisionGroups.flatMap((group) => group.installation_ids.map((installationId) => ({
      from: group.id,
      to: installationId,
      kind: "collision_marks_installation" as const
    })));
  const riskEdges: GraphEdge[] = installations
    .filter((installation) => installation.static_risk.max_severity !== "none")
    .map((installation) => ({
      from: installation.id,
      to: `risk:${installation.id}`,
      kind: "installation_has_risk_marker" as const
    }));
  const identityEdges: GraphEdge[] = [];
  for (const installation of installations) {
    const identityId = identityByInstallation.get(installation.id);
    if (identityId) {
      identityEdges.push({
        from: installation.id,
        to: identityId,
        kind: "installation_resolves_to_identity"
      });
    }
  }

  const edges: GraphEdge[] = [
    ...machineEdges,
    ...runtimeEdges,
    ...rootEdges,
    ...readOnlyEdges,
    ...providerEdges,
    ...candidateEdges,
    ...collisionEdges,
    ...riskEdges,
    ...identityEdges
  ]
    .sort((a, b) => `${a.from}:${a.to}:${a.kind}`.localeCompare(`${b.from}:${b.to}:${b.kind}`));

  return { nodes, edges };
}

function deriveMatrix(
  runtimes: AgentRuntime[],
  roots: RootObservation[],
  installations: SkillInstallation[],
  identities: SkillIdentity[],
  collisionGroups: ReturnType<typeof resolveIdentityModel>["collision_groups"]
): MatrixProjection {
  const runtimeByRoot = new Map<string, string>();
  for (const runtime of runtimes) {
    for (const rootId of runtime.root_ids) {
      runtimeByRoot.set(rootId, runtime.id);
    }
  }

  const rootById = new Map(roots.map((root) => [root.id, root]));
  const installationsByIdentity = new Map<string, SkillInstallation[]>();
  for (const identity of identities) {
    installationsByIdentity.set(
      identity.id,
      identity.installation_ids
        .map((id) => installations.find((installation) => installation.id === id))
        .filter((installation): installation is SkillInstallation => installation !== undefined)
        .sort(compareInstallations)
    );
  }
  const collisionIdsByInstallation = new Map<string, string[]>();
  for (const group of collisionGroups) {
    for (const installationId of group.installation_ids) {
      const current = collisionIdsByInstallation.get(installationId) ?? [];
      current.push(group.id);
      collisionIdsByInstallation.set(installationId, current);
    }
  }

  return {
    columns: runtimes.map((runtime) => ({
      id: runtime.id,
      runtime_id: runtime.id,
      label: runtime.label,
      kind: runtime.kind,
      read_only: runtime.read_only
    })).sort((a, b) => a.id.localeCompare(b.id)),
    rows: identities.map((identity): MatrixRow => {
      const identityInstallations = installationsByIdentity.get(identity.id) ?? [];
      const collisionGroupIds = unique(identityInstallations.flatMap((installation) => collisionIdsByInstallation.get(installation.id) ?? [])).sort();
      const cells: MatrixCell[] = runtimes.flatMap((runtime): MatrixCell[] => {
        const runtimeInstallations = identityInstallations.filter((installation) => runtimeByRoot.get(installation.root_id) === runtime.id);
        if (runtimeInstallations.length === 0) {
          return [{
            runtime_id: runtime.id,
            state: "absent",
            read_only: runtime.read_only
          }];
        }
        return runtimeInstallations.map((installation): MatrixCell => {
          const root = rootById.get(installation.root_id);
          const installationCollisionIds = collisionIdsByInstallation.get(installation.id) ?? [];
          return {
            runtime_id: runtime.id,
            root_id: installation.root_id,
            installation_id: installation.id,
            path: installation.path,
            state: matrixStateFor(installation, root, installationCollisionIds, identity),
            health: installation.health,
            read_only: root?.read_only ?? runtime.read_only,
            collision_group_ids: installationCollisionIds.sort()
          };
        });
      });
      return {
        skill_identity_id: identity.id,
        slug: identity.slug,
        display_names: identity.display_names,
        collision_group_ids: collisionGroupIds,
        drift_status: identity.drift_status,
        risk_level: maxRisk(identityInstallations),
        cells
      };
    }).sort((a, b) => `${a.slug}:${a.skill_identity_id}`.localeCompare(`${b.slug}:${b.skill_identity_id}`))
  };
}

function matrixStateFor(
  installation: SkillInstallation,
  root: RootObservation | undefined,
  collisionGroupIds: string[],
  identity: SkillIdentity
): MatrixCell["state"] {
  if (installation.health === "missing_skill_file") {
    return "missing";
  }
  if (installation.health === "disabled") {
    return "disabled";
  }
  if (collisionGroupIds.length > 0) {
    return "collision";
  }
  if (identity.drift_status === "content_drift") {
    return "modified";
  }
  if (installation.is_symlink) {
    return "symlink";
  }
  if (root?.kind === "plugin_cache") {
    return "plugin";
  }
  if (root?.kind === "project") {
    return "project";
  }
  if (root?.kind === "agents_shared") {
    return "inherited_shared";
  }
  return "direct";
}

function maxRisk(installations: SkillInstallation[]): MatrixRow["risk_level"] {
  const severities = installations.map((installation) => installation.static_risk.max_severity);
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

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

function forbiddenActions(): ForbiddenAction[] {
  return [
    {
      id: "host_mutation",
      occurred: false,
      policy: "Inventory never writes to skill roots."
    },
    {
      id: "package_manager_invocation",
      occurred: false,
      policy: "Inventory never calls npm, npx, pip, brew, or other package managers."
    },
    {
      id: "global_install",
      occurred: false,
      policy: "No global dependency installation is part of inventory."
    },
    {
      id: "telemetry",
      occurred: false,
      policy: "MVP inventory has no telemetry path."
    },
    {
      id: "hooks_or_daemon",
      occurred: false,
      policy: "MVP inventory has no hook, daemon, PTY, shell server, or local mutation API."
    }
  ];
}

function compareRootSpecs(a: RootSpec, b: RootSpec): number {
  return `${a.kind}:${a.path}`.localeCompare(`${b.kind}:${b.path}`);
}

function compareRootObservations(a: RootObservation, b: RootObservation): number {
  return `${a.kind}:${a.path}`.localeCompare(`${b.kind}:${b.path}`);
}

function compareInstallations(a: SkillInstallation, b: SkillInstallation): number {
  return `${a.slug}:${a.root_id}:${a.path}`.localeCompare(`${b.slug}:${b.root_id}:${b.path}`);
}

function compareDegradedStates(a: DegradedState, b: DegradedState): number {
  return a.id.localeCompare(b.id);
}
