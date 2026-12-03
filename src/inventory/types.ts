export type InventoryRootKind =
  | "codex"
  | "agents_shared"
  | "claude"
  | "project"
  | "plugin_cache"
  | "custom";

export type MutationSupport = "read_only" | "human_gate_required";

export type RootSpec = {
  id?: string;
  kind: InventoryRootKind;
  label: string;
  path: string;
  read_only: boolean;
  scan_enabled: boolean;
  mutation_support: MutationSupport;
};

export type RootObservation = RootSpec & {
  id: string;
  exists: boolean;
  readable: boolean;
};

export type AgentRuntime = {
  id: string;
  kind: InventoryRootKind;
  label: string;
  root_ids: string[];
  read_only: boolean;
  mutation_support: MutationSupport;
};

export type InstallationHealth =
  | "ok"
  | "disabled"
  | "missing_skill_file"
  | "invalid_frontmatter"
  | "broken_symlink"
  | "symlink_outside_configured_root";

export type SourceFormat =
  | "repo_shorthand"
  | "git_url"
  | "local_path"
  | "unknown";

export type SkillSourceRef = {
  kind:
    | "canonical"
    | "installed"
    | "upstream"
    | "mirror"
    | "plugin"
    | "skill_pack"
    | "preset";
  value: string;
  format: SourceFormat;
};

export type NativeSecurityEvidence = {
  status: "present" | "not_assessed";
  source_provider?: "npx_skills" | "fixture";
  evidence_id?: string;
  verdict?: "pass" | "warn" | "block" | "unknown";
  summary?: string;
  reason?: string;
};

export type ScannerSignal = {
  id: string;
  severity: "info" | "warning" | "blocker";
  evidence: string;
};

export type SkillAlias = {
  value: string;
  source: "frontmatter" | "ledger";
};

export type ProvenanceLedgerStatus = "resolved" | "ambiguous" | "unresolved" | "stale";

export type ProvenanceLedgerEntry = {
  id: string;
  state: "resolved" | "ambiguous" | "unresolved";
  selector: {
    installation_id?: string;
    slug?: string;
    path?: string;
    source?: string;
  };
  aliases?: SkillAlias[];
  source_refs?: SkillInstallation["source_refs"];
  content_hash?: string;
  confidence: "low" | "medium" | "high";
  evidence: string[];
  updated_at: string;
};

export type ProvenanceLedgerSnapshot = {
  configured: boolean;
  path?: string;
  state_scope: "app_owned";
  storage_policy: {
    stored_inside_skill_folder: false;
    stored_inside_target_project_by_default: false;
  };
  entries: Array<ProvenanceLedgerEntry & {
    status: ProvenanceLedgerStatus;
    linked_installation_ids: string[];
    scan_overrode_ledger: boolean;
    reason: string;
  }>;
  summary: Record<ProvenanceLedgerStatus, number>;
};

export type SkillDetail = {
  name?: string;
  purpose?: string;
  description?: string;
  frontmatter_keys: string[];
  parse_errors: string[];
  body_line_count: number;
  skill_md_bytes: number;
  bundle_counts: {
    references: number;
    scripts: number;
    assets: number;
    templates: number;
  };
};

export type SkillInstallation = {
  id: string;
  root_id: string;
  slug: string;
  path: string;
  health: InstallationHealth;
  disabled: boolean;
  is_symlink: boolean;
  symlink_target?: string;
  content_hash?: string;
  aliases: SkillAlias[];
  static_footprint: {
    skill_md_bytes: number;
    skill_md_estimated_tokens: number;
    eager_reference_bytes: number;
    eager_reference_estimated_tokens: number;
    total_bundle_bytes: number;
    total_bundle_files: number;
  };
  static_risk: {
    advisory_only: true;
    grants_install_authority: false;
    max_severity: "none" | ScannerSignal["severity"];
    evidence: Array<{
      id: string;
      severity: ScannerSignal["severity"];
      category:
        | "script_surface"
        | "executable_bit"
        | "package_manager_file"
        | "package_manager_wording"
        | "hook_wording"
        | "network_wording"
        | "mcp_plugin_wording"
        | "broad_filesystem_wording"
        | "dangerous_instruction_wording";
      summary: string;
      locations: string[];
    }>;
  };
  source_refs: {
    canonical?: SkillSourceRef;
    installed?: SkillSourceRef;
    upstream?: SkillSourceRef;
    mirror?: SkillSourceRef;
    plugin?: SkillSourceRef;
    skill_pack?: SkillSourceRef;
    preset?: SkillSourceRef;
  };
  native_security_evidence: NativeSecurityEvidence;
  scanner_signals: ScannerSignal[];
  detail: SkillDetail;
};

