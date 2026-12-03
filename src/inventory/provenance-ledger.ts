import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  DegradedState,
  ProvenanceLedgerEntry,
  ProvenanceLedgerSnapshot,
  ProvenanceLedgerStatus,
  SkillInstallation,
  SkillSourceRef
} from "./types.js";
import { stableToken } from "./identity-resolver.js";

export type ProvenanceLedgerSpec = {
  path: string;
};

type ProvenanceLedgerFile = {
  entries?: ProvenanceLedgerEntry[];
};

export type ProvenanceLedgerResult = {
  ledger: ProvenanceLedgerSnapshot;
  degraded: DegradedState[];
};

export function normalizeProvenanceLedgerSpec(rawValue: string): ProvenanceLedgerSpec {
  return { path: path.resolve(rawValue) };
}

export async function evaluateProvenanceLedger(
  installations: SkillInstallation[],
  spec?: ProvenanceLedgerSpec
): Promise<ProvenanceLedgerResult> {
  if (!spec) {
    return {
      ledger: emptyLedger(false),
      degraded: []
    };
  }

  let raw: string;
  try {
    raw = await fs.readFile(spec.path, "utf8");
  } catch {
    return {
      ledger: emptyLedger(true, spec.path),
      degraded: [{
        id: `degraded:provenance-ledger:${stableToken(spec.path)}:missing`,
        provider: "provenance_ledger",
        status: "degraded",
        reason: `Provenance ledger file is unavailable: ${spec.path}.`
      }]
    };
  }

  let file: ProvenanceLedgerFile;
  try {
    file = JSON.parse(raw) as ProvenanceLedgerFile;
  } catch {
    return {
      ledger: emptyLedger(true, spec.path),
      degraded: [{
        id: `degraded:provenance-ledger:${stableToken(spec.path)}:invalid-json`,
        provider: "provenance_ledger",
        status: "degraded",
        reason: `Provenance ledger file is invalid JSON: ${spec.path}.`
      }]
    };
  }

  const entries = (file.entries ?? [])
    .map((entry) => evaluateEntry(entry, installations))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    ledger: {
      configured: true,
      path: spec.path,
      state_scope: "app_owned",
      storage_policy: {
        stored_inside_skill_folder: false,
        stored_inside_target_project_by_default: false
      },
      entries,
      summary: {
        resolved: countStatus(entries, "resolved"),
        ambiguous: countStatus(entries, "ambiguous"),
        unresolved: countStatus(entries, "unresolved"),
        stale: countStatus(entries, "stale")
      }
    },
    degraded: []
  };
}

function evaluateEntry(
  entry: ProvenanceLedgerEntry,
  installations: SkillInstallation[]
): ProvenanceLedgerSnapshot["entries"][number] {
  const matched = matchEntry(entry, installations);
  const linkedIds = matched.map((installation) => installation.id).sort();
  const sourceOnly = isSlugOnly(entry);

  let status: ProvenanceLedgerStatus;
  let reason: string;
  let scanOverrodeLedger = false;

  if (entry.state === "ambiguous") {
    status = "ambiguous";
    reason = "Ledger entry is explicitly ambiguous and requires review.";
  } else if (entry.state === "unresolved") {
    status = "unresolved";
    reason = "Ledger entry is explicitly unresolved.";
  } else if (matched.length === 0) {
    status = "unresolved";
    reason = "No current scan installation matched the ledger selector.";
  } else if (sourceOnly) {
    status = "ambiguous";
    reason = "Slug-only ledger evidence is insufficient for provenance resolution.";
  } else if (matched.length > 1 && !entry.selector.installation_id && !entry.selector.path && !entry.content_hash) {
    status = "ambiguous";
    reason = "Ledger selector matches multiple current installations.";
  } else if (entry.content_hash && matched.some((installation) => installation.content_hash !== entry.content_hash)) {
    status = "stale";
    reason = "Current scan content hash contradicts the ledger hash.";
    scanOverrodeLedger = true;
  } else {
    status = "resolved";
    reason = "Ledger evidence matches current scan facts.";
  }

  return {
    id: entry.id,
    state: entry.state,
    status,
    selector: entry.selector,
    aliases: entry.aliases ?? [],
    source_refs: entry.source_refs ?? {},
    content_hash: entry.content_hash,
    confidence: entry.confidence,
    evidence: entry.evidence,
    updated_at: entry.updated_at,
    linked_installation_ids: linkedIds,
    scan_overrode_ledger: scanOverrodeLedger,
    reason
  };
}

function matchEntry(entry: ProvenanceLedgerEntry, installations: SkillInstallation[]): SkillInstallation[] {
  return installations.filter((installation) => {
    if (entry.selector.installation_id && entry.selector.installation_id !== installation.id) {
      return false;
    }
    if (entry.selector.path && path.resolve(entry.selector.path) !== installation.path) {
      return false;
    }
    if (entry.selector.slug && entry.selector.slug !== installation.slug) {
      return false;
    }
    if (entry.selector.source && !sourceMatches(entry.selector.source, installation)) {
      return false;
    }
    if (entry.content_hash && !installation.content_hash) {
      return false;
    }
    return true;
  });
}

function sourceMatches(source: string, installation: SkillInstallation): boolean {
  return installation.source_refs.canonical?.value === source
    || installation.source_refs.installed?.value === source
    || installation.source_refs.upstream?.value === source
    || installation.source_refs.mirror?.value === source;
}

function isSlugOnly(entry: ProvenanceLedgerEntry): boolean {
  return Boolean(entry.selector.slug)
    && !entry.selector.installation_id
    && !entry.selector.path
    && !entry.selector.source
    && !entry.content_hash;
}

function emptyLedger(configured: boolean, ledgerPath?: string): ProvenanceLedgerSnapshot {
  return {
    configured,
    path: ledgerPath,
    state_scope: "app_owned",
    storage_policy: {
      stored_inside_skill_folder: false,
      stored_inside_target_project_by_default: false
    },
    entries: [],
    summary: {
      resolved: 0,
      ambiguous: 0,
      unresolved: 0,
      stale: 0
    }
  };
}

function countStatus(
  entries: ProvenanceLedgerSnapshot["entries"],
  status: ProvenanceLedgerStatus
): number {
  return entries.filter((entry) => entry.status === status).length;
}
