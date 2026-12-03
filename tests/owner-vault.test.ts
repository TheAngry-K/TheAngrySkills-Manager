import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { callTool, cli, post, rpc, startDaemon } from './fixtures/gateway.js';

type Ctx = { vault: string; outside: string; port: number; token: string; dir: string; harnessId: string };

async function digestTree(root: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (dir: string) => {
    for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const stat = await fs.lstat(full);
      hash.update(`${path.relative(root, full)}\0${stat.mode}\0${stat.size}\0${stat.mtimeMs}\0`);
      if (entry.isDirectory()) await walk(full);
    }
  };
  await walk(root);
  return hash.digest('hex');
}

async function withVault(run: (ctx: Ctx) => Promise<void>) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'owner-vault-'));
  const vault = path.join(base, 'vault');
  const outside = path.join(base, 'outside');
  const dir = path.join(base, 'gateway');
  await fs.mkdir(vault);
  await fs.mkdir(outside);
  const write = async (file: string, content: string | Buffer) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  await write(path.join(outside, 'secret.txt'), 'outside-secret');
  await write(path.join(vault, 'alpha-design', 'SKILL.md'), '---\nname: alpha-design\ndescription: Polish landing page typography and layout\n---\n# Alpha\nalphabodycanary\n');
  await write(path.join(vault, 'alpha-design', 'refs', 'guide.md'), 'guide text ✓');
  await write(path.join(vault, 'alpha-design', 'assets', 'blob.bin'), Buffer.from([0, 255, 128, 13, 10]));
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(vault, 'alpha-design', 'secret.txt'));
  await write(path.join(vault, 'alpha-design', '.env'), 'API_KEY=dotfile-secret');
  await write(path.join(vault, 'alpha-design', '.hidden-dir', 'token.txt'), 'dotdir-secret');
  await write(path.join(vault, 'beta-security', 'SKILL.md'),
    '﻿---\nname: "beta-security"\ndescription: >\n  Audit authentication flows\n  and threat models.\nmetadata:\n  type: security\n---\nbetabodycanary\n');
  await write(path.join(outside, 'gamma-real', 'SKILL.md'), '---\nname: gamma-linked\ndescription: A skill whose folder is a symlink\n---\ngammabodycanary\n');
  await write(path.join(outside, 'gamma-real', 'notes.txt'), 'gamma notes');
  await fs.symlink(path.join(outside, 'gamma-real'), path.join(vault, 'gamma-link'));
  await fs.mkdir(path.join(vault, 'delta-empty'));
  await fs.mkdir(path.join(vault, 'eta-linkskill'));
  await write(path.join(outside, 'elsewhere.md'), '---\nname: eta-linkskill\ndescription: a SKILL.md that is a symlink\n---\nlinkedbody\n');
  await fs.symlink(path.join(outside, 'elsewhere.md'), path.join(vault, 'eta-linkskill', 'SKILL.md'));
  await fs.writeFile(path.join(vault, 'README.md'), 'not a skill');
  for (let i = 0; i < 25; i++) await write(path.join(vault, `bulk-${i}`, 'SKILL.md'), `---\nname: bulk-${i}\ndescription: bulkword number ${i}\n---\nbulk\n`);
  await write(path.join(vault, 'epsilon-big', 'SKILL.md'), '---\nname: epsilon-big\ndescription: too large\n---\n' + 'x'.repeat(1024 * 1024 + 10));
  await write(path.join(vault, '.hidden', 'SKILL.md'), '---\nname: hidden\ndescription: should never be served\n---\n');

  const enrolled = cli(['enroll', '--gateway-dir', dir, '--mode', 'owner-vault', '--host', 'claude', '--vault-root', vault]);
  assert.equal(enrolled.exit, 0, JSON.stringify(enrolled.body));
  const daemon = await startDaemon(dir);
  try {
    await run({ vault, outside, port: daemon.port, token: enrolled.body.token, dir, harnessId: enrolled.body.harness_id });
  } finally {
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
    await fs.rm(base, { recursive: true, force: true });
  }
}

const structured = (reply: { json: any }) => reply.json.result.structuredContent;