export type SkillIdentity = {
  id: string;
  slug: string;
  display_names: string[];
  aliases: SkillAlias[];
  purpose?: string;
  description?: string;
  source_refs: SkillInstallation["source_refs"];
  content_hashes: string[];
  installation_ids: string[];
  confidence: "low" | "medium" | "high";
  drift_status: "none" | "content_drift" | "local_modification";
};

export type TrustLabel =
  | "trusted_internal"
  | "trusted_mirror"
  | "known_public"
  | "unknown_public"
  | "local_untracked"
  | "blocked"
  | "not_assessed";

export type CollisionGroup = {
  id: string;
  slug: string;
  canonical_sources: string[];
  installation_ids: string[];
  severity: "warning" | "blocker";
  reason: string;
};

export type DriftGroup = {
  id: string;
  slug: string;
  canonical_source: string;
  content_hashes: string[];
  installation_ids: string[];
  classification: "content_drift" | "local_modification";
  reason: string;
};

export type SourceProviderKind =
  | "npx_skills"
  | "theangryskills"
  | "openclaw_mirror"
  | "github_local_folder"
  | "skills_sh"
  | "clawhub"
  | "local_manifest";

export type SourceCandidate = {
  id: string;
  provider_id: string;
  slug: string;
  description?: string;
  purpose?: string;
  source_ref: SkillSourceRef;
  upstream_ref?: SkillSourceRef;
  mirror_ref?: SkillSourceRef;
  trust_label: TrustLabel;
  manifest_files: string[];
  installed_state: "installed" | "candidate_only";
  linked_installation_ids: string[];
};

export type SourceProvider = {
  id: string;
  kind: SourceProviderKind;
  label: string;
  status: "available" | "degraded";
  data_only: true;
  mutation_support: "none";
  capabilities: {
    can_install: false;
    can_update: false;
    can_remove: false;
    can_disable: false;
    can_enable: false;
  };
  trust_label: TrustLabel;
  reason?: string;
  manifest_path?: string;
  candidates: SourceCandidate[];
};

export type GraphNode = {
  id: string;
  kind:
    | "machine"
    | "agent_runtime"
    | "root"
    | "read_only_boundary"
    | "source_provider"
    | "source_candidate"
    | "skill_installation"
    | "skill_identity"
    | "collision_group"
    | "risk_marker";
  label: string;
  attributes?: Record<string, string | boolean | number>;
};

export type GraphEdge = {
  from: string;
  to: string;
  kind:
    | "machine_has_runtime"
    | "runtime_sees_root"
    | "root_contains_installation"
    | "root_has_read_only_boundary"
    | "provider_has_candidate"
    | "candidate_matches_installation"
    | "collision_marks_installation"
    | "installation_has_risk_marker"
    | "installation_resolves_to_identity";
};

export type MatrixProjection = {
  columns: Array<{
    id: string;
    runtime_id: string;
    label: string;
    kind: InventoryRootKind;
    read_only: boolean;
  }>;
  rows: Array<{
    skill_identity_id: string;
    slug: string;
    display_names: string[];
    collision_group_ids: string[];
    drift_status: SkillIdentity["drift_status"];
    risk_level: "none" | ScannerSignal["severity"];
    cells: Array<{
      runtime_id: string;
      root_id?: string;
      installation_id?: string;
      path?: string;
      state:
        | "direct"
        | "inherited_shared"
        | "symlink"
        | "copy"
        | "plugin"
        | "project"
        | "disabled"
        | "missing"
        | "stale"
        | "modified"
        | "collision"
        | "absent";
      health?: InstallationHealth;
      read_only: boolean;
      collision_group_ids?: string[];
    }>;
  }>;
};

export type MutationPlanAction =
  | "install"
  | "update"
  | "remove"
  | "disable"
  | "enable"
  | "preset_apply";

export type MutationPlanGate =
  | "human_confirmation"
  | "collision_boundary_review"
  | "security_surface_review"
  | "direct_filesystem_fallback_approval"
  | "read_only_root_block"
  | "provenance_review";

