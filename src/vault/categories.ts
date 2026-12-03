/**
 * The fixed list of skill categories the digest is made of. A skill gets exactly one, or "unclassified". The order of
 * precedence is: a `metadata.type` the skill declares itself (when it names one of these), then a deterministic keyword
 * rule with a confidence, else unclassified. Skill files are never edited to say so.
 */
export const unclassified = "unclassified";

type Category = { id: string; label: string; keywords: readonly string[] };

export const categories: readonly Category[] = [
  { id: "planning-specs", label: "plans, specs, tickets, triage", keywords: ["plan", "plans", "spec", "specs", "prd", "roadmap", "grill", "interview", "ticket", "tickets", "issue", "issues", "triage", "strategy", "requirements", "tracker"] },
  { id: "code-review-qa", label: "review, tests, debugging, audits", keywords: ["review", "audit", "qa", "test", "tests", "testing", "tdd", "verify", "bug", "debug", "debugging", "regression", "lint", "quality", "slop", "refactor"] },
  { id: "git-ci-release", label: "git, PRs, CI, release", keywords: ["pr", "pull", "merge", "rebase", "commit", "branch", "ci", "deploy", "release", "ship", "land", "checks", "github", "conflicts"] },
  { id: "frontend-design", label: "UI, design, HTML/CSS", keywords: ["design", "ui", "ux", "css", "html", "frontend", "layout", "typography", "figma", "shadcn", "component", "visual", "landing", "interface", "wireframe", "mockup"] },
  { id: "docs-writing", label: "docs, writing, notes", keywords: ["documentation", "writing", "write", "readme", "humanizer", "prose", "note", "notes", "adr", "glossary", "comms", "document"] },
  { id: "research-knowledge", label: "research, learning, explaining", keywords: ["research", "knowledge", "wiki", "summarize", "learn", "learning", "retrospective", "understand", "explain", "teach", "how"] },
  { id: "agent-orchestration", label: "agents, harnesses, MCP, skills tooling", keywords: ["agent", "agents", "subagent", "harness", "openclaw", "hermes", "codex", "orchestrate", "orchestration", "delegate", "loop", "mcp", "acpx", "router", "skill", "skills", "ralph"] },
  { id: "office-integrations", label: "Google/Slack/Zoom, PDF, Office files", keywords: ["google", "sheets", "slides", "drive", "gmail", "calendar", "slack", "zoom", "pdf", "docx", "xlsx", "pptx", "spreadsheet", "notion", "linear"] },
  { id: "mobile-native", label: "iOS, Swift, native apps", keywords: ["ios", "swift", "swiftui", "android", "xcode", "macos", "native", "simulator", "apple", "intents"] },
  { id: "browser-computer-use", label: "browser and desktop control", keywords: ["browser", "chrome", "cua", "gui", "screenshot", "playwright", "desktop", "computer", "dogfood"] },
  { id: "models-benchmarks", label: "models, benchmarks, performance", keywords: ["benchmark", "eval", "evals", "routing", "latency", "perf", "performance", "vitals"] },
  { id: "infra-devops", label: "infra, setup, operations", keywords: ["infra", "docker", "launchd", "server", "cloud", "ops", "runbook", "incident", "monitoring", "install", "setup", "config", "daemon"] },
  { id: "security", label: "security and secrets", keywords: ["security", "vulnerability", "secrets", "auth", "threat", "owasp", "careful", "freeze"] },
  { id: "workflow-habits", label: "workflow, handoffs, routines", keywords: ["standup", "weekly", "retro", "schedule", "task", "tasks", "productivity", "handoff", "context", "save", "restore", "checkpoint"] },
];

export const categoryIds: readonly string[] = categories.map((category) => category.id);

export type Classification = { category: string; source: "declared" | "rule" | "model" | "operator" | "none"; confidence: number };

/** A rule match needs a clear winner: enough evidence, and at least a point ahead of the runner-up. */
const minScore = 3;
const minLead = 1;
const nameWeight = 3;

/** "reviewing", "reviews" and "reviewed" are all "review": enough stemming for keyword matching, nothing cleverer. */
function stem(word: string): string {
  if (word.length <= 4) return word;
  return word.replace(/(ing|ed|es|s)$/, "");
}

/**
 * `nameWords` and `descriptionWords` are already tokenised by the caller (the same tokeniser the search index uses). Words
 * from the name count three times as much as words from the description, each distinct word once per field.
 */
export function classify(input: { declared: string | null; nameWords: readonly string[]; descriptionWords: readonly string[] }): Classification {
  const declared = input.declared?.trim().toLowerCase();
  if (declared && categoryIds.includes(declared)) return { category: declared, source: "declared", confidence: 1 };
  const nameSet = new Set(input.nameWords.map(stem));
  const descriptionSet = new Set(input.descriptionWords.map(stem));
  const scores = categories.map((category) => {
    let score = 0;
    for (const keyword of new Set(category.keywords.map(stem))) {
      if (nameSet.has(keyword)) score += nameWeight;
      if (descriptionSet.has(keyword)) score += 1;
    }
    return { id: category.id, score };
  }).sort((a, b) => b.score - a.score);
  const [top, second] = [scores[0]!, scores[1]!];
  if (top.score < minScore || top.score - second.score < minLead) return { category: unclassified, source: "none", confidence: 0 };
  return { category: top.id, source: "rule", confidence: Math.round((top.score / (top.score + second.score + 1)) * 100) / 100 };
}

/** The most the digest may take, in characters (about 300 tokens). Tested against the real category list. */
export const digestBudget = 1200;

/**
 * The live digest: how many skills are in the vault and how they split across categories, nothing else. It goes into the
 * MCP `instructions` and the router skill carries only the category names, so the agent knows what kinds of skill exist
 * without ever listing 300 of them.
 */
export function renderDigest(total: number, counts: ReadonlyMap<string, number>): string {
  const listed = categories.map((category) => ({ id: category.id, n: counts.get(category.id) ?? 0 })).filter((entry) => entry.n > 0)
    .sort((a, b) => b.n - a.n || a.id.localeCompare(b.id));
  const parts = listed.map((entry) => `${entry.id} ${entry.n}`);
  const rest = counts.get(unclassified) ?? 0;
  if (rest > 0) parts.push(`${unclassified} ${rest}`);
  return `Vault: ${total} skills. By category: ${parts.join(", ")}. `
    + "catalog(category) lists one category; search(query) finds skills by task. Unlisted skills are still searchable.";
}
