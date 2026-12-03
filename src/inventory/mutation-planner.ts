import path from "node:path";
import type {
  AgentRuntime,
  CollisionGroup,
  DriftGroup,
  MutationPlan,
  MutationPlanGroup,
  MutationPlanGate,
  ProvenanceLedgerSnapshot,
  RootObservation,
  ScannerSignal,
  SkillInstallation,
  SourceCandidate,
  SourceProvider
} from "./types.js";
import { stableToken } from "./identity-resolver.js";

export type MutationPlannerInput = {
  agentRuntimes: AgentRuntime[];
  roots: RootObservation[];
  installations: SkillInstallation[];
  sourceProviders: SourceProvider[];
  provenanceLedger: ProvenanceLedgerSnapshot;
  collisionGroups: CollisionGroup[];
  driftGroups: DriftGroup[];
};

type PlanTarget = {
  root: RootObservation;
  runtime: AgentRuntime;
};

type RiskLevel = "none" | ScannerSignal["severity"];

type MutationPlanDraft = Omit<
  MutationPlan,
  "execution_mode" | "default_authority" | "direct_filesystem_fallback" | "archive_fallback" | "compatibility_notes" | "forbidden_actions"
> & {
  compatibility_notes?: string[];
};

export function buildMutationPlans(input: MutationPlannerInput): MutationPlan[] {
  const rootById = new Map(input.roots.map((root) => [root.id, root]));
  const runtimeByRoot = runtimeMap(input.agentRuntimes);
  const defaultTarget = defaultMutableTarget(input.roots, input.agentRuntimes);
  const plans: MutationPlan[] = [];

  if (defaultTarget) {
    for (const provider of input.sourceProviders) {
      for (const candidate of provider.candidates.filter((item) => item.installed_state === "candidate_only")) {
        plans.push(installPlan(candidate, provider, defaultTarget, input.provenanceLedger));
      }
    }
  }

  for (const drift of input.driftGroups) {
    const installations = installationsFor(drift.installation_ids, input.installations);
    const target = targetForInstallation(installations[0], rootById, runtimeByRoot);
    if (target) {
      plans.push(updatePlan(drift, installations, target, input.provenanceLedger, input.collisionGroups));
    }
  }

  for (const collision of input.collisionGroups) {
    const installations = installationsFor(collision.installation_ids, input.installations);
    const target = targetForInstallation(installations[0], rootById, runtimeByRoot);
    if (target) {
      plans.push(collisionBlockedUpdatePlan(collision, installations, target, input.provenanceLedger));
    }
  }

  for (const installation of input.installations.filter(hasSecuritySurface).sort(compareInstallations)) {
    const target = targetForInstallation(installation, rootById, runtimeByRoot);
    if (target) {
      plans.push(removePlan(installation, target, input.provenanceLedger, input.collisionGroups));
    }
  }

  const disableCandidate = input.installations
    .filter((installation) => installation.health === "ok")
    .filter((installation) => !hasSecuritySurface(installation))
    .filter((installation) => !installationIsInCollision(installation.id, input.collisionGroups))
    .sort(compareInstallations)[0];
  const disableTarget = targetForInstallation(disableCandidate, rootById, runtimeByRoot);
  if (disableCandidate && disableTarget) {
    plans.push(togglePlan("disable", disableCandidate, disableTarget, input.provenanceLedger, input.collisionGroups));
  }

  for (const installation of input.installations.filter((item) => item.health === "disabled").sort(compareInstallations)) {
    const target = targetForInstallation(installation, rootById, runtimeByRoot);
    if (target) {
      plans.push(togglePlan("enable", installation, target, input.provenanceLedger, input.collisionGroups));
    }
  }

  return plans.sort((a, b) => a.id.localeCompare(b.id));
}

