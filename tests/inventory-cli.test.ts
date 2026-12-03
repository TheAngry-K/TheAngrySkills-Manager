import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { HandoffReport, InventorySnapshot, ProofPack } from "../src/inventory/types.js";

const repoRoot = process.cwd();
const cliPath = path.join(repoRoot, "bin", "theangry-skills");

test("inventory --json emits a deterministic versioned snapshot through the CLI seam", () => {
  const first = runFixtureInventory();
  const second = runFixtureInventory();

  assert.deepEqual(first, second);
  assert.equal(first.schema_version, "theangryskills.inventory.v1");
  assert.ok(first.agent_runtimes.length >= 6);
  assert.ok(first.roots.length >= 6);
  assert.ok(first.installations.length >= 6);
  assert.ok(first.identities.length >= 1);
  assert.ok(first.projections.graph.nodes.length > 0);
  assert.ok(first.projections.matrix.rows.length > 0);
});

test("inventory represents configured agent roots without collapsing providers", () => {
  const snapshot = runFixtureInventory();
  const kinds = new Set(snapshot.agent_runtimes.map((runtime) => runtime.kind));
  assert.deepEqual(
    Array.from(kinds).sort(),
    ["agents_shared", "claude", "codex", "custom", "plugin_cache", "project"]
  );

  const pluginRoot = snapshot.roots.find((root) => root.kind === "plugin_cache");
  mustExist(pluginRoot);
  assert.equal(pluginRoot.read_only, true);
  assert.equal(pluginRoot.mutation_support, "read_only");

  const projectRoot = snapshot.roots.find((root) => root.kind === "project");
  mustExist(projectRoot);
  assert.match(projectRoot.path, /tests\/fixtures\/basic\/project$/);
});

test("scanner reports valid, missing, invalid, disabled, and bundle detail states", () => {
  const snapshot = runFixtureInventory();
  const bySlug = new Map(snapshot.installations.map((installation) => [installation.slug, installation]));

  assert.equal(bySlug.get("codex-alpha")?.health, "ok");
  assert.equal(bySlug.get("missing-skill")?.health, "missing_skill_file");
  assert.equal(bySlug.get("invalid-frontmatter")?.health, "invalid_frontmatter");
  assert.equal(bySlug.get("paused-skill")?.health, "disabled");

  const detailed = bySlug.get("codex-alpha");
  mustExist(detailed);
  assert.equal(detailed.detail.bundle_counts.references, 1);
  assert.equal(detailed.detail.bundle_counts.scripts, 1);
  assert.equal(detailed.detail.bundle_counts.assets, 1);
  assert.equal(detailed.detail.bundle_counts.templates, 1);
  assert.ok(detailed.content_hash?.startsWith("sha256:"));
});

test("identity resolver keeps aliases separate and reports duplicate, collision, drift, and local provenance gaps", () => {
  const snapshot = runFixtureInventory();

  const codexAlpha = snapshot.identities.find((identity) => identity.slug === "codex-alpha");
  mustExist(codexAlpha);
  assert.equal(codexAlpha.display_names.includes("Codex Alpha"), true);
  assert.equal(codexAlpha.aliases.some((alias) => alias.value === "Operator Alpha"), true);
  assert.equal(codexAlpha.source_refs.mirror?.value, "theangryskills-mirror/codex-alpha");
  assert.equal(codexAlpha.source_refs.upstream?.value, "upstream-org/codex-alpha");
  assert.notEqual(codexAlpha.source_refs.mirror?.value, codexAlpha.source_refs.upstream?.value);

  const duplicateIdentity = snapshot.identities.find((identity) => identity.slug === "duplicate-tool");
  mustExist(duplicateIdentity);
  assert.equal(duplicateIdentity.installation_ids.length, 2);
  assert.equal(duplicateIdentity.content_hashes.length, 1);

  const collision = snapshot.collision_groups.find((group) => group.slug === "collision-tool");
  mustExist(collision);
  assert.deepEqual(collision.canonical_sources.sort(), ["source-a/collision-tool", "source-b/collision-tool"]);
  assert.equal(collision.severity, "blocker");

  const drift = snapshot.drift_groups.find((group) => group.slug === "drift-tool");
  mustExist(drift);
  assert.equal(drift.canonical_source, "theangryskills/drift-tool");
  assert.equal(drift.content_hashes.length, 2);

  const local = snapshot.identities.find((identity) => identity.slug === "local-untracked");
  mustExist(local);
  assert.equal(local.confidence, "low");
  assert.equal(Object.keys(local.source_refs).length, 0);
});