export type MutationPlan = {
  id: string;
  action: MutationPlanAction;
  status: "preview" | "blocked";
  execution_mode: "preview_only";
  default_authority: "interactive_npx_handoff";
  direct_filesystem_fallback: {
    available: boolean;
    enabled_by_default: false;
    requires_human_gate: true;
    reason: string;
  };
  archive_fallback: {
    available: boolean;
    enabled_by_default: false;
    requires_human_gate: true;
    archive_path?: string;
    trash_supported: "planned_not_executed";
    direct_delete_rejected: true;
  };
  compatibility_notes: string[];
  source: {
    provider_id?: string;
    candidate_id?: string;
    installation_id?: string;
    source_ref?: SkillSourceRef;
    trust_label?: TrustLabel;
    data_only: boolean;
  };
  target: {
    agent_runtime_id: string;
    root_id: string;
    root_kind: InventoryRootKind;
    path: string;
    read_only: boolean;
    mutation_support: MutationSupport;
  };
  current_state: {
    state:
      | "not_installed"
      | "installed"
      | "disabled"
      | "drifted"
      | "collision"
      | "risky";
    installation_ids: string[];
    health?: InstallationHealth;
    content_hashes: string[];
  };
  desired_state: {
    state: "installed" | "updated" | "removed" | "disabled" | "enabled" | "preset_applied";
    path: string;
    source_ref?: SkillSourceRef;
  };
  commands: Array<{
    label: string;
    argv: string[];
    human_runs: true;
    hidden_prompt_automation: false;
    executes_in_inventory: false;
    implicit_package_download: "forbidden_without_operator_gate";
  }>;
  affected_files: Array<{
    path: string;
    operation: "create" | "update" | "remove" | "rename" | "archive" | "inspect";
    required: boolean;
  }>;
  rollback: {
    available: boolean;
    archive_path?: string;
    instructions: string[];
  };
  provenance: {
    status: ProvenanceLedgerStatus | "not_configured" | "not_recorded";
    ledger_entry_ids: string[];
    scan_truth: "authoritative";
  };
  collision_boundary: {
    crosses_boundary: boolean;
    group_ids: string[];
    requires_human_review: boolean;
    reason?: string;
  };
  security_review: {
    required: boolean;
    max_severity: "none" | ScannerSignal["severity"];
    evidence_ids: string[];
    native_security_status?: NativeSecurityEvidence["status"];
    reason?: string;
  };
  required_gates: MutationPlanGate[];
  forbidden_actions: Array<{
    id:
      | "auto_execute"
      | "hidden_prompt_automation"
      | "direct_filesystem_default"
      | "direct_delete"
      | "broad_scan";
    occurred: false;
    policy: string;
  }>;
};

export type MutationPlanGroup = {
  id: string;
  label: string;
  kind: "bulk_preview";
  status: "preview" | "blocked";
  execution_mode: "preview_only";
  plan_ids: string[];
  affected_skills: string[];
  affected_agents: string[];
  affected_files: Array<{
    plan_id: string;
    path: string;
    operation: MutationPlan["affected_files"][number]["operation"];
  }>;
  rollback_archive_paths: string[];
  unresolved_human_approvals: MutationPlanGate[];
  archive_fallback: {
    available: boolean;
    enabled_by_default: false;
    requires_human_gate: true;
    direct_delete_rejected: true;
  };
  compatibility_notes: string[];
  forbidden_actions: Array<{
    id: "auto_execute" | "bulk_direct_delete" | "hidden_prompt_automation";
    occurred: false;
    policy: string;
  }>;
};

export type ObservedInstallDeltaEntry = {
  slug: string;
  path: string;
  root_id: string;
  root_kind: InventoryRootKind;
  target_agent_visibility: string[];
  method: "copy" | "symlink" | "missing" | "unknown";
  provenance_state:
    | "scan_source_ref"
    | "ledger_resolved"
    | "ledger_ambiguous"
    | "ledger_unresolved"
    | "ledger_stale"
    | "not_recorded";
  native_security_evidence_state: NativeSecurityEvidence["status"];
  before_installation_id?: string;
  after_installation_id?: string;
  before_content_hash?: string;
  after_content_hash?: string;
};