export function buildMutationPlanGroups(plans: MutationPlan[]): MutationPlanGroup[] {
  const groupedPlans = plans
    .filter((plan) => plan.action === "disable" || plan.action === "enable" || plan.action === "remove")
    .sort((a, b) => a.id.localeCompare(b.id));

  if (groupedPlans.length === 0) {
    return [];
  }

  const affectedFiles = groupedPlans.flatMap((plan) => plan.affected_files.map((file) => ({
    plan_id: plan.id,
    path: file.path,
    operation: file.operation
  })));

  return [{
    id: "mutation-plan-group:bulk-disable-remove-preview",
    label: "Bulk disable/remove preview",
    kind: "bulk_preview",
    status: groupedPlans.some((plan) => plan.status === "blocked") ? "blocked" : "preview",
    execution_mode: "preview_only",
    plan_ids: groupedPlans.map((plan) => plan.id),
    affected_skills: unique(groupedPlans.map(skillSlugForPlan)).sort(),
    affected_agents: unique(groupedPlans.map((plan) => plan.target.agent_runtime_id)).sort(),
    affected_files: affectedFiles.sort((a, b) => `${a.plan_id}:${a.path}:${a.operation}`.localeCompare(`${b.plan_id}:${b.path}:${b.operation}`)),
    rollback_archive_paths: unique(groupedPlans.flatMap((plan) => plan.rollback.archive_path ? [plan.rollback.archive_path] : [])).sort(),
    unresolved_human_approvals: unique(groupedPlans.flatMap((plan) => plan.required_gates)).sort(),
    archive_fallback: {
      available: groupedPlans.some((plan) => plan.archive_fallback.available),
      enabled_by_default: false,
      requires_human_gate: true,
      direct_delete_rejected: true
    },
    compatibility_notes: unique([
      "Bulk preview groups individual plans; it does not execute destructive changes.",
      "SKILL.md.disabled compatibility must be confirmed per target agent before apply.",
      ...groupedPlans.flatMap((plan) => plan.compatibility_notes)
    ]).sort(),
    forbidden_actions: [
      {
        id: "auto_execute",
        occurred: false,
        policy: "Bulk preview is grouped JSON only and never executes mutations."
      },
      {
        id: "bulk_direct_delete",
        occurred: false,
        policy: "Bulk direct delete is rejected; archive or Trash fallback requires explicit approval."
      },
      {
        id: "hidden_prompt_automation",
        occurred: false,
        policy: "Bulk preview does not answer prompts or pass hidden automation flags."
      }
    ]
  }];
}

function installPlan(
  candidate: SourceCandidate,
  provider: SourceProvider,
  target: PlanTarget,
  provenanceLedger: ProvenanceLedgerSnapshot
): MutationPlan {
  const targetPath = path.join(target.root.path, candidate.slug);
  const archivePath = archivePathFor(target.root, "install", candidate.slug);
  return basePlan({
    id: `mutation-plan:install:${candidate.slug}:${stableToken(candidate.id)}:${stableToken(target.root.id)}`,
    action: "install",
    status: target.root.read_only ? "blocked" : "preview",
    target: targetShape(target),
    source: {
      provider_id: provider.id,
      candidate_id: candidate.id,
      source_ref: candidate.source_ref,
      trust_label: candidate.trust_label,
      data_only: true
    },
    current_state: {
      state: "not_installed",
      installation_ids: [],
      content_hashes: []
    },
    desired_state: {
      state: "installed",
      path: targetPath,
      source_ref: candidate.source_ref
    },
    commands: [interactiveNpxCommand("Open npx skills and select install settings for this candidate.")],
    affected_files: candidateFiles(candidate, targetPath, "create"),
    rollback: {
      available: true,
      archive_path: archivePath,
      instructions: [
        "If the interactive install is accepted and then reverted, archive the created folder before removal.",
        "Rescan after rollback and compare observed install delta."
      ]
    },
    provenance: provenanceFor(candidate.slug, [], provenanceLedger),
    collision_boundary: noCollisionBoundary(),
    security_review: {
      required: false,
      max_severity: "none",
      evidence_ids: []
    },
    required_gates: humanGates(target.root)
  });
}