test("source registry is data-only, degraded when unavailable, and cannot override scan truth", () => {
  const snapshot = runFixtureInventory();

  assert.equal(
    snapshot.source_catalogs.every((provider) => (
      provider.data_only
      && provider.mutation_support === "none"
      && provider.capabilities.can_install === false
      && provider.capabilities.can_update === false
      && provider.capabilities.can_remove === false
      && provider.capabilities.can_disable === false
      && provider.capabilities.can_enable === false
    )),
    true
  );

  const providerIds = new Set(snapshot.source_catalogs.map((provider) => provider.id));
  assert.equal(providerIds.has("npx-skills"), true);
  assert.equal(providerIds.has("theangryskills"), true);
  assert.equal(providerIds.has("openclaw-mirror"), true);
  assert.equal(providerIds.has("github-local-folder"), true);
  assert.equal(providerIds.has("skills-sh"), true);
  assert.equal(providerIds.has("clawhub"), true);
  assert.equal(providerIds.has("theangryskills-local"), true);

  const npxProvider = snapshot.source_catalogs.find((provider) => provider.id === "npx-skills");
  mustExist(npxProvider);
  assert.equal(npxProvider.status, "degraded");
  assert.match(npxProvider.reason ?? "", /implicit package download is forbidden/);

  const skillsShProvider = snapshot.source_catalogs.find((provider) => provider.id === "skills-sh");
  mustExist(skillsShProvider);
  assert.equal(skillsShProvider.status, "degraded");

  const localProvider = snapshot.source_catalogs.find((provider) => provider.id === "theangryskills-local");
  mustExist(localProvider);
  assert.equal(localProvider.status, "available");
  assert.equal(localProvider.trust_label, "trusted_internal");

  const installedCandidate = localProvider.candidates.find((candidate) => candidate.slug === "codex-alpha");
  mustExist(installedCandidate);
  assert.equal(installedCandidate.installed_state, "installed");
  assert.equal(installedCandidate.linked_installation_ids.length, 1);
  assert.equal(installedCandidate.description, "Catalog description must not override scan description.");

  const codexAlpha = snapshot.installations.find((installation) => installation.slug === "codex-alpha");
  mustExist(codexAlpha);
  assert.equal(codexAlpha.detail.description, "Fixture skill for Codex-visible inventory.");

  const candidateOnly = localProvider.candidates.find((candidate) => candidate.slug === "catalog-only-skill");
  mustExist(candidateOnly);
  assert.equal(candidateOnly.installed_state, "candidate_only");
  assert.deepEqual(candidateOnly.linked_installation_ids, []);
});