test('owner-vault mode says plainly that it is read-only, ungoverned and uncertified', async () => {
  await withVault(async ({ port, token }) => {
    const init = await post(port, rpc('initialize', { protocolVersion: '2024-11-05' }), { token });
    assert.match(init.json.result.instructions, /Ungoverned and uncertified/);
    const tools = await post(port, rpc('tools/list'), { token });
    // explain is the governed decision trace: the vault has no decisions, so it is not offered, and calling it is refused
    assert.deepEqual(tools.json.result.tools.map((t: { name: string }) => t.name), ['search', 'describe', 'load', 'read_resource', 'catalog']);
    for (const tool of tools.json.result.tools) assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.ok((await callTool(port, token, 'explain', { decision_ref: 'x' })).json.error, 'explain is not a vault tool');
    for (const result of [
      structured(await callTool(port, token, 'search', { query: 'design' })),
      structured(await callTool(port, token, 'load', { handle: 'v:' + '0'.repeat(24) })),
    ]) {
      assert.equal(result.mode, 'owner_vault');
      assert.equal(result.governed, false);
      assert.equal(result.certified, false);
    }
  });
});

test('search ranks by name and description, reads folded frontmatter and skips what is not a skill', async () => {
  await withVault(async ({ port, token }) => {
    const layout = structured(await callTool(port, token, 'search', { query: 'landing page typography' }));
    assert.equal(layout.candidates[0].name, 'alpha-design');
    assert.equal(layout.total_skills, 28, 'alpha, beta, the symlinked gamma and 25 bulk skills; not the empty, oversize, hidden or symlinked-SKILL.md folders');
    const audit = structured(await callTool(port, token, 'search', { query: 'audit authentication' }));
    assert.equal(audit.candidates[0].name, 'beta-security');
    assert.equal(audit.candidates[0].description, 'Audit authentication flows and threat models.');
    assert.equal(audit.candidates[0].type, 'security');
    const names = structured(await callTool(port, token, 'search', { query: 'skill folder symlink too large hidden empty' })).candidates.map((c: { name: string }) => c.name);
    assert.deepEqual(names.filter((n: string) => ['epsilon-big', 'hidden', 'delta-empty'].includes(n)), []);
    assert.equal(names.includes('gamma-linked'), true);
    assert.deepEqual(structured(await callTool(port, token, 'search', { query: 'zzzzqqqq' })).candidates, []);
    const prefix = structured(await callTool(port, token, 'search', { query: 'typogr' }));
    assert.equal(prefix.candidates[0].name, 'alpha-design', 'a word prefix still finds it');
  });
});

test('describe, load and read_resource serve the skill and its files, never what a symlink points outside', async () => {
  await withVault(async ({ port, token, vault }) => {
    const before = await digestTree(vault);
    const handle = structured(await callTool(port, token, 'search', { query: 'alpha-design' })).candidates[0].handle;
    const described = structured(await callTool(port, token, 'describe', { handle })).candidate;
    assert.deepEqual(described.resources.map((r: { path: string }) => r.path).sort(), ['assets/blob.bin', 'refs/guide.md'], 'no symlink, dotfile or dot-directory is listed');
    assert.ok(!JSON.stringify(described).includes('dotfile-secret'));
    assert.ok(!JSON.stringify(described).includes(vault), 'no filesystem paths in responses');
    const loaded = structured(await callTool(port, token, 'load', { handle }));
    assert.match(loaded.body, /alphabodycanary/);
    assert.equal(loaded.folder, 'alpha-design', 'load names the vault folder, a name and not a path');
    const byPath = (p: string) => described.resources.find((r: { path: string }) => r.path === p).handle;
    const text = structured(await callTool(port, token, 'read_resource', { handle: byPath('refs/guide.md') }));
    assert.deepEqual([text.encoding, text.content], ['utf8', 'guide text ✓']);
    const binary = structured(await callTool(port, token, 'read_resource', { handle: byPath('assets/blob.bin') }));
    assert.deepEqual([binary.encoding, Buffer.from(binary.content, 'base64')], ['base64', Buffer.from([0, 255, 128, 13, 10])]);
    assert.equal(await digestTree(vault), before, 'serving the vault changes nothing in it');

    const gamma = structured(await callTool(port, token, 'search', { query: 'gamma-linked' })).candidates[0].handle;
    const gammaFiles = structured(await callTool(port, token, 'describe', { handle: gamma })).candidate.resources;
    assert.deepEqual(gammaFiles.map((r: { path: string }) => r.path), ['notes.txt']);
    assert.equal(structured(await callTool(port, token, 'read_resource', { handle: gammaFiles[0].handle })).content, 'gamma notes');
    const gammaLoaded = structured(await callTool(port, token, 'load', { handle: gamma }));
    assert.deepEqual([gammaLoaded.name, gammaLoaded.folder], ['gamma-linked', 'gamma-link'], 'the folder is the vault entry, which can differ from the skill name');
  });
});

