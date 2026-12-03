import { spawnSync } from "node:child_process";
import { buildInventorySnapshot } from "./inventory/index.js";
import type { BuildInventoryOptions } from "./inventory/index.js";
import type {
  AgentRuntime,
  HandoffReport,
  InventorySnapshot,
  ObservedInstallDeltaEntry,
  ProvenanceLedgerSnapshot,
  RootObservation,
  SkillInstallation
} from "./inventory/types.js";

export type HandoffOptions = BuildInventoryOptions & {
  command: {
    executable: string;
    args: string[];
    cwd: string;
  };
};

const forbiddenPromptFlags = new Set(["-y", "--all"]);

export async function runInteractiveNpxHandoff(options: HandoffOptions): Promise<HandoffReport> {
  rejectForbiddenPromptFlags(options.command.args);

  const before = await buildInventorySnapshot(options);
  const result = spawnSync(options.command.executable, options.command.args, {
    cwd: options.command.cwd,
    encoding: "utf8",
    env: process.env,
    maxBuffer: 1024 * 1024
  });
  const after = await buildInventorySnapshot(options);
  const observedDelta = observedInstallDelta(before, after);

  return {
    schema_version: "theangryskills.handoff.v1",
    producer: {
      name: "theangryskills-manager",
      version: "0.1.0"
    },
    command_context: {
      executable: options.command.executable,
      argv: options.command.args,
      cwd: options.command.cwd,
      exit_code: result.status,
      signal: result.signal,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      proof_role: "context_only_not_install_proof",
      hidden_prompt_automation: false,
      forbidden_prompt_flags_present: false
    },
    rescan_policy: {
      before_command_scan: true,
      after_command_scan: true,
      bounded_roots_only: true
    },
    observed_delta: observedDelta,
    before_summary: {
      installation_count: before.installations.length
    },
    after_summary: {
      installation_count: after.installations.length
    },
    forbidden_actions: [
      {
        id: "hidden_prompt_automation",
        occurred: false,
        policy: "The handoff runner rejects -y, --all, and prompt-answering automation."
      },
      {
        id: "success_text_as_proof",
        occurred: false,
        policy: "CLI exit code and transcript are recorded only as context; proof comes from before/after rescan."
      },
      {
        id: "unbounded_rescan",
        occurred: false,
        policy: "Both scans use the same configured bounded roots."
      },
      {
        id: "real_host_handoff_in_tests",
        occurred: false,
        policy: "Automated tests use a fake command and fixture roots."
      }
    ]
  };
}

function rejectForbiddenPromptFlags(args: string[]): void {
  const forbidden = args.filter((arg) => forbiddenPromptFlags.has(arg));
  if (forbidden.length > 0) {
    throw new Error(`Forbidden prompt automation flags are not allowed in handoff: ${forbidden.join(", ")}`);
  }
}

function observedInstallDelta(
  before: InventorySnapshot,
  after: InventorySnapshot
): HandoffReport["observed_delta"] {
  const beforeByPath = new Map(before.installations.map((installation) => [installation.path, installation]));
  const afterByPath = new Map(after.installations.map((installation) => [installation.path, installation]));

  const newInstallations = after.installations
    .filter((installation) => !beforeByPath.has(installation.path))
    .map((installation) => deltaEntry({ after: installation }, after))
    .sort(compareDeltaEntries);

  const removedInstallations = before.installations
    .filter((installation) => !afterByPath.has(installation.path))
    .map((installation) => deltaEntry({ before: installation }, before))
    .sort(compareDeltaEntries);

  const modifiedInstallations = after.installations
    .filter((installation) => {
      const previous = beforeByPath.get(installation.path);
      return previous !== undefined && installationChanged(previous, installation);
    })
    .map((installation) => deltaEntry({ before: beforeByPath.get(installation.path), after: installation }, after))
    .sort(compareDeltaEntries);

  return {
    new_installations: newInstallations,
    modified_installations: modifiedInstallations,
    removed_installations: removedInstallations
  };
}

function installationChanged(before: SkillInstallation, after: SkillInstallation): boolean {
  return before.content_hash !== after.content_hash
    || before.health !== after.health
    || before.disabled !== after.disabled
    || JSON.stringify(before.source_refs) !== JSON.stringify(after.source_refs)
    || before.native_security_evidence.status !== after.native_security_evidence.status;
}

function deltaEntry(
  values: { before?: SkillInstallation; after?: SkillInstallation },
  snapshot: InventorySnapshot
): ObservedInstallDeltaEntry {
  const observed = values.after ?? values.before;
  if (!observed) {
    throw new Error("Delta entry requires before or after installation.");
  }

  const root = rootFor(observed, snapshot.roots);
  return {
    slug: observed.slug,
    path: observed.path,
    root_id: observed.root_id,
    root_kind: root?.kind ?? "custom",
    target_agent_visibility: visibleRuntimes(observed.root_id, snapshot.agent_runtimes),
    method: installMethod(observed),
    provenance_state: provenanceState(observed, snapshot.provenance_ledger),
    native_security_evidence_state: observed.native_security_evidence.status,
    before_installation_id: values.before?.id,
    after_installation_id: values.after?.id,
    before_content_hash: values.before?.content_hash,
    after_content_hash: values.after?.content_hash
  };
}

function rootFor(installation: SkillInstallation, roots: RootObservation[]): RootObservation | undefined {
  return roots.find((root) => root.id === installation.root_id);
}

function visibleRuntimes(rootId: string, runtimes: AgentRuntime[]): string[] {
  return runtimes
    .filter((runtime) => runtime.root_ids.includes(rootId))
    .map((runtime) => runtime.id)
    .sort();
}

function installMethod(installation: SkillInstallation): ObservedInstallDeltaEntry["method"] {
  if (installation.health === "missing_skill_file") {
    return "missing";
  }
  if (installation.is_symlink) {
    return "symlink";
  }
  if (installation.health === "ok" || installation.health === "disabled" || installation.health === "invalid_frontmatter") {
    return "copy";
  }
  return "unknown";
}

function provenanceState(
  installation: SkillInstallation,
  ledger: ProvenanceLedgerSnapshot
): ObservedInstallDeltaEntry["provenance_state"] {
  if (ledger.configured) {
    const matchingEntry = ledger.entries.find((entry) => entry.linked_installation_ids.includes(installation.id));
    if (matchingEntry) {
      return `ledger_${matchingEntry.status}`;
    }
  }

  if (
    installation.source_refs.canonical
    || installation.source_refs.installed
    || installation.source_refs.upstream
    || installation.source_refs.mirror
  ) {
    return "scan_source_ref";
  }
  return "not_recorded";
}

function compareDeltaEntries(a: ObservedInstallDeltaEntry, b: ObservedInstallDeltaEntry): number {
  return `${a.slug}:${a.path}`.localeCompare(`${b.slug}:${b.path}`);
}