export type HandoffReport = {
  schema_version: "theangryskills.handoff.v1";
  producer: {
    name: "theangryskills-manager";
    version: string;
  };
  command_context: {
    executable: string;
    argv: string[];
    cwd: string;
    exit_code: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    proof_role: "context_only_not_install_proof";
    hidden_prompt_automation: false;
    forbidden_prompt_flags_present: false;
  };
  rescan_policy: {
    before_command_scan: true;
    after_command_scan: true;
    bounded_roots_only: true;
  };
  observed_delta: {
    new_installations: ObservedInstallDeltaEntry[];
    modified_installations: ObservedInstallDeltaEntry[];
    removed_installations: ObservedInstallDeltaEntry[];
  };
  before_summary: {
    installation_count: number;
  };
  after_summary: {
    installation_count: number;
  };
  forbidden_actions: Array<{
    id:
      | "hidden_prompt_automation"
      | "success_text_as_proof"
      | "unbounded_rescan"
      | "real_host_handoff_in_tests";
    occurred: false;
    policy: string;
  }>;
};

export type ProofPack = {
  schema_version: "theangryskills.proof.v1";
  producer: {
    name: "theangryskills-manager";
    version: string;
  };
  run_policy: {
    read_only: true;
    bounded_roots_only: true;
    broad_home_scan: false;
    fixture_tests_required_before_smoke: true;
    mutation_success_claim: "not_claimed_without_observed_delta";
  };
  inventory_counts: {
    roots: number;
    agent_runtimes: number;
    installations: number;
    identities: number;
    source_providers: number;
    mutation_plans: number;
    mutation_plan_groups: number;
  };
  agent_visibility_summary: Array<{
    runtime_id: string;
    root_ids: string[];
    visible_installations: number;
    read_only: boolean;
  }>;
  observed_facts: {
    filesystem: {
      existing_roots: number;
      missing_roots: number;
      readable_roots: number;
      disabled_installations: number;
      symlink_installations: number;
      broken_or_missing_installations: number;
    };
    native_security_evidence: {
      present: number;
      not_assessed: number;
    };
    static_footprint: {
      total_bundle_files: number;
      total_bundle_bytes: number;
      total_skill_md_bytes: number;
    };
    static_risk: Record<"none" | ScannerSignal["severity"], number>;
  };
  inferred_provenance: {
    confidence: Record<SkillIdentity["confidence"], number>;
    identities_with_source_refs: number;
    local_untracked_identities: number;
    collision_groups: number;
    drift_groups: number;
  };
  ledger_derived_facts: {
    configured: boolean;
    summary: ProvenanceLedgerSnapshot["summary"];
  };
  degraded_summary: Array<{
    provider: string;
    count: number;
    reasons: string[];
  }>;
  projection_summary: {
    graph_available: boolean;
    graph_nodes: number;
    graph_edges: number;
    matrix_available: boolean;
    matrix_rows: number;
    matrix_columns: number;
  };
  forbidden_actions_occurred: "yes" | "no";
  forbidden_actions: ForbiddenAction[];
  proof_claims: Array<{
    claim: string;
    proof_level: "implemented" | "test_proven" | "runtime_proven";
    evidence: string;
  }>;
};

export type DegradedState = {
  id: string;
  provider: string;
  status: "degraded";
  reason: string;
};

export type ForbiddenAction = {
  id:
    | "host_mutation"
    | "package_manager_invocation"
    | "global_install"
    | "telemetry"
    | "hooks_or_daemon";
  occurred: false;
  policy: string;
};

export type InventorySnapshot = {
  schema_version: "theangryskills.inventory.v1";
  producer: {
    name: "theangryskills-manager";
    version: string;
  };
  scan_policy: {
    bounded: true;
    configured_roots_only: true;
    package_manager_invocation: "forbidden_during_inventory";
    host_mutation: "forbidden_during_inventory";
  };
  agent_runtimes: AgentRuntime[];
  roots: RootObservation[];
  installations: SkillInstallation[];
  identities: SkillIdentity[];
  collision_groups: CollisionGroup[];
  drift_groups: DriftGroup[];
  provenance_ledger: ProvenanceLedgerSnapshot;
  source_catalogs: SourceProvider[];
  mutation_plans: MutationPlan[];
  mutation_plan_groups: MutationPlanGroup[];
  projections: {
    graph: {
      nodes: GraphNode[];
      edges: GraphEdge[];
    };
    matrix: MatrixProjection;
  };
  degraded: DegradedState[];
  forbidden_actions: ForbiddenAction[];
};
