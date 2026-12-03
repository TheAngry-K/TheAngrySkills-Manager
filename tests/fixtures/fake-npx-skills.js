#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";

const targetRoot = process.env.THEANGRYSKILLS_FAKE_TARGET_ROOT;

if (!targetRoot) {
  console.error("THEANGRYSKILLS_FAKE_TARGET_ROOT is required");
  process.exit(2);
}

const newSkillPath = path.join(targetRoot, "observed-new");
await fs.mkdir(newSkillPath, { recursive: true });
await fs.writeFile(
  path.join(newSkillPath, "SKILL.md"),
  [
    "---",
    "name: Observed New",
    "description: Fixture skill created by fake npx skills.",
    "source: theangryskills/observed-new",
    "---",
    "# Observed New",
    "",
    "Created by a fake command in a temp fixture root."
  ].join("\n"),
  "utf8"
);

await fs.appendFile(
  path.join(targetRoot, "codex-alpha", "SKILL.md"),
  "\nFake handoff mutation line.\n",
  "utf8"
);

await fs.rm(path.join(targetRoot, "duplicate-tool"), { recursive: true, force: true });

console.log("fake npx skills completed");