function updatePlan(
  drift: DriftGroup,
  installations: SkillInstallation[],
  target: PlanTarget,
  provenanceLedger: ProvenanceLedgerSnapshot,
  collisionGroups: CollisionGroup[]
): MutationPlan {
  const installationIds = installations.map((installation) => installation.id).sort();
  const collisionBoundary = collisionForInstallations(installationIds, collisionGroups);
  const primary = installations[0];
  return basePlan({
    id: `mutation-plan:update:${drift.slug}:${stableToken(drift.id)}`,
    action: "update",
    status: target.root.read_only || collisionBoundary.crosses_boundary ? "blocked" : "preview",
    target: targetShape(target),
    source: {
      installation_id: primary?.id,
      source_ref: primary?.source_refs.canonical,
      data_only: true
    },
    current_state: {
      state: "drifted",
      installation_ids: installationIds,
      health: primary?.health,
      content_hashes: drift.content_hashes
    },
    desired_state: {
      state: "updated",
      path: primary?.path ?? path.join(target.root.path, drift.slug),
      source_ref: primary?.source_refs.canonical
    },
    commands: [interactiveNpxCommand("Open npx skills and select update settings; do not pass prompt automation flags.")],
    affected_files: [
      archiveFile(target.root, "update", drift.slug),
      {
        path: primary?.path ?? path.join(target.root.path, drift.slug),
        operation: "update",
        required: true
      }
    ],
    rollback: rollbackFor(target.root, "update", drift.slug),
    provenance: provenanceFor(drift.slug, installationIds, provenanceLedger),
    collision_boundary: collisionBoundary,
    security_review: securityReviewFor(installations, new Map([[target.root.id, target.root]])),
    required_gates: gatesFor(target.root, collisionBoundary, securityReviewFor(installations, new Map([[target.root.id, target.root]])))
  });
}

function collisionBlockedUpdatePlan(
  collision: CollisionGroup,
  installations: SkillInstallation[],
  target: PlanTarget,
  provenanceLedger: ProvenanceLedgerSnapshot
): MutationPlan {
  const primary = installations[0];
  const installationIds = installations.map((installation) => installation.id).sort();
  const collisionBoundary = {
    crosses_boundary: true,
    group_ids: [collision.id],
    requires_human_review: true,
    reason: collision.reason
  };
  const securityReview = securityReviewFor(installations, new Map([[target.root.id, target.root]]));
  return basePlan({
    id: `mutation-plan:update-collision:${collision.slug}:${stableToken(collision.id)}`,
    action: "update",
    status: "blocked",
    target: targetShape(target),
    source: {
      installation_id: primary?.id,
      source_ref: primary?.source_refs.canonical,
      data_only: true
    },
    current_state: {
      state: "collision",
      installation_ids: installationIds,
      health: primary?.health,
      content_hashes: unique(installations.flatMap((installation) => installation.content_hash ? [installation.content_hash] : []))
    },
    desired_state: {
      state: "updated",
      path: primary?.path ?? path.join(target.root.path, collision.slug),
      source_ref: primary?.source_refs.canonical
    },
    commands: [interactiveNpxCommand("Do not update across this slug until the operator resolves the collision boundary.")],
    affected_files: installations.map((installation) => ({
      path: installation.path,
      operation: "inspect" as const,
      required: true
    })),
    rollback: {
      available: false,
      instructions: [
        "No rollback path is valid until the collision is resolved and a single intended source is selected."
      ]
    },
    provenance: provenanceFor(collision.slug, installationIds, provenanceLedger),
    collision_boundary: collisionBoundary,
    security_review: securityReview,
    required_gates: gatesFor(target.root, collisionBoundary, securityReview)
  });
}

function removePlan(
  installation: SkillInstallation,
  target: PlanTarget,
  provenanceLedger: ProvenanceLedgerSnapshot,
  collisionGroups: CollisionGroup[]
): MutationPlan {
  const collisionBoundary = collisionForInstallations([installation.id], collisionGroups);
  const securityReview = securityReviewFor([installation], new Map([[target.root.id, target.root]]));
  return basePlan({
    id: `mutation-plan:remove:${installation.slug}:${stableToken(installation.id)}`,
    action: "remove",
    status: target.root.read_only || collisionBoundary.crosses_boundary ? "blocked" : "preview",
    target: targetShape(target),
    source: {
      installation_id: installation.id,
      source_ref: installation.source_refs.canonical,
      data_only: true
    },
    current_state: {
      state: securityReview.required ? "risky" : "installed",
      installation_ids: [installation.id],
      health: installation.health,
      content_hashes: installation.content_hash ? [installation.content_hash] : []
    },
    desired_state: {
      state: "removed",
      path: installation.path,
      source_ref: installation.source_refs.canonical
    },
    commands: [interactiveNpxCommand("Open npx skills and select remove settings; no direct delete is the default path.")],
    affected_files: [
      archiveFile(target.root, "remove", installation.slug),
      {
        path: installation.path,
        operation: "remove",
        required: true
      }
    ],
    rollback: rollbackFor(target.root, "remove", installation.slug),
    provenance: provenanceFor(installation.slug, [installation.id], provenanceLedger),
    collision_boundary: collisionBoundary,
    security_review: securityReview,
    required_gates: gatesFor(target.root, collisionBoundary, securityReview),
    compatibility_notes: [
      "Remove is CLI-first through interactive npx skills when possible.",
      "Archive or Trash fallback is planned only; direct delete is rejected without explicit advanced approval."
    ]
  });
}