test("static footprint, static risk, and native security evidence are explicit and advisory-only", () => {
  const snapshot = runFixtureInventory();
  const risky = snapshot.installations.find((installation) => installation.slug === "risky-skill");
  mustExist(risky);

  assert.ok(risky.static_footprint.skill_md_bytes > 0);
  assert.ok(risky.static_footprint.skill_md_estimated_tokens > 0);
  assert.ok(risky.static_footprint.eager_reference_bytes > 0);
  assert.ok(risky.static_footprint.eager_reference_estimated_tokens > 0);
  assert.ok(risky.static_footprint.total_bundle_files >= 3);

  assert.equal(risky.static_risk.advisory_only, true);
  assert.equal(risky.static_risk.grants_install_authority, false);
  assert.equal(risky.static_risk.max_severity, "blocker");

  const evidenceIds = new Set(risky.static_risk.evidence.map((evidence) => evidence.id));
  assert.equal(evidenceIds.has("script_surface"), true);
  assert.equal(evidenceIds.has("executable_bit"), true);
  assert.equal(evidenceIds.has("package_manager_file"), true);
  assert.equal(evidenceIds.has("package_manager_reference"), true);
  assert.equal(evidenceIds.has("lifecycle_or_hook_reference"), true);
  assert.equal(evidenceIds.has("network_reference"), true);
  assert.equal(evidenceIds.has("mcp_plugin_install_reference"), true);
  assert.equal(evidenceIds.has("broad_filesystem_reference"), true);
  assert.equal(evidenceIds.has("dangerous_instruction_wording"), true);

  const nativePresent = snapshot.installations.find((installation) => installation.slug === "codex-alpha");
  mustExist(nativePresent);
  assert.equal(nativePresent.native_security_evidence.status, "present");
  assert.equal(nativePresent.native_security_evidence.source_provider, "npx_skills");
  assert.equal(nativePresent.native_security_evidence.verdict, "warn");

  const nativeMissing = snapshot.installations.find((installation) => installation.slug === "local-untracked");
  mustExist(nativeMissing);
  assert.equal(nativeMissing.native_security_evidence.status, "not_assessed");
  assert.notEqual(nativeMissing.native_security_evidence.verdict, "pass");
});

test("graph and matrix projections use inventory identities and expose source, risk, collision, and read-only markers", () => {
  const snapshot = runFixtureInventory();
  const graphNodes = snapshot.projections.graph.nodes;
  const graphEdges = snapshot.projections.graph.edges;

  const identityNodeIds = graphNodes
    .filter((node) => node.kind === "skill_identity")
    .map((node) => node.id)
    .sort();
  assert.deepEqual(identityNodeIds, snapshot.identities.map((identity) => identity.id).sort());

  assert.equal(graphNodes.some((node) => node.kind === "machine" && node.id === "machine:local"), true);
  assert.equal(graphNodes.some((node) => node.kind === "source_provider" && node.id === "source-provider:theangryskills-local"), true);
  assert.equal(graphNodes.some((node) => node.kind === "source_candidate" && node.label === "catalog-only-skill"), true);
  assert.equal(graphNodes.some((node) => node.kind === "read_only_boundary"), true);
  assert.equal(graphNodes.some((node) => node.kind === "collision_group" && node.label === "collision-tool"), true);
  assert.equal(graphNodes.some((node) => node.kind === "risk_marker" && node.label.includes("risky-skill")), true);

  assert.equal(graphEdges.some((edge) => edge.kind === "candidate_matches_installation"), true);
  assert.equal(graphEdges.some((edge) => edge.kind === "collision_marks_installation"), true);
  assert.equal(graphEdges.some((edge) => edge.kind === "installation_has_risk_marker"), true);
  assert.equal(graphEdges.some((edge) => edge.kind === "root_has_read_only_boundary"), true);

  const matrix = snapshot.projections.matrix;
  assert.deepEqual(
    matrix.columns.map((column) => column.kind).sort(),
    ["agents_shared", "claude", "codex", "custom", "plugin_cache", "project"]
  );

  const duplicateRow = mustFind(matrix.rows, (row) => row.slug === "duplicate-tool");
  assert.equal(cellState(duplicateRow, "runtime:codex"), "direct");
  assert.equal(cellState(duplicateRow, "runtime:agents_shared"), "inherited_shared");

  const collisionRows = matrix.rows.filter((row) => row.slug === "collision-tool");
  assert.equal(collisionRows.length, 2);
  assert.equal(collisionRows.every((row) => row.collision_group_ids.length === 1), true);
  assert.equal(collisionRows.every((row) => row.cells.some((cell) => cell.state === "collision")), true);

  const driftRow = mustFind(matrix.rows, (row) => row.slug === "drift-tool");
  assert.equal(driftRow.drift_status, "content_drift");
  assert.equal(driftRow.cells.some((cell) => cell.state === "modified"), true);

  const riskyRow = mustFind(matrix.rows, (row) => row.slug === "risky-skill");
  assert.equal(riskyRow.risk_level, "blocker");
  assert.equal(cellState(riskyRow, "runtime:codex"), "direct");

  const pluginRow = mustFind(matrix.rows, (row) => row.slug === "plugin-provided");
  const pluginCell = mustFind(pluginRow.cells, (cell) => cell.runtime_id === "runtime:plugin_cache" && cell.state !== "absent");
  assert.equal(pluginCell.state, "plugin");
  assert.equal(pluginCell.read_only, true);

  const missingRow = mustFind(matrix.rows, (row) => row.slug === "missing-skill");
  assert.equal(cellState(missingRow, "runtime:codex"), "missing");

  const disabledRow = mustFind(matrix.rows, (row) => row.slug === "paused-skill");
  assert.equal(cellState(disabledRow, "runtime:codex"), "disabled");
});

