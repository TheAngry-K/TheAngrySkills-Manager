import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hostSearchDirs, resolveHostBinary } from "../src/gateway/host-binary.js";

test("the gateway resolves a host from the supported install locations, first match wins, executable files only", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-resolve-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const [first, second] = [path.join(root, "first"), path.join(root, "second")];
  await fs.mkdir(first); await fs.mkdir(second);
  assert.equal(await resolveHostBinary("hermes", [first, second]), null);

  await fs.writeFile(path.join(first, "hermes"), "#!/bin/sh\n", { mode: 0o644 });
  assert.equal(await resolveHostBinary("hermes", [first, second]), null, "a non-executable file is not a host");
  await fs.mkdir(path.join(second, "hermes"));
  assert.equal(await resolveHostBinary("hermes", [first, second]), null, "a directory is not a host");
  await fs.rm(path.join(second, "hermes"), { recursive: true });

  const real = path.join(second, "real-hermes");
  await fs.writeFile(real, "#!/bin/sh\n", { mode: 0o755 });
  await fs.symlink(real, path.join(second, "hermes"));
  assert.equal(await resolveHostBinary("hermes", [first, second]), real, "symlinks resolve to the real file");
  await fs.chmod(path.join(first, "hermes"), 0o755);
  assert.equal(await resolveHostBinary("hermes", [first, second]), path.join(first, "hermes"), "an earlier directory wins");
});

test("the search list reaches the home-directory install locations and ignores relative entries", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-home-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  for (const [dir, name] of [[".local/bin", "hermes"], [".npm-global/bin", "openclaw"]] as const) {
    await fs.mkdir(path.join(home, dir), { recursive: true });
    await fs.writeFile(path.join(home, dir, name), "#!/bin/sh\n", { mode: 0o755 });
  }
  const dirs = hostSearchDirs(home).filter((dir) => dir.startsWith(home + path.sep));
  assert.ok(dirs.every((dir) => path.isAbsolute(dir)));
  assert.equal(await resolveHostBinary("hermes", dirs), path.join(home, ".local/bin/hermes"));
  assert.equal(await resolveHostBinary("openclaw", dirs), path.join(home, ".npm-global/bin/openclaw"));
  await fs.mkdir(path.join(home, ".openclaw/bin"), { recursive: true });
  await fs.writeFile(path.join(home, ".openclaw/bin/openclaw"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(await resolveHostBinary("openclaw", dirs), path.join(home, ".openclaw/bin/openclaw"));

  const relativeRoot = path.relative(process.cwd(), path.join(home, ".local/bin"));
  assert.equal(await resolveHostBinary("hermes", [relativeRoot]), null, "a relative directory must never be searched");
  assert.ok(hostSearchDirs(null).every((dir) => path.isAbsolute(dir)), "no home directory still yields only absolute roots");
});

test("the HOME and PATH environment variables cannot move the search roots", async (t) => {
  const fakeHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "host-fake-env-")));
  t.after(() => fs.rm(fakeHome, { recursive: true, force: true }));
  await fs.mkdir(path.join(fakeHome, ".local/bin"), { recursive: true });
  await fs.writeFile(path.join(fakeHome, ".local/bin/openclaw"), "#!/bin/sh\n", { mode: 0o755 });
  const expected = hostSearchDirs();
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  process.env.HOME = fakeHome;
  process.env.PATH = path.join(fakeHome, ".local/bin");
  try {
    assert.deepEqual(hostSearchDirs(), expected);
    assert.ok(!hostSearchDirs().some((dir) => dir.startsWith(fakeHome)));
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
  }
});