test('a listed resource swapped for a symlink out of the skill is refused', async () => {
  await withVault(async ({ port, token, vault, outside }) => {
    const handle = structured(await callTool(port, token, 'search', { query: 'alpha-design' })).candidates[0].handle;
    const guide = structured(await callTool(port, token, 'describe', { handle })).candidate.resources.find((r: { path: string }) => r.path === 'refs/guide.md').handle;
    await fs.rm(path.join(vault, 'alpha-design', 'refs', 'guide.md'));
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(vault, 'alpha-design', 'refs', 'guide.md'));
    const reply = structured(await callTool(port, token, 'read_resource', { handle: guide }));
    assert.equal(reply.status, 'not_found');
    assert.ok(!JSON.stringify(reply).includes('outside-secret'));
  });
});

test('a skill added after the daemon started is found without a restart', async () => {
  await withVault(async ({ port, token, vault }) => {
    assert.deepEqual(structured(await callTool(port, token, 'search', { query: 'newcomer' })).candidates, []);
    await fs.mkdir(path.join(vault, 'zeta-new'));
    await fs.writeFile(path.join(vault, 'zeta-new', 'SKILL.md'), '---\nname: zeta-new\ndescription: A newcomer skill\n---\nzetabody\n');
    await new Promise((resolve) => setTimeout(resolve, 1300));
    const found = structured(await callTool(port, token, 'search', { query: 'newcomer' }));
    assert.equal(found.candidates[0].name, 'zeta-new');
    await fs.rm(path.join(vault, 'zeta-new'), { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.deepEqual(structured(await callTool(port, token, 'search', { query: 'newcomer' })).candidates, [], 'and gone again when removed');
  });
});

test('bad queries, handles and limits get an invalid_request or not_found, never a crash or a path', async () => {
  await withVault(async ({ port, token }) => {
    assert.equal(structured(await callTool(port, token, 'search', { query: '   ' })).status, 'invalid_request');
    assert.equal(structured(await callTool(port, token, 'search', { query: 'x'.repeat(300) })).status, 'invalid_request');
    assert.equal(structured(await callTool(port, token, 'search', {})).status, 'invalid_request');
    assert.equal(structured(await callTool(port, token, 'search', { query: 'bulkword', limit: 1000 })).candidates.length, 20, 'limit is capped at 20');
    assert.equal(structured(await callTool(port, token, 'search', { query: 'bulkword' })).candidates.length, 10, 'default limit is 10');
    assert.equal(structured(await callTool(port, token, 'search', { query: 'bulkword', limit: -5 })).candidates.length, 10, 'a nonsense limit falls back to the default');
    assert.equal(structured(await callTool(port, token, 'search', { query: 'alpha design security skill', limit: 1 })).candidates.length, 1);
    for (const handle of ['../../etc/passwd', 'v:short', 'r:' + 'g'.repeat(24), 'v:' + '0'.repeat(24), 42, null]) {
      for (const tool of ['describe', 'load', 'read_resource']) {
        const reply = structured(await callTool(port, token, tool, { handle }));
        assert.equal(reply.status, 'not_found', `${tool} ${String(handle)}`);
      }
    }
    const skillHandle = structured(await callTool(port, token, 'search', { query: 'alpha-design' })).candidates[0].handle;
    assert.equal(structured(await callTool(port, token, 'read_resource', { handle: skillHandle })).status, 'not_found', 'a skill handle is not a resource handle');
    assert.equal(structured(await callTool(port, token, 'load', { handle: 'r:' + '0'.repeat(24) })).status, 'not_found');
    assert.equal((await post(port, rpc('tools/call', { name: 'delete_everything', arguments: {} }), { token })).json.error.message, 'invalid_request');
  });
});

test('owner-vault enrolment takes a vault root and nothing from the governed mode', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'owner-vault-cli-'));
  try {
    const dir = path.join(base, 'gateway');
    const vault = path.join(base, 'vault');
    await fs.mkdir(vault);
    await fs.writeFile(path.join(base, 'file.txt'), 'x');
    const enroll = (...extra: string[]) => cli(['enroll', '--gateway-dir', dir, '--mode', 'owner-vault', '--host', 'claude', ...extra]);
    assert.equal(enroll().body.reason, 'invalid_arguments', 'a vault root is required');
    assert.equal(enroll('--vault-root', vault, '--config', 'c').body.reason, 'invalid_arguments', 'no governed flags');
    assert.equal(enroll('--vault-root', vault, '--fixture-mode').body.reason, 'invalid_arguments');
    assert.equal(enroll('--vault-root', path.join(base, 'file.txt')).exit, 1, 'a file is not a vault');
    assert.equal(enroll('--vault-root', path.join(base, 'missing')).exit, 1);
    assert.equal(cli(['enroll', '--gateway-dir', dir, '--mode', 'bogus', '--host', 'claude', '--vault-root', vault]).body.reason, 'invalid_arguments');
    const ok = enroll('--vault-root', vault);
    assert.equal(ok.exit, 0);
    assert.deepEqual([ok.body.governed, ok.body.certified, ok.body.mode], [false, false, 'owner_vault']);
    const listed = cli(['list', '--gateway-dir', dir]);
    assert.deepEqual(listed.body.harnesses.map((h: { mode: string }) => h.mode), ['owner_vault']);
    assert.ok(!JSON.stringify(listed.body).includes(vault), 'listing does not print the vault path');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('a listed resource whose parent folder is swapped for a symlink out of the skill is refused', async () => {
  await withVault(async ({ port, token, vault, outside }) => {
    const handle = structured(await callTool(port, token, 'search', { query: 'alpha-design' })).candidates[0].handle;
    const guide = structured(await callTool(port, token, 'describe', { handle })).candidate.resources.find((r: { path: string }) => r.path === 'refs/guide.md').handle;
    await fs.mkdir(path.join(outside, 'refs'));
    await fs.writeFile(path.join(outside, 'refs', 'guide.md'), 'parent-swap-secret');
    await fs.rename(path.join(vault, 'alpha-design', 'refs'), path.join(vault, 'alpha-design', 'refs-moved'));
    await fs.symlink(path.join(outside, 'refs'), path.join(vault, 'alpha-design', 'refs'));
    const reply = structured(await callTool(port, token, 'read_resource', { handle: guide }));
    assert.equal(reply.status, 'not_found');
    assert.ok(!JSON.stringify(reply).includes('parent-swap-secret'));
  });
});

test('thousands of non-skill entries do not use up the room for real skills', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'owner-vault-many-'));
  try {
    const vault = path.join(base, 'vault');
    const dir = path.join(base, 'gateway');
    await fs.mkdir(vault);
    await Promise.all(Array.from({ length: 2100 }, (_, i) => fs.writeFile(path.join(vault, `a${String(i).padStart(4, '0')}`), 'not a skill')));
    await fs.mkdir(path.join(vault, 'z-skill'));
    await fs.writeFile(path.join(vault, 'z-skill', 'SKILL.md'), '---\nname: z-skill\ndescription: last in the listing\n---\nz\n');
    const enrolled = cli(['enroll', '--gateway-dir', dir, '--mode', 'owner-vault', '--host', 'claude', '--vault-root', vault]);
    const daemon = await startDaemon(dir);
    try {
      const found = structured(await callTool(daemon.port, enrolled.body.token, 'search', { query: 'z-skill' }));
      assert.equal(found.total_skills, 1);
      assert.equal(found.candidates[0].name, 'z-skill');
    } finally {
      daemon.child.kill('SIGTERM');
      await new Promise((resolve) => daemon.child.once('exit', resolve));
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('more vault roots than the daemon keeps cached are all still served', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'owner-vault-roots-'));
  try {
    const dir = path.join(base, 'gateway');
    const tokens: string[] = [];
    for (let i = 0; i < 11; i++) {
      const vault = path.join(base, `vault-${i}`);
      await fs.mkdir(path.join(vault, `skill-${i}`), { recursive: true });
      await fs.writeFile(path.join(vault, `skill-${i}`, 'SKILL.md'), `---\nname: skill-${i}\ndescription: number${i}word\n---\nbody${i}\n`);
      tokens.push(cli(['enroll', '--gateway-dir', dir, '--mode', 'owner-vault', '--host', `h${i}`, '--vault-root', vault]).body.token);
    }
    const daemon = await startDaemon(dir);
    try {
      for (const round of [0, 1]) {
        for (let i = 0; i < 11; i++) {
          const found = structured(await callTool(daemon.port, tokens[i]!, 'search', { query: `number${i}word` }));
          assert.equal(found.candidates[0]?.name, `skill-${i}`, `round ${round} root ${i}`);
          assert.equal(found.total_skills, 1);
        }
      }
    } finally {
      daemon.child.kill('SIGTERM');
      await new Promise((resolve) => daemon.child.once('exit', resolve));
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});


// ---- what was adopted from executor.sh, adapted: payload caps, load with files, names, errors that say what to do, scopes ----

test('search caps each description and says how many more matched; the client protocol version is echoed', async () => {
  await withVault(async ({ port, token }) => {
    const init = await post(port, rpc('initialize', { protocolVersion: '2025-06-18' }), { token });
    assert.equal(init.json.result.protocolVersion, '2025-06-18');
    const old = await post(port, rpc('initialize', { protocolVersion: '1999-01-01' }), { token });
    assert.equal(old.json.result.protocolVersion, '2024-11-05', 'an unknown version gets the oldest one we speak');
    const found = structured(await callTool(port, token, 'search', { query: 'bulkword', limit: 3 }));
    assert.equal(found.candidates.length, 3);
    assert.equal(found.remaining, 22);
    assert.equal(found.scope, 'all');
    const empty = structured(await callTool(port, token, 'search', { query: '' }));
    assert.equal(empty.status, 'invalid_request');
    assert.equal(empty.reason, 'query_required');
    assert.match(empty.next, /search/);
  });
});

test('load returns the skill with its revision and files, by handle or by name; a miss names the closest skills', async () => {
  await withVault(async ({ port, token }) => {
    const [hit] = structured(await callTool(port, token, 'search', { query: 'landing typography' })).candidates;
    const loaded = structured(await callTool(port, token, 'load', { handle: hit.handle }));
    assert.match(loaded.body, /alphabodycanary/);
    assert.match(loaded.revision, /^[0-9a-f]{32}$/);
    assert.deepEqual(loaded.resources.map((r: { path: string }) => r.path).sort(), ['assets/blob.bin', 'refs/guide.md']);
    assert.equal(loaded.resources_total, 2);
    const byName = structured(await callTool(port, token, 'load', { name: 'Alpha-Design' }));
    assert.equal(byName.handle, hit.handle);
    const miss = structured(await callTool(port, token, 'load', { name: 'alpha-desig' }));
    assert.equal(miss.reason, 'unknown_name');
    assert.deepEqual(miss.closest, ['alpha-design']);
    const none = structured(await callTool(port, token, 'describe', {}));
    assert.equal(none.reason, 'handle_or_name_required');
  });
});

test('a handle to a skill that changed is told apart from a wrong one, and points at the current handle', async () => {
  await withVault(async ({ port, token, vault }) => {
    const [hit] = structured(await callTool(port, token, 'search', { query: 'landing typography' })).candidates;
    await fs.writeFile(path.join(vault, 'alpha-design', 'SKILL.md'), '---\nname: alpha-design\ndescription: Polish landing page typography and layout\n---\n# Alpha v2\n');
    await new Promise((resolve) => setTimeout(resolve, 1100)); // the vault rescans at most once a second
    const stale = structured(await callTool(port, token, 'load', { handle: hit.handle }));
    assert.equal(stale.status, 'not_found');
    assert.equal(stale.reason, 'stale_handle');
    assert.notEqual(stale.current_handle, hit.handle);
    assert.match(structured(await callTool(port, token, 'load', { handle: stale.current_handle })).body, /Alpha v2/);
    const wrong = structured(await callTool(port, token, 'load', { handle: 'v:' + '1'.repeat(24) }));
    assert.equal(wrong.reason, 'unknown_handle');
  });
});

test('a harness scope narrows search, catalog and load to its skills; out of scope reads as unknown; clearing restores the vault', async () => {
  await withVault(async ({ port, token, dir, harnessId }) => {
    const scope = (...args: string[]) => cli(['scope', '--gateway-dir', dir, '--harness-id', harnessId, ...args]);
    const [beta] = structured(await callTool(port, token, 'search', { query: 'authentication threat' })).candidates;
    const preview = scope('--action', 'set', '--skill', 'alpha-design');
    assert.equal(preview.body.status, 'preview');
    assert.equal(structured(await callTool(port, token, 'search', { query: 'bulkword' })).candidates.length > 0, true, 'a preview changes nothing');
    const set = scope('--action', 'set', '--skill', 'alpha-design', '--category', 'security', '--apply');
    assert.equal(set.exit, 0, JSON.stringify(set.body));
    assert.equal(set.body.reaches, 2, 'alpha-design by folder, beta-security by its category');
    const found = structured(await callTool(port, token, 'search', { query: 'bulkword' }));
    assert.equal(found.candidates.length, 0);
    assert.equal(found.scope, 'selected');
    assert.equal(found.total_skills, 2);
    assert.equal(structured(await callTool(port, token, 'load', { name: 'bulk-3' })).reason, 'unknown_name');
    assert.match(structured(await callTool(port, token, 'load', { handle: beta.handle })).body, /betabodycanary/);
    assert.equal(scope('--action', 'remove', '--category', 'security', '--apply').exit, 0);
    const gone = structured(await callTool(port, token, 'load', { handle: beta.handle }));
    assert.equal(gone.reason, 'unknown_handle', 'out of scope is not told apart from unknown');
    const init = await post(port, rpc('initialize', { protocolVersion: '2025-06-18' }), { token });
    assert.match(init.json.result.instructions, /1 skill/);
    assert.equal(scope('--action', 'show').body.reaches, 1);
    assert.equal(scope('--action', 'clear', '--apply').exit, 0);
    assert.ok(structured(await callTool(port, token, 'search', { query: 'bulkword' })).candidates.length > 0);
    assert.equal(scope('--action', 'set', '--skill', 'no-such-skill', '--apply').body.reason, 'skill_names_unresolved');
  });
});

test('an unreadable scope shows the harness nothing, never the whole vault', async () => {
  await withVault(async ({ port, token, dir, harnessId }) => {
    await fs.mkdir(path.join(dir, 'scopes'), { mode: 0o700 });
    await fs.writeFile(path.join(dir, 'scopes', `${harnessId}.json`), '{not json', { mode: 0o600 });
    const found = structured(await callTool(port, token, 'search', { query: 'bulkword' }));
    assert.equal(found.candidates.length, 0);
    assert.equal(found.total_skills, 0);
  });
});

test('scope suggest starts a scope from what this harness itself loaded', async () => {
  await withVault(async ({ port, token, dir, harnessId }) => {
    const scope = (...args: string[]) => cli(['scope', '--gateway-dir', dir, '--harness-id', harnessId, ...args]);
    const [alpha] = structured(await callTool(port, token, 'search', { query: 'landing typography' })).candidates;
    await callTool(port, token, 'load', { handle: alpha.handle });
    await new Promise((resolve) => setTimeout(resolve, 300)); // the recorder opens its store on the first use
    await callTool(port, token, 'load', { handle: alpha.handle });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const whole = scope('--action', 'suggest');
    assert.equal(whole.exit, 0, JSON.stringify(whole.body));
    assert.deepEqual(whole.body.used.map((row: { name: string }) => row.name), ['alpha-design']);
    assert.match(whole.body.apply_with, /--action set --skill alpha-design --apply/);
    assert.equal(scope('--action', 'set', '--skill', 'beta-security', '--apply').exit, 0);
    const narrowed = scope('--action', 'suggest', '--days', '7');
    assert.deepEqual(narrowed.body.suggest_add.map((row: { name: string }) => row.name), ['alpha-design'], 'used, but outside the scope now');
    assert.equal(scope('--action', 'show', '--days', '7').body.reason, 'window_only_for_suggest');
  });
});
