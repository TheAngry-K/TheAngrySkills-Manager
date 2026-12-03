import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CHECKED_PATHS, ratchet } from "./ratchet.mjs";

const FIX = {
  "typescript/no-explicit-any": "use `unknown` and narrow it with a schema or a type guard",
  "typescript/consistent-type-assertions": "narrow with a type guard or a parser instead of `as`; `satisfies` checks a literal without asserting",
};

const oxlint = fileURLToPath(new URL("../node_modules/.bin/oxlint", import.meta.url));
const run = spawnSync(oxlint, ["-c", ".oxlintrc.json", "--format", "json", ...CHECKED_PATHS], { encoding: "utf8", maxBuffer: 1 << 28 });
if (!run.stdout.startsWith("{")) {
  console.error(`oxlint did not report:\n${run.stdout}${run.stderr}`);
  process.exit(2);
}

const findings = JSON.parse(run.stdout).diagnostics.map((diagnostic) => {
  const rule = diagnostic.code.replace(/^typescript\((.+)\)$/, "typescript/$1");
  return {
    rule,
    file: diagnostic.filename.replace(/^\.\//, ""),
    line: diagnostic.labels[0]?.span.line ?? 0,
    text: diagnostic.message,
    fix: FIX[rule] ?? diagnostic.help,
  };
});

process.exit(ratchet(findings, Object.keys(FIX), { script: "lint", update: process.argv.includes("--update") }));