test("mutation planner previews safe, collision-blocked, security-review, and explicit fallback plans", () => {
  const snapshot = runFixtureInventory();
  const actionSet = new Set(snapshot.mutation_plans.map((plan) => plan.action));
  for (const action of ["install", "update", "remove", "disable", "enable"] as const) {
    assert.equal(actionSet.has(action), true, `${action} plan is missing`);
  }

  for (const plan of snapshot.mutation_plans) {
    assert.equal(plan.execution_mode, "preview_only");
    assert.equal(plan.default_authority, "interactive_npx_handoff");
    assert.equal(plan.source.data_only, true);
    assert.ok(plan.target.agent_runtime_id.startsWith("runtime:"));
    assert.ok(plan.target.path.length > 0);
    assert.ok(plan.desired_state.path.length > 0);
    assert.ok(plan.commands.length > 0);
    assert.ok(plan.affected_files.length > 0);
    assert.equal(plan.commands.every((command) => command.human_runs === true), true);
    assert.equal(plan.commands.every((command) => command.hidden_prompt_automation === false), true);
    assert.equal(plan.commands.some((command) => command.argv.includes("-y") || command.argv.includes("--all")), false);
  }

  const safeInstall = mustFind(
    snapshot.mutation_plans,
    (plan) => plan.action === "install" && plan.desired_state.source_ref?.value === "theangryskills/catalog-only-skill"
  );
  assert.equal(safeInstall.status, "preview");
  assert.equal(safeInstall.source.provider_id, "theangryskills-local");
  assert.equal(safeInstall.current_state.state, "not_installed");
  assert.equal(safeInstall.desired_state.state, "installed");
  assert.equal(safeInstall.target.agent_runtime_id, "runtime:codex");
  assert.match(safeInstall.target.path, /tests\/fixtures\/basic\/codex$/);
  assert.equal(safeInstall.rollback.available, true);
  assert.ok(safeInstall.rollback.archive_path);
  assert.equal(safeInstall.security_review.required, false);

  const collisionBlocked = mustFind(
    snapshot.mutation_plans,
    (plan) => plan.id.includes("update-collision") && plan.current_state.state === "collision"
  );
  assert.equal(collisionBlocked.status, "blocked");
  assert.equal(collisionBlocked.collision_boundary.crosses_boundary, true);
  assert.equal(collisionBlocked.collision_boundary.requires_human_review, true);
  assert.equal(collisionBlocked.required_gates.includes("collision_boundary_review"), true);

  const securityReview = mustFind(
    snapshot.mutation_plans,
    (plan) => plan.action === "remove" && plan.security_review.max_severity === "blocker"
  );
  assert.equal(securityReview.security_review.required, true);
  assert.equal(securityReview.security_review.max_severity, "blocker");
  assert.equal(securityReview.required_gates.includes("security_surface_review"), true);
  assert.equal(securityReview.security_review.evidence_ids.includes("script_surface"), true);
  assert.ok(securityReview.rollback.archive_path);

  const fallbackPlan = mustFind(
    snapshot.mutation_plans,
    (plan) => plan.action === "enable" && plan.current_state.state === "disabled"
  );
  assert.equal(fallbackPlan.default_authority, "interactive_npx_handoff");
  assert.equal(fallbackPlan.direct_filesystem_fallback.available, true);
  assert.equal(fallbackPlan.direct_filesystem_fallback.enabled_by_default, false);
  assert.equal(fallbackPlan.direct_filesystem_fallback.requires_human_gate, true);
  assert.equal(fallbackPlan.required_gates.includes("direct_filesystem_fallback_approval"), true);
  assert.equal(fallbackPlan.affected_files.every((file) => file.operation === "rename"), true);
});

