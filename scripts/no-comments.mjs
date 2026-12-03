import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import { CHECKED_PATHS, ratchet } from "./ratchet.mjs";

const SOURCE = /\.(c|m)?[jt]sx?$/;
const SKIPPED = new Set(["node_modules", "dist"]);
const LINK = /github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+|rfc-editor\.org\/|\bRFC \d+\b/;
const LEGAL = /copyright|SPDX-License-Identifier/i;
const EXCEPTION = /^oxlint-disable(-next-line)? [\w/-]+(, [\w/-]+)* -- RULES\.md exception E\d+: \S/;
const KEEP_LIST = 'legal headers, prettier-ignore, public API doc comments on exports, issue or RFC links, "External constraint:" notes, and existing documented lint exceptions';

const sources = (path) => {
  if (!existsSync(path)) return [];
  if (statSync(path).isFile()) return SOURCE.test(path) ? [path] : [];
  return readdirSync(path)
    .filter((name) => !SKIPPED.has(name))
    .flatMap((name) => sources(join(path, name)));
};

const kept = (comment, source) => {
  const text = comment.value.trim();
  if (text.startsWith("prettier-ignore")) return true;
  if (EXCEPTION.test(text)) return true;
  if (LINK.test(text)) return true;
  if (text.startsWith("External constraint:")) return true;
  if (comment.type === "Block" && LEGAL.test(text) && source.slice(0, comment.start).replace(/^#!.*\n/, "").trim() === "") return true;
  return comment.type === "Block" && comment.value.startsWith("*") && /^\s*export\s/.test(source.slice(comment.end));
};

const fixFor = (comment) => {
  const text = comment.value.trim();
  if (text.startsWith("oxlint-disable") || text.startsWith("eslint-disable"))
    return "fix the lint error, or ask a maintainer about a documented exception (reason, expiry, and approver)";
  if (text.startsWith("@ts-")) return "fix the type error instead of silencing it";
  return `delete it; if it guards a constraint, make that a type, runtime check, test or lint. Kept: ${KEEP_LIST}`;
};

const findings = CHECKED_PATHS.flatMap(sources).flatMap((file) => {
  const source = readFileSync(file, "utf8");
  const { comments, program } = parseSync(file, source);
  return comments
    .filter((comment) => comment.start !== program.hashbang?.start)
    .filter((comment) => !kept(comment, source))
    .map((comment) => ({
      rule: "no-comments",
      file,
      line: source.slice(0, comment.start).split("\n").length,
      text: source.slice(comment.start, comment.end).split("\n")[0] ?? "",
      fix: fixFor(comment),
    }));
});

process.exit(ratchet(findings, ["no-comments"], { script: "check:comments", update: process.argv.includes("--update") }));
