#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const nameLengthBounds = (text) => {
  const lines = text.split("\n");
  const found = [];
  let offset = 0;
  lines.forEach((line, i) => {
    if (/name|folder/i.test(`${lines[i - 1] ?? ""}\n${line}`)) {
      for (const match of line.matchAll(/\.length\s*<=?\s*\d{3,}|\{\d+,\d{3,}\}/g)) found.push({ index: offset + match.index, found: match[0] });
    }
    offset += line.length + 1;
  });
  return found;
};

const rules = [
  {
    name: "one-home",
    owner: "src/home.ts",
    pattern: /\bhomedir\s*\(|\buserInfo\s*\(|\benv\.HOME\b/g,
    fix: "take the home from src/home.ts: hostHome() for where a host keeps its folders (it follows HOME, as the hosts do), trustedAccountHome() for choosing which host binary to trust (HOME must not move it)",
  },
  {
    name: "one-sqlite-opener",
    owner: "src/sqlite.ts",
    pattern: /new DatabaseSync\s*\(/g,
    fix: "open SQLite through src/sqlite.ts: openDatabase(file, { waitMs }) for a file, so every open says how long it waits for another process's lock (node:sqlite waits 0 ms otherwise), or openMemoryDatabase()",
  },
  {
    name: "one-skill-name-limit",
    owner: "src/vault/skill-name.ts",
    find: nameLengthBounds,
    fix: "bound a skill name with maxSkillNameChars from src/vault/skill-name.ts, the one length every boundary shares: a second limit makes a skill the vault serves one the app refuses",
  },
  {
    name: "tests-no-account-hosts",
    scope: "tests",
    pattern: /resolveHostBinary\s*\(\s*["'`](?:codex|claude)["'`]|\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(\s*["'`][^"'`]*\b(?:codex|claude)["'`]/g,
    fix: "a test that runs the account's own codex or claude gives different results on every machine: pass --codex-bin / --claude-bin (or codexBin / claudeBin) naming the stand-in from tests/fixtures/fake-codex.ts or fake-claude.ts",
  },
];

const sourceFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return sourceFiles(full);
  return entry.name.endsWith(".ts") ? [full] : [];
});

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

const given = process.argv.length > 2;
const files = given ? process.argv.slice(2).map((file) => path.resolve(file)) : ["src", "tests"].flatMap((dir) => sourceFiles(path.join(repoRoot, dir)));
const problems = [];
for (const file of files) {
  const shown = path.relative(repoRoot, file);
  const text = readFileSync(file, "utf8");
  for (const rule of rules) {
    if (shown === rule.owner || (!given && !shown.startsWith(`${rule.scope ?? "src"}/`))) continue;
    const hits = rule.find ? rule.find(text) : [...text.matchAll(rule.pattern)].map((hit) => ({ index: hit.index, found: hit[0] }));
    for (const hit of hits) problems.push(`${shown}:${lineOf(text, hit.index)} [${rule.name}] ${hit.found}: ${rule.fix}`);
  }
}
for (const problem of problems) process.stderr.write(`${problem}\n`);
process.exit(problems.length ? 1 : 0);