test("disable, remove, archive fallback, and bulk previews reject default direct mutation", () => {
  const snapshot = runFixtureInventory();

  const disablePlan = mustFind(snapshot.mutation_plans, (plan) => plan.action === "disable");
  assert.equal(disablePlan.status, "preview");
  assert.equal(disablePlan.desired_state.state, "disabled");
  assert.match(disablePlan.desired_state.path, /\.disabled$/);
  assert.equal(disablePlan.compatibility_notes.some((note) => note.includes(".disabled")), true);
  assert.equal(disablePlan.direct_filesystem_fallback.enabled_by_default, false);
  assert.equal(disablePlan.required_gates.includes("direct_filesystem_fallback_approval"), true);

  const removePlan = mustFind(
    snapshot.mutation_plans,
    (plan) => plan.action === "remove" && plan.security_review.max_severity === "blocker"
  );
  assert.equal(removePlan.default_authority, "interactive_npx_handoff");
  assert.deepEqual(removePlan.commands[0]?.argv, ["npx", "skills"]);
  assert.equal(removePlan.archive_fallback.available, true);
  assert.equal(removePlan.archive_fallback.enabled_by_default, false);
  assert.equal(removePlan.archive_fallback.requires_human_gate, true);
  assert.equal(removePlan.archive_fallback.direct_delete_rejected, true);
  assert.ok(removePlan.archive_fallback.archive_path);
  assert.equal(removePlan.compatibility_notes.some((note) => /Archive|Trash/.test(note)), true);

  const group = mustFind(snapshot.mutation_plan_groups, (candidate) => candidate.kind === "bulk_preview");
  assert.equal(group.execution_mode, "preview_only");
  assert.ok(group.plan_ids.length >= 3);
  assert.equal(group.affected_skills.includes("risky-skill"), true);
  assert.equal(group.affected_agents.includes("runtime:codex"), true);
  assert.ok(group.affected_files.length > 0);
  assert.ok(group.rollback_archive_paths.length > 0);
  assert.equal(group.unresolved_human_approvals.includes("human_confirmation"), true);
  assert.equal(group.archive_fallback.available, true);
  assert.equal(group.archive_fallback.enabled_by_default, false);
  assert.equal(group.archive_fallback.direct_delete_rejected, true);
  assert.equal(group.compatibility_notes.some((note) => note.includes("Bulk preview")), true);
});