const toggleLiterals = {
  disable: {
    from: "installed",
    to: "disabled",
    command: "Open npx skills and select disable settings if supported.",
    desiredPath: (installationPath: string) => `${installationPath}.disabled`,
    notes: [
      "Disable is represented as a rename to a .disabled path.",
      "Agent-visible disabled-state behavior must be confirmed by rescan for each target agent."
    ]
  },
  enable: {
    from: "disabled",
    to: "enabled",
    command: "Open npx skills and select enable settings if supported.",
    desiredPath: (installationPath: string) => installationPath.replace(/\.disabled$/, ""),
    notes: [
      "Enable is represented as the inverse .disabled rename.",
      "Agent-visible enabled-state behavior must be confirmed by rescan for each target agent."
    ]
  }
} as const;

function togglePlan(
  action: keyof typeof toggleLiterals,
  installation: SkillInstallation,
  target: PlanTarget,
  provenanceLedger: ProvenanceLedgerSnapshot,
  collisionGroups: CollisionGroup[]
): MutationPlan {
  const literals = toggleLiterals[action];
  const collisionBoundary = collisionForInstallations([installation.id], collisionGroups);
  const securityReview = securityReviewFor([installation], new Map([[target.root.id, target.root]]));
  const desiredPath = literals.desiredPath(installation.path);
  return basePlan({
    id: `mutation-plan:${action}:${installation.slug}:${stableToken(installation.id)}`,
    action,
    status: target.root.read_only || collisionBoundary.crosses_boundary ? "blocked" : "preview",
    target: targetShape(target),
    source: {
      installation_id: installation.id,
      source_ref: installation.source_refs.canonical,
      data_only: true
    },
    current_state: {
      state: literals.from,
      installation_ids: [installation.id],
      health: installation.health,
      content_hashes: installation.content_hash ? [installation.content_hash] : []
    },
    desired_state: {
      state: literals.to,
      path: desiredPath,
      source_ref: installation.source_refs.canonical
    },
    commands: [interactiveNpxCommand(literals.command)],
    affected_files: [
      {
        path: installation.path,
        operation: "rename",
        required: true
      },
      {
        path: desiredPath,
        operation: "rename",
        required: true
      }
    ],
    rollback: {
      available: true,
      instructions: [
        "Rollback is the inverse rename after explicit operator approval and a rescan."
      ]
    },
    provenance: provenanceFor(installation.slug, [installation.id], provenanceLedger),
    collision_boundary: collisionBoundary,
    security_review: securityReview,
    required_gates: gatesFor(target.root, collisionBoundary, securityReview, true),
    compatibility_notes: [...literals.notes]
  }, true);
}

function basePlan(
  plan: MutationPlanDraft,
  directFilesystemFallbackAvailable = false
): MutationPlan {
  return {
    ...plan,
    execution_mode: "preview_only",
    default_authority: "interactive_npx_handoff",
    direct_filesystem_fallback: {
      available: directFilesystemFallbackAvailable,
      enabled_by_default: false,
      requires_human_gate: true,
      reason: directFilesystemFallbackAvailable
        ? "Only exposed as an explicit fallback for local rename-style actions when the operator approves it."
        : "Normal mutation authority stays with the interactive npx skills handoff."
    },
    archive_fallback: archiveFallbackFor(plan.rollback),
    compatibility_notes: plan.compatibility_notes ?? [],
    forbidden_actions: [
      {
        id: "auto_execute",
        occurred: false,
        policy: "The planner emits preview JSON only and never executes a mutation."
      },
      {
        id: "hidden_prompt_automation",
        occurred: false,
        policy: "The planner does not pass -y, --all, expect scripts, PTY automation, or prompt answers."
      },
      {
        id: "direct_filesystem_default",
        occurred: false,
        policy: "Direct filesystem mutation is never the default authority."
      },
      {
        id: "direct_delete",
        occurred: false,
        policy: "Direct delete is rejected unless an explicit advanced archive/Trash fallback gate is approved."
      },
      {
        id: "broad_scan",
        occurred: false,
        policy: "Plans are derived only from the bounded inventory snapshot."
      }
    ]
  };
}

