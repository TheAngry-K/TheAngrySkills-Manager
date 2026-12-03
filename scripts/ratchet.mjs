import { existsSync, readFileSync, writeFileSync } from "node:fs";

const extraPaths = new URL("./check-paths.local.json", import.meta.url);
const localChecks = existsSync(extraPaths) ? JSON.parse(readFileSync(extraPaths, "utf8")) : [];
export const CHECKED_PATHS = ["src", "tests", "scripts", "integrations", ...localChecks];

const BASELINE = "rules-baseline.json";

const tally = (findings) => {
  const counts = {};
  for (const { rule, file } of findings) {
    counts[rule] ??= {};
    counts[rule][file] = (counts[rule][file] ?? 0) + 1;
  }
  return counts;
};

const sorted = (counts) => Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));

export const ratchet = (findings, rules, { script, update }) => {
  const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
  const current = tally(findings);
  const over = [];
  const under = [];
  for (const rule of rules) {
    const allowed = baseline[rule] ?? {};
    const now = current[rule] ?? {};
    for (const file of new Set([...Object.keys(allowed), ...Object.keys(now)])) {
      const entry = { rule, file, allowed: allowed[file] ?? 0, now: now[file] ?? 0 };
      if (entry.now > entry.allowed) over.push(entry);
      if (entry.now < entry.allowed) under.push(entry);
    }
  }

  for (const { rule, file, allowed, now } of over) {
    console.error(`${file}: ${now} ${rule}, and ${BASELINE} allows ${allowed}. A file not in the baseline allows 0.`);
    for (const finding of findings.filter((f) => f.rule === rule && f.file === file))
      console.error(`  ${finding.file}:${finding.line}: ${finding.text}\n    fix: ${finding.fix}`);
  }

  if (update) {
    if (over.length > 0) {
      console.error(`\n${BASELINE} only goes down. Fix the ${over.length} file(s) above before lowering it.`);
      return 1;
    }
    for (const rule of rules) baseline[rule] = sorted(current[rule] ?? {});
    writeFileSync(BASELINE, `${JSON.stringify(sorted(baseline), null, 2)}\n`);
    console.log(`${script}: ${BASELINE} lowered to the current counts for ${rules.join(", ")}`);
    return 0;
  }

  for (const { rule, file, allowed, now } of under)
    console.error(`${file}: ${rule} is down to ${now} from ${allowed}. Lower the baseline: npm run ${script} -- --update`);
  if (over.length > 0 || under.length > 0) {
    console.error(`\n${script}: ${over.length} file(s) over ${BASELINE}, ${under.length} under it. See CONTRIBUTING.md for the project checks.`);
    return 1;
  }
  console.log(`${script}: ${findings.length} known finding(s), none new`);
  return 0;
};