test("handoff uses a fake npx seam and reports observed install delta from bounded rescan", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "theangryskills-handoff-"));
  const tempCodexRoot = path.join(tempDir, "codex");
  await fs.cp(fixture("codex"), tempCodexRoot, { recursive: true });

  const report = runHandoff([
    "--codex-root",
    tempCodexRoot,
    "--native-security-evidence",
    path.join(repoRoot, "tests", "fixtures", "native-security", "npx-security.json"),
    "--npx-command",
    process.execPath,
    "--npx-arg",
    path.join(repoRoot, "tests", "fixtures", "fake-npx-skills.js")
  ], {
    THEANGRYSKILLS_FAKE_TARGET_ROOT: tempCodexRoot
  });

  assert.equal(report.schema_version, "theangryskills.handoff.v1");
  assert.equal(report.command_context.executable, process.execPath);
  assert.match(report.command_context.stdout, /fake npx skills completed/);

  const observedNew = mustFind(report.observed_delta.new_installations, (entry) => entry.slug === "observed-new");
  assert.match(observedNew.path, /observed-new$/);
  assert.deepEqual(observedNew.target_agent_visibility, ["runtime:codex"]);
  assert.equal(observedNew.method, "copy");
  assert.equal(observedNew.provenance_state, "scan_source_ref");
  assert.equal(observedNew.native_security_evidence_state, "not_assessed");

  const modified = mustFind(report.observed_delta.modified_installations, (entry) => entry.slug === "codex-alpha");
  assert.notEqual(modified.before_content_hash, modified.after_content_hash);
  assert.equal(modified.native_security_evidence_state, "present");
  assert.equal(modified.provenance_state, "scan_source_ref");

  const removed = mustFind(report.observed_delta.removed_installations, (entry) => entry.slug === "duplicate-tool");
  assert.match(removed.path, /duplicate-tool$/);
  assert.equal(removed.method, "copy");
  assert.deepEqual(removed.target_agent_visibility, ["runtime:codex"]);

});

test("handoff rejects hidden prompt automation flags before launching the command seam", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "theangryskills-handoff-forbidden-"));
  const tempCodexRoot = path.join(tempDir, "codex");
  await fs.cp(fixture("codex"), tempCodexRoot, { recursive: true });

  const result = spawnSync(cliPath, [
    "handoff",
    "--json",
    "--codex-root",
    tempCodexRoot,
    "--npx-command",
    process.execPath,
    "--npx-arg",
    "-y"
  ], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      THEANGRYSKILLS_FAKE_TARGET_ROOT: tempCodexRoot
    }
  });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Forbidden prompt automation flag: -y/);
  assert.equal(await pathExists(path.join(tempCodexRoot, "observed-new")), false);
});

test("proof pack command reports separated read-only evidence and writes a compact artifact", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "theangryskills-proof-"));
  const outputPath = path.join(tempDir, "proof-pack.json");
  const proof = runProof(fixtureInventoryArgs(["--output", outputPath]));
  const written = JSON.parse(await fs.readFile(outputPath, "utf8")) as ProofPack;

  assert.deepEqual(written, proof);
  assert.equal(proof.schema_version, "theangryskills.proof.v1");

  assert.equal(proof.inventory_counts.roots, 6);
  assert.equal(proof.inventory_counts.agent_runtimes, 6);
  assert.ok(proof.inventory_counts.installations > 0);
  assert.ok(proof.inventory_counts.mutation_plans > 0);
  assert.ok(proof.inventory_counts.mutation_plan_groups > 0);

  assert.ok(proof.agent_visibility_summary.some((entry) => entry.runtime_id === "runtime:codex" && entry.visible_installations > 0));
  assert.ok(proof.observed_facts.filesystem.existing_roots > 0);
  assert.ok(proof.observed_facts.native_security_evidence.present > 0);
  assert.ok(proof.observed_facts.native_security_evidence.not_assessed > 0);
  assert.ok(proof.observed_facts.static_footprint.total_skill_md_bytes > 0);
  assert.ok(proof.observed_facts.static_risk.blocker > 0);

  assert.ok(proof.inferred_provenance.confidence.high > 0);
  assert.ok(proof.inferred_provenance.local_untracked_identities > 0);
  assert.ok(proof.inferred_provenance.collision_groups > 0);
  assert.ok(proof.inferred_provenance.drift_groups > 0);
  assert.equal(proof.ledger_derived_facts.configured, false);
  assert.ok(proof.degraded_summary.some((entry) => entry.provider === "npx-skills"));
  assert.equal(proof.projection_summary.graph_available, true);
  assert.equal(proof.projection_summary.matrix_available, true);
  assert.equal(proof.forbidden_actions_occurred, "no");
  assert.ok(proof.proof_claims.some((claim) => claim.claim.includes("Mutation execution success is not claimed")));
});