function archiveFallbackFor(rollback: MutationPlan["rollback"]): MutationPlan["archive_fallback"] {
  return {
    available: rollback.available && rollback.archive_path !== undefined,
    enabled_by_default: false,
    requires_human_gate: true,
    archive_path: rollback.archive_path,
    trash_supported: "planned_not_executed",
    direct_delete_rejected: true
  };
}

function runtimeMap(runtimes: AgentRuntime[]): Map<string, AgentRuntime> {
  const byRoot = new Map<string, AgentRuntime>();
  for (const runtime of runtimes) {
    for (const rootId of runtime.root_ids) {
      byRoot.set(rootId, runtime);
    }
  }
  return byRoot;
}

function defaultMutableTarget(roots: RootObservation[], runtimes: AgentRuntime[]): PlanTarget | undefined {
  const runtimeByRoot = runtimeMap(runtimes);
  const root = roots
    .filter((candidate) => candidate.exists && candidate.readable)
    .filter((candidate) => !candidate.read_only)
    .filter((candidate) => candidate.mutation_support === "human_gate_required")
    .sort((a, b) => rootPreference(a) - rootPreference(b) || a.path.localeCompare(b.path))[0];
  const runtime = root ? runtimeByRoot.get(root.id) : undefined;
  return root && runtime ? { root, runtime } : undefined;
}

function targetForInstallation(
  installation: SkillInstallation | undefined,
  rootById: Map<string, RootObservation>,
  runtimeByRoot: Map<string, AgentRuntime>
): PlanTarget | undefined {
  if (!installation) {
    return undefined;
  }
  const root = rootById.get(installation.root_id);
  const runtime = root ? runtimeByRoot.get(root.id) : undefined;
  return root && runtime ? { root, runtime } : undefined;
}

function interactiveNpxCommand(label: string): MutationPlan["commands"][number] {
  return {
    label,
    argv: ["npx", "skills"],
    human_runs: true,
    hidden_prompt_automation: false,
    executes_in_inventory: false,
    implicit_package_download: "forbidden_without_operator_gate"
  };
}

function targetShape(target: PlanTarget): MutationPlan["target"] {
  return {
    agent_runtime_id: target.runtime.id,
    root_id: target.root.id,
    root_kind: target.root.kind,
    path: target.root.path,
    read_only: target.root.read_only,
    mutation_support: target.root.mutation_support
  };
}

function candidateFiles(
  candidate: SourceCandidate,
  targetPath: string,
  operation: "create" | "update"
): MutationPlan["affected_files"] {
  const files = candidate.manifest_files.length > 0 ? candidate.manifest_files : ["SKILL.md"];
  return files.map((file) => ({
    path: path.join(targetPath, file),
    operation,
    required: true
  }));
}

function rollbackFor(root: RootObservation, action: string, slug: string): MutationPlan["rollback"] {
  return {
    available: true,
    archive_path: archivePathFor(root, action, slug),
    instructions: [
      "Archive the current installation before accepting the mutation.",
      "Rollback must be followed by a bounded rescan and observed delta comparison."
    ]
  };
}

function archiveFile(root: RootObservation, action: string, slug: string): MutationPlan["affected_files"][number] {
  return {
    path: archivePathFor(root, action, slug),
    operation: "archive",
    required: true
  };
}

function archivePathFor(root: RootObservation, action: string, slug: string): string {
  return path.join(root.path, ".theangryskills-manager", "planned-archives", `${stableToken(`${action}:${slug}`)}.tar`);
}

function provenanceFor(
  slug: string,
  installationIds: string[],
  ledger: ProvenanceLedgerSnapshot
): MutationPlan["provenance"] {
  if (!ledger.configured) {
    return {
      status: "not_configured",
      ledger_entry_ids: [],
      scan_truth: "authoritative"
    };
  }

  const installationIdSet = new Set(installationIds);
  const entries = ledger.entries.filter((entry) => (
    entry.selector.slug === slug
    || (entry.selector.installation_id ? installationIdSet.has(entry.selector.installation_id) : false)
    || entry.linked_installation_ids.some((id) => installationIdSet.has(id))
  ));

  if (entries.length === 0) {
    return {
      status: "not_recorded",
      ledger_entry_ids: [],
      scan_truth: "authoritative"
    };
  }

  return {
    status: strongestProvenanceStatus(entries.map((entry) => entry.status)),
    ledger_entry_ids: entries.map((entry) => entry.id).sort(),
    scan_truth: "authoritative"
  };
}

function strongestProvenanceStatus(statuses: ProvenanceLedgerSnapshot["entries"][number]["status"][]): MutationPlan["provenance"]["status"] {
  for (const status of ["stale", "ambiguous", "unresolved", "resolved"] as const) {
    if (statuses.includes(status)) {
      return status;
    }
  }
  return "not_recorded";
}

function noCollisionBoundary(): MutationPlan["collision_boundary"] {
  return {
    crosses_boundary: false,
    group_ids: [],
    requires_human_review: false
  };
}

function collisionForInstallations(
  installationIds: string[],
  collisionGroups: CollisionGroup[]
): MutationPlan["collision_boundary"] {
  const installationIdSet = new Set(installationIds);
  const groups = collisionGroups.filter((group) => (
    group.installation_ids.some((installationId) => installationIdSet.has(installationId))
  ));
  if (groups.length === 0) {
    return noCollisionBoundary();
  }

  return {
    crosses_boundary: true,
    group_ids: groups.map((group) => group.id).sort(),
    requires_human_review: true,
    reason: groups.map((group) => group.reason).sort().join(" ")
  };
}

function securityReviewFor(
  installations: SkillInstallation[],
  rootById: Map<string, RootObservation>
): MutationPlan["security_review"] {
  const evidenceIds = unique(installations.flatMap((installation) => installation.static_risk.evidence.map((evidence) => evidence.id))).sort();
  const pluginSurface = installations.some((installation) => {
    const root = rootById.get(installation.root_id);
    return Boolean(installation.source_refs.plugin) || root?.kind === "plugin_cache";
  });
  const maxSeverity = maxRisk(installations);
  const nativeSecurityStatus = installations.some((installation) => installation.native_security_evidence.status === "not_assessed")
    ? "not_assessed"
    : installations[0]?.native_security_evidence.status;
  const required = maxSeverity !== "none" || pluginSurface;
  return {
    required,
    max_severity: maxSeverity,
    evidence_ids: evidenceIds,
    native_security_status: nativeSecurityStatus,
    reason: required
      ? "Scripts, hooks, MCP/plugin, package-manager, executable, or plugin-cache surfaces require explicit review before mutation."
      : undefined
  };
}

function gatesFor(
  root: RootObservation,
  collisionBoundary: MutationPlan["collision_boundary"],
  securityReview: MutationPlan["security_review"],
  directFilesystemFallback = false
): MutationPlanGate[] {
  const gates = humanGates(root);
  if (collisionBoundary.requires_human_review) {
    gates.push("collision_boundary_review");
  }
  if (securityReview.required) {
    gates.push("security_surface_review");
  }
  if (directFilesystemFallback) {
    gates.push("direct_filesystem_fallback_approval");
  }
  return unique(gates).sort();
}

function humanGates(root: RootObservation): MutationPlanGate[] {
  const gates: MutationPlanGate[] = ["human_confirmation"];
  if (root.read_only || root.mutation_support === "read_only") {
    gates.push("read_only_root_block");
  }
  return gates;
}

function installationsFor(ids: string[], installations: SkillInstallation[]): SkillInstallation[] {
  const byId = new Map(installations.map((installation) => [installation.id, installation]));
  return ids
    .map((id) => byId.get(id))
    .filter((installation): installation is SkillInstallation => installation !== undefined)
    .sort(compareInstallations);
}

function hasSecuritySurface(installation: SkillInstallation): boolean {
  return installation.static_risk.max_severity !== "none"
    || Boolean(installation.source_refs.plugin);
}

function installationIsInCollision(installationId: string, collisionGroups: CollisionGroup[]): boolean {
  return collisionGroups.some((group) => group.installation_ids.includes(installationId));
}

function maxRisk(installations: SkillInstallation[]): RiskLevel {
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

function rootPreference(root: RootObservation): number {
  const order: RootObservation["kind"][] = ["codex", "agents_shared", "claude", "project", "custom", "plugin_cache"];
  const index = order.indexOf(root.kind);
  return index === -1 ? order.length : index;
}

function compareInstallations(a: SkillInstallation, b: SkillInstallation): number {
  return `${a.slug}:${a.root_id}:${a.path}`.localeCompare(`${b.slug}:${b.root_id}:${b.path}`);
}

function skillSlugForPlan(plan: MutationPlan): string {
  return path.basename(plan.desired_state.path).replace(/\.disabled$/, "");
}

function unique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}