test("provenance ledger preserves resolved, ambiguous, unresolved, and stale states below scan truth", async () => {
  const baseline = runFixtureInventory();
  const alpha = mustFind(baseline.installations, (installation) => installation.slug === "codex-alpha");
  mustExist(alpha.content_hash);

  const ledgerDir = await fs.mkdtemp(path.join(os.tmpdir(), "theangryskills-ledger-"));
  const ledgerPath = path.join(ledgerDir, "provenance-ledger.json");
  await fs.writeFile(ledgerPath, JSON.stringify({
    entries: [
      {
        id: "ledger-resolved-alpha",
        state: "resolved",
        selector: {
          path: alpha.path,
          source: "theangryskills/codex-alpha"
        },
        aliases: [
          {
            value: "Ledger Alpha",
            source: "ledger"
          }
        ],
        source_refs: {
          canonical: {
            kind: "canonical",
            value: "theangryskills/codex-alpha",
            format: "repo_shorthand"
          }
        },
        content_hash: alpha.content_hash,
        confidence: "high",
        evidence: [
          "fixture current hash match"
        ],
        updated_at: "2026-06-19T00:00:00.000Z"
      },
      {
        id: "ledger-stale-alpha",
        state: "resolved",
        selector: {
          path: alpha.path,
          source: "theangryskills/codex-alpha"
        },
        content_hash: "sha256:stale-ledger-hash",
        confidence: "high",
        evidence: [
          "fixture stale hash"
        ],
        updated_at: "2026-06-18T00:00:00.000Z"
      },
      {
        id: "ledger-ambiguous-collision",
        state: "ambiguous",
        selector: {
          slug: "collision-tool"
        },
        confidence: "low",
        evidence: [
          "multiple candidate sources"
        ],
        updated_at: "2026-06-19T00:00:00.000Z"
      },
      {
        id: "ledger-unresolved-ghost",
        state: "unresolved",
        selector: {
          slug: "ghost-skill"
        },
        confidence: "low",
        evidence: [
          "no matching scan evidence"
        ],
        updated_at: "2026-06-19T00:00:00.000Z"
      }
    ]
  }, null, 2), "utf8");

  const snapshot = runFixtureInventory(["--provenance-ledger", ledgerPath]);
  assert.equal(snapshot.provenance_ledger.configured, true);
  assert.equal(snapshot.provenance_ledger.path, ledgerPath);
  assert.equal(snapshot.provenance_ledger.storage_policy.stored_inside_skill_folder, false);
  assert.equal(snapshot.provenance_ledger.storage_policy.stored_inside_target_project_by_default, false);

  const resolved = mustFind(snapshot.provenance_ledger.entries, (entry) => entry.id === "ledger-resolved-alpha");
  assert.equal(resolved.status, "resolved");
  assert.deepEqual(resolved.linked_installation_ids, [alpha.id]);
  assert.equal(resolved.aliases?.some((alias) => alias.value === "Ledger Alpha"), true);

  const stale = mustFind(snapshot.provenance_ledger.entries, (entry) => entry.id === "ledger-stale-alpha");
  assert.equal(stale.status, "stale");
  assert.equal(stale.scan_overrode_ledger, true);
  assert.equal(snapshot.identities.some((identity) => identity.content_hashes.includes("sha256:stale-ledger-hash")), false);

  const ambiguous = mustFind(snapshot.provenance_ledger.entries, (entry) => entry.id === "ledger-ambiguous-collision");
  assert.equal(ambiguous.status, "ambiguous");
  assert.match(ambiguous.reason, /ambiguous|review/i);

  const unresolved = mustFind(snapshot.provenance_ledger.entries, (entry) => entry.id === "ledger-unresolved-ghost");
  assert.equal(unresolved.status, "unresolved");

  assert.equal(snapshot.provenance_ledger.summary.resolved, 1);
  assert.equal(snapshot.provenance_ledger.summary.ambiguous, 1);
  assert.equal(snapshot.provenance_ledger.summary.unresolved, 1);
  assert.equal(snapshot.provenance_ledger.summary.stale, 1);
});

test("scanner records safe symlinks and broken symlinks without mutating roots", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "theangryskills-symlink-"));
  const realSkill = path.join(tempRoot, "real-skill");
  await fs.mkdir(realSkill, { recursive: true });
  await fs.writeFile(path.join(realSkill, "SKILL.md"), "---\nname: Linked Skill\ndescription: Linked fixture\n---\n# Linked\n", "utf8");

  await fs.symlink(realSkill, path.join(tempRoot, "linked-skill"));
  await fs.symlink(path.join(tempRoot, "does-not-exist"), path.join(tempRoot, "broken-skill"));
  const realSkillPath = await fs.realpath(realSkill);

  const snapshot = runInventory(["--custom-root", `links=${tempRoot}`]);
  const linked = snapshot.installations.find((installation) => installation.slug === "linked-skill");
  const broken = snapshot.installations.find((installation) => installation.slug === "broken-skill");

  mustExist(linked);
  assert.equal(linked.is_symlink, true);
  assert.equal(linked.health, "ok");
  assert.equal(linked.symlink_target, realSkillPath);

  mustExist(broken);
  assert.equal(broken.is_symlink, true);
  assert.equal(broken.health, "broken_symlink");
});

test("missing optional roots degrade instead of crashing", () => {
  const missingPath = path.join(repoRoot, "tests", "fixtures", "does-not-exist");
  const snapshot = runInventory(["--custom-root", `missing=${missingPath}`]);
  assert.equal(snapshot.roots[0]?.exists, false);
  assert.equal(snapshot.installations.length, 0);
  assert.equal(snapshot.degraded.some((entry) => entry.reason.includes("does not exist")), true);
});

function runFixtureInventory(extraArgs: string[] = []): InventorySnapshot {
  return runInventory(fixtureInventoryArgs(extraArgs));
}

function fixtureInventoryArgs(extraArgs: string[] = []): string[] {
  return [
    "--codex-root",
    fixture("codex"),
    "--agents-root",
    fixture("shared"),
    "--claude-root",
    fixture("claude"),
    "--project-root",
    fixture("project"),
    "--plugin-root",
    fixture("plugin-cache"),
    "--custom-root",
    `sandbox=${fixture("custom")}`,
    "--source-manifest",
    `theangryskills-local=${path.join(repoRoot, "tests", "fixtures", "source-catalogs", "theangryskills-local.json")}`,
    "--native-security-evidence",
    path.join(repoRoot, "tests", "fixtures", "native-security", "npx-security.json")
  ].concat(extraArgs);
}

function runInventory(args: string[]): InventorySnapshot {
  const result = spawnSync(cliPath, ["inventory", "--json", ...args], {
    cwd: repoRoot,
    encoding: "utf8"
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout) as InventorySnapshot;
}

function runHandoff(args: string[], env: Record<string, string>): HandoffReport {
  const result = spawnSync(cliPath, ["handoff", "--json", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      ...env
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout) as HandoffReport;
}

function runProof(args: string[]): ProofPack {
  const result = spawnSync(cliPath, ["proof", "--json", ...args], {
    cwd: repoRoot,
    encoding: "utf8"
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout) as ProofPack;
}

function fixture(name: string): string {
  return path.join(repoRoot, "tests", "fixtures", "basic", name);
}

async function pathExists(value: string): Promise<boolean> {
  try {
    await fs.stat(value);
    return true;
  } catch {
    return false;
  }
}

function mustExist<T>(value: T | undefined): asserts value is T {
  assert.notEqual(value, undefined);
}

function mustFind<T>(values: T[], predicate: (value: T) => boolean): T {
  const value = values.find(predicate);
  mustExist(value);
  return value;
}

function cellState(
  row: InventorySnapshot["projections"]["matrix"]["rows"][number],
  runtimeId: string
): InventorySnapshot["projections"]["matrix"]["rows"][number]["cells"][number]["state"] {
  const cell = mustFind(row.cells, (candidate) => candidate.runtime_id === runtimeId && candidate.state !== "absent");
  return cell.state;
}
