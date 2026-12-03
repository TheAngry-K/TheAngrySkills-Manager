import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installClaude } from '../src/gateway/install.js';
import { identityFromEnroll } from '../src/gateway/install-common.js';
import { installCodex as installCodexDirect } from '../src/gateway/install-codex.js';
import { enrollHarness } from '../src/gateway/registry.js';
import { installCodex } from '../src/gateway/install-codex.js';
import { installHermes } from '../src/gateway/install-hermes.js';
import { installOpenclaw } from '../src/gateway/install-openclaw.js';
import { post, rpc, startDaemon } from './fixtures/gateway.js';
import { fakeClaudeSource } from './fixtures/fake-claude.js';
import { fakeCodexSource } from './fixtures/fake-codex.js';
import { fakeHermesSource } from './fixtures/fake-hermes.js';
import { fakeOpenclawSource } from './fixtures/fake-openclaw.js';

/**
 * The gateway runs on one machine (the "remote" here: a daemon on its own gateway folder, listening on its loopback) and a harness on
 * another reaches it through an SSH tunnel to its own 127.0.0.1. The harness's machine has a state folder and no daemon. One machine
 * stands in for both: what matters is that the token is made by `enroll` on the gateway's side, arrives on standard input, is used by
 * the harness's config, and that nothing is enrolled on the harness's side.
 */
type Setup = { flags: string[]; token: () => Promise<string | null>; skillDir: string; env?: NodeJS.ProcessEnv };
type Target = { name: 'claude' | 'codex' | 'openclaw' | 'hermes'; skip: string | false; setup: (base: string) => Promise<Setup> };
const grab = async (file: string, pattern: RegExp) => pattern.exec(await fs.readFile(file, 'utf8').catch(() => ''))?.[1] ?? null;

const targets: Target[] = [
  {
    name: 'hermes', skip: false,
    async setup(base) {
      const bin = path.join(base, 'hermes');
      await fs.writeFile(bin, fakeHermesSource(process.execPath), { mode: 0o755 });
      const home = path.join(base, 'hermes home');
      return { flags: ['--hermes-home', home, '--hermes-bin', bin], skillDir: path.join(home, 'skills', 'theangry-skills-router'), token: () => grab(path.join(home, '.env'), /^MCP_THEANGRY_SKILLS_API_KEY=([0-9a-f]{64})$/m) };
    },
  },
  {
    name: 'openclaw', skip: false,
    async setup(base) {
      const bin = path.join(base, 'openclaw');
      await fs.writeFile(bin, fakeOpenclawSource(process.execPath), { mode: 0o755 });
      const state = path.join(base, 'openclaw state');
      // the plugin copy and the token file live in the gateway folder this machine keeps its receipts in ('local state' in withMachines)
      const installs = path.join(base, 'local state', 'installs');
      return { flags: ['--openclaw-state-dir', state, '--openclaw-bin', bin], skillDir: path.join(installs, 'openclaw-plugin'), token: () => grab(path.join(installs, 'openclaw.token'), /^([0-9a-f]{64})$/m) };
    },
  },
  {
    name: 'codex', skip: false,
    async setup(base) {
      const bin = path.join(base, 'codex');
      await fs.writeFile(bin, fakeCodexSource(process.execPath), { mode: 0o755 });
      const home = path.join(base, 'codex home');
      await fs.mkdir(home);
      return { flags: ['--codex-home', home, '--codex-bin', bin], skillDir: path.join(home, 'skills', 'theangry-skills'), token: () => grab(path.join(home, 'config.toml'), /Bearer ([0-9a-f]{64})/) };
    },
  },
  {
    name: 'claude', skip: false,
    async setup(base) {
      const bin = path.join(base, 'claude');
      await fs.writeFile(bin, fakeClaudeSource(process.execPath), { mode: 0o755 });
      const dir = path.join(base, 'claude config');
      await fs.mkdir(dir);
      return { flags: ['--claude-config-dir', dir, '--claude-bin', bin], skillDir: path.join(dir, 'skills', 'theangry-skills'), token: () => grab(path.join(dir, '.claude.json'), /Bearer ([0-9a-f]{64})/) };
    },
  },
];

const repoRoot = process.cwd();
const run = (args: string[], input?: string, cwd: string = repoRoot, env: NodeJS.ProcessEnv = {}) => {
  const child = spawnSync(process.execPath, [path.join(repoRoot, 'dist/src/cli.js'), 'v2', 'gateway', ...args, '--json'], { encoding: 'utf8', input: input ?? '', cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  return { exit: child.status, body: JSON.parse(child.stdout), stdout: child.stdout };
};
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function withMachines(name: Target['name'], body: (m: { base: string; remote: string; local: string; port: number; vault: string; enroll: () => { harness_id: string; token: string; stdout: string }; accepted: (token: string) => Promise<number> }) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `remote-install-${name}-`)));
  const vault = path.join(base, 'vault');
  const remote = path.join(base, 'remote gateway');
  const local = path.join(base, 'local state');
  await fs.mkdir(path.join(vault, 'sample-skill'), { recursive: true });
  await fs.writeFile(path.join(vault, 'sample-skill', 'SKILL.md'), '---\nname: sample-skill\ndescription: A sample\n---\nbody\n');
  await fs.mkdir(remote, { mode: 0o700 });
  await fs.mkdir(local, { mode: 0o700 });
  const daemon = await startDaemon(remote);
  try {
    await body({
      base, remote, local, port: daemon.port, vault,
      enroll: () => { const result = run(['enroll', '--gateway-dir', remote, '--host', name, '--mode', 'owner-vault', '--vault-root', vault]); return { harness_id: result.body.harness_id, token: result.body.token, stdout: result.stdout }; },
      accepted: (token) => post(daemon.port, rpc('tools/list'), { token }).then((reply) => reply.status),
    });
  } finally {
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
    await fs.rm(base, { recursive: true, force: true });
  }
}

for (const target of targets) {
  test(`${target.name}: a token made on the gateway's machine is installed here from standard input, nothing is enrolled here, and uninstall leaves it to be revoked there`, { skip: target.skip }, async () => {
    await withMachines(target.name, async (m) => {
      const setup = await target.setup(m.base);
      const common = ['--target', target.name, '--gateway-dir', m.local, ...setup.flags];
      const installArgs = [...common, '--port', String(m.port), '--remote', '--ssh-target', 'me@the-mac'];

      // a preview needs no token and no vault, changes nothing, and says what the harness must keep running
      const preview = run(['install', ...installArgs]);
      assert.equal(preview.exit, 0, preview.stdout);
      assert.equal(preview.body.status, 'preview');
      const kinds = preview.body.changes.map((change: { kind: string }) => change.kind);
      assert.ok(kinds.includes('use_remote_identity') && !kinds.includes('enroll_harness'), kinds.join());
      assert.ok((target.name === 'openclaw' ? preview.body.serve_command : preview.body.skill_md).includes(`ssh -N -L ${m.port}:127.0.0.1:${m.port} me@the-mac`), 'the install names the tunnel to start');
      assert.equal(await exists(setup.skillDir), false);
      assert.deepEqual(run(['list', '--gateway-dir', m.local]).body.harnesses, []);

      // the token is made on the gateway's machine and comes in on standard input
      const identity = m.enroll();
      const done = run(['install', ...installArgs, '--apply'], identity.stdout);
      assert.equal(done.exit, 0, done.stdout);
      assert.equal(done.body.reason, 'installed');
      assert.equal(done.body.remote_note, undefined, 'a finished install has nothing left over to revoke');
      assert.equal(done.stdout.includes(identity.token), false, 'the token is never printed');
      if (target.name === 'openclaw') {
        const config = JSON.parse(await fs.readFile(path.join(m.base, 'openclaw state', 'openclaw.json'), 'utf8'));
        assert.equal(config.plugins.entries['theangry-skills'].config.vaultRoot, undefined);
        assert.equal(JSON.stringify(config).includes(identity.token), false, "OpenClaw's config never holds the token");
        assert.ok(preview.body.changes.some((c: { description: string }) => /remote, so there is no vault on this machine/.test(c.description)), 'the preview says why');
      }
      assert.equal(await setup.token(), identity.token, "the harness's config holds the token the gateway's machine made");
      assert.equal(await m.accepted(identity.token), 200, 'and the gateway accepts it');
      assert.deepEqual(run(['list', '--gateway-dir', m.local]).body.harnesses, [], 'nothing was enrolled here');
      assert.equal(run(['list', '--gateway-dir', m.remote]).body.harnesses.length, 1, 'and nothing was added there');
      const receipt = JSON.parse(await fs.readFile(path.join(m.local, 'installs', `${target.name}.json`), 'utf8'));
      assert.equal(receipt.remote, true);
      assert.equal(receipt.harness_id, identity.harness_id);
      assert.equal(receipt.token_sha256, sha(identity.token));
      assert.equal(JSON.stringify(receipt).includes(identity.token), false, 'a hash, not the token');

      // uninstall takes this side out and says the token is still alive over there
      const removed = run(['uninstall', ...common]);
      assert.equal(removed.exit, 0, removed.stdout);
      assert.equal(removed.body.reason, 'uninstalled');
      assert.ok(!removed.body.removed.includes('harness'), 'there was no harness here to revoke');
      assert.ok(removed.body.note.includes(`revoke --harness-id ${identity.harness_id}`), removed.body.note);
      assert.equal(await exists(setup.skillDir), false);
      assert.equal(await setup.token(), null);
      assert.equal(await m.accepted(identity.token), 200, 'the token is still valid until it is revoked on the gateway');
      assert.equal(run(['revoke', '--gateway-dir', m.remote, '--harness-id', identity.harness_id]).exit, 0);
      assert.equal(await m.accepted(identity.token), 401);
    });
  });
}

test('a remote install is refused, with nothing written, when the identity is missing, unreadable, or not made for this harness', async () => {
  await withMachines('hermes', async (m) => {
    const setup = await targets[0]!.setup(m.base);
    const args = ['install', '--target', 'hermes', '--gateway-dir', m.local, ...setup.flags, '--port', String(m.port), '--remote', '--apply'];
    const untouched = async () => {
      assert.equal(await exists(path.join(m.base, 'hermes home')), false, 'nothing was written');
      assert.deepEqual(run(['list', '--gateway-dir', m.local]).body.harnesses, []);
      assert.equal(await exists(path.join(m.local, 'installs', 'hermes.json')), false);
    };
    assert.equal(run(args, '').body.reason, 'remote_identity_required');
    await untouched();
    assert.equal(run(args, 'this is not json\n').body.reason, 'remote_identity_unreadable');
    await untouched();
    const forOther = (() => { const result = run(['enroll', '--gateway-dir', m.remote, '--host', 'codex', '--mode', 'owner-vault', '--vault-root', m.vault]); return result.stdout; })();
    assert.equal(run(args, forOther).body.reason, 'remote_identity_unreadable', 'an identity made for another harness is not used for this one');
    await untouched();
    const good = m.enroll();
    const damaged = good.stdout.replace(/"token":"[0-9a-f]{8}/, '"token":"zzzzzzzz');
    assert.equal(run(args, damaged).body.reason, 'remote_identity_unreadable', 'a token that is not 64 hex characters is refused');
    await untouched();
  });
});

test('the flags that go with a remote install are checked', async () => {
  await withMachines('hermes', async (m) => {
    const base = ['install', '--target', 'hermes', '--gateway-dir', m.local];
    assert.equal(run([...base, '--remote', '--vault-root', m.vault]).body.reason, 'invalid_arguments', 'there is no vault on this side');
    assert.equal(run([...base, '--vault-root', m.vault, '--ssh-target', 'me@the-mac']).body.reason, 'invalid_arguments', '--ssh-target belongs to --remote');
    for (const bad of ['me@the-mac; rm -rf ~', '$(id)', 'a b', '`x`', '-oProxyCommand=x y']) {
      assert.equal(run([...base, '--remote', '--ssh-target', bad]).body.reason, 'invalid_arguments', bad);
    }
    assert.equal(run(['uninstall', '--target', 'hermes', '--gateway-dir', m.local, '--remote']).body.reason, 'invalid_arguments', 'uninstall reads the receipt, not a flag');
  });
});

test('the identity is read from the enroll output however the shell around it decorated it, and only if it is exactly what enroll makes', () => {
  const id = 'hermes-0123456789abcdef';
  const token = 'f'.repeat(64);
  const line = JSON.stringify({ schema_version: 'x', status: 'ok', reason: 'harness_enrolled', harness_id: id, host: 'hermes', token });
  assert.deepEqual(identityFromEnroll(line, 'hermes'), { harnessId: id, token });
  assert.deepEqual(identityFromEnroll(`Welcome to the Mac\n${line}\nConnection closed\n`, 'hermes'), { harnessId: id, token }, 'a banner around it is ignored');
  assert.equal(identityFromEnroll(line, 'codex'), null, 'for another harness');
  assert.equal(identityFromEnroll(line.replace('"host":"hermes"', '"host":"codex"'), 'hermes'), null, 'an id whose prefix was rewritten but whose host says another harness');
  assert.equal(identityFromEnroll(line.replace('"host":"hermes",', ''), 'hermes'), null, 'enroll always says which host it made the identity for');
  assert.equal(identityFromEnroll(line.replace('"ok"', '"denied"'), 'hermes'), null);
  assert.equal(identityFromEnroll(line.replace('harness_enrolled', 'harnesses_listed'), 'hermes'), null);
  assert.equal(identityFromEnroll(line.replace(token, token.slice(1)), 'hermes'), null, 'a short token');
  assert.equal(identityFromEnroll(line.replace(id, 'hermes-xyz'), 'hermes'), null, 'a malformed id');
  assert.equal(identityFromEnroll('', 'hermes'), null);
  assert.equal(identityFromEnroll('{"status":', 'hermes'), null);
});


for (const target of targets) {
  test(`${target.name}: a remote install does not mistake the folder it is run from for a vault: run from the folder that holds the harness home, it still installs`, { skip: target.skip }, async () => {
    await withMachines(target.name, async (m) => {
      const setup = await target.setup(m.base); // the harness home is inside m.base
      const id = m.enroll();
      const args = ['install', '--target', target.name, '--gateway-dir', m.local, ...setup.flags, '--port', String(m.port), '--remote', '--apply'];
      const done = run(args, id.stdout, m.base); // the current directory is m.base: with an empty vault path that would have become the "vault", and the home is inside it
      assert.equal(done.exit, 0, done.stdout);
      assert.equal(done.body.reason, 'installed');
      assert.equal(await setup.token(), id.token);
    });
  });
}

test('a bad identity is refused by every installer itself, before anything is written, whatever the caller did to check it first', async () => {
  const good = 'f'.repeat(64);
  const cases: Array<[string, { harnessId: string; token: string }]> = [
    ['an id made for another harness', { harnessId: 'someone-0123456789abcdef', token: good }],
    ['a short token', { harnessId: 'HOST-0123456789abcdef', token: good.slice(1) }],
    ['a malformed id', { harnessId: 'HOST-xyz', token: good }],
    ['an upper-case token, which enroll never makes', { harnessId: 'HOST-0123456789abcdef', token: good.toUpperCase() }],
    ['an upper-case id', { harnessId: 'HOST-0123456789ABCDEF', token: good }],
    ['an id with a suffix after the hex', { harnessId: 'HOST-0123456789abcdef-x', token: good }],
  ];
  await withMachines('hermes', async (m) => {
    const hermes = await targets[0]!.setup(m.base);
    const openclaw = await targets[1]!.setup(m.base);
    const codexSetup = await targets[2]!.setup(m.base);
    const claudeSetup = await targets[3]!.setup(m.base);
    const flagValue = (flags: string[], name: string) => flags[flags.indexOf(name) + 1]!;
    for (const [what, identity] of cases) {
      const remote = (host: string) => ({ identity: { ...identity, harnessId: identity.harnessId.replace('HOST', host) }, sshTarget: null });
      const common = { gatewayDir: m.local, vaultRoot: '', port: m.port, serveCommand: 'x' };
      const results = {
        hermes: await installHermes({ ...common, hermesHome: flagValue(hermes.flags, '--hermes-home'), hermesBin: flagValue(hermes.flags, '--hermes-bin'), remote: remote('hermes') }, true),
        openclaw: await installOpenclaw({ ...common, openclawState: flagValue(openclaw.flags, '--openclaw-state-dir'), openclawBin: flagValue(openclaw.flags, '--openclaw-bin'), remote: remote('openclaw') }, true),
        codex: await installCodex({ ...common, codexHome: flagValue(codexSetup.flags, '--codex-home'), codexBin: flagValue(codexSetup.flags, '--codex-bin'), remote: remote('codex') }, true),
        claude: await installClaude({ ...common, claudeConfigDir: flagValue(claudeSetup.flags, '--claude-config-dir'), claudeBin: flagValue(claudeSetup.flags, '--claude-bin'), remote: remote('claude') }, true),
      } as Record<string, { status: string; reason: string }>;
      for (const [name, result] of Object.entries(results)) {
        assert.deepEqual([result.status, result.reason], ['denied', 'remote_identity_invalid'], `${name}: ${what}`);
        assert.equal((result as Record<string, unknown>).harness_id, undefined, `${name}: an identity refused as invalid is not echoed back as one to revoke`);
      }
      assert.deepEqual(run(['list', '--gateway-dir', m.local]).body.harnesses, []);
    }
    assert.equal(await exists(path.join(m.base, 'hermes home')), false, 'nothing was written for Hermes');
    for (const [name, setup] of [['hermes', hermes], ['openclaw', openclaw], ['codex', codexSetup], ['claude', claudeSetup]] as const) assert.equal(await exists(setup.skillDir), false, `no skill for ${name}`);
    assert.equal(await exists(path.join(m.base, 'openclaw state')), false, 'nothing was written for OpenClaw');
    assert.equal(await exists(path.join(m.local, 'installs')), false, 'and no receipt was journaled');
  });
});


test('a remote install rolled back through the CLI names the unused identity, never prints its token, and leaves no local trace of it', async () => {
  await withMachines('hermes', async (m) => {
    const setup = await targets[0]!.setup(m.base);
    const args = ['install', '--target', 'hermes', '--gateway-dir', m.local, ...setup.flags, '--port', String(m.port), '--remote', '--apply'];
    const first = m.enroll();
    const failed = run(args, first.stdout, repoRoot, { FAKE_HERMES_FAIL: 'set-url' });
    assert.equal(failed.body.reason, 'install_rolled_back', failed.stdout);
    assert.equal(failed.body.harness_id, first.harness_id, 'the result names the identity that is now unused');
    assert.ok(failed.body.remote_note.includes(`revoke --harness-id ${first.harness_id}`), failed.body.remote_note);
    assert.equal(failed.stdout.includes(first.token), false);
    assert.equal(await exists(path.join(m.local, 'installs', 'hermes.json')), false);
    assert.deepEqual(run(['list', '--gateway-dir', m.local]).body.harnesses, [], 'nothing local was enrolled, so nothing local was revoked');
    assert.equal(await m.accepted(first.token), 200, 'and the token, made over there, is still valid there until it is revoked');
  });
});

for (const target of targets) {
  test(`${target.name}: an install refused after the gateway made the identity names it and where to revoke it`, { skip: target.skip }, async () => {
    await withMachines(target.name, async (m) => {
      const setup = await target.setup(m.base);
      const args = ['install', '--target', target.name, '--gateway-dir', m.local, ...setup.flags, '--port', String(m.port), '--remote', '--apply'];
      assert.equal(run(args, m.enroll().stdout).exit, 0);
      const another = m.enroll(); // a second identity is issued, then the install is refused because there already is one
      const refused = run(args, another.stdout);
      assert.equal(refused.body.reason, 'already_installed', refused.stdout);
      assert.equal(refused.body.harness_id, another.harness_id);
      assert.ok(refused.body.remote_note.includes(`revoke --harness-id ${another.harness_id}`));
      assert.equal(refused.stdout.includes(another.token), false);
      assert.equal(run(args, '').body.harness_id, undefined, 'with no identity there is nothing to report');
    });
  });

  test(`${target.name}: uninstall for a remote receipt never touches this machine's registry`, { skip: target.skip }, async () => {
    await withMachines(target.name, async (m) => {
      const setup = await target.setup(m.base);
      const id = m.enroll();
      const common = ['--target', target.name, '--gateway-dir', m.local, ...setup.flags];
      assert.equal(run(['install', ...common, '--port', String(m.port), '--remote', '--apply'], id.stdout).exit, 0);
      // an entry for the same id in THIS machine's registry (it should not be there; if it is, it is not what a remote uninstall is about)
      await enrollHarness(m.local, { mode: 'owner_vault', host: target.name, vaultRoot: m.vault }, { id: id.harness_id, token: id.token });
      assert.equal(run(['list', '--gateway-dir', m.local]).body.harnesses.length, 1);
      const removed = run(['uninstall', ...common]);
      assert.equal(removed.exit, 0, removed.stdout);
      assert.ok(!removed.body.removed.includes('harness'));
      assert.equal(run(['list', '--gateway-dir', m.local]).body.harnesses.length, 1, "the entry in this machine's registry is left alone");
      assert.ok(removed.body.note.includes(`revoke --harness-id ${id.harness_id}`));
    });
  });
}

test('a blocked uninstall (Hermes cannot be found) does not claim the token was revoked, and keeps the receipt', async () => {
  await withMachines('hermes', async (m) => {
    const setup = await targets[0]!.setup(m.base);
    const id = m.enroll();
    const args = ['install', '--target', 'hermes', '--gateway-dir', m.local, ...setup.flags, '--port', String(m.port), '--remote', '--apply'];
    assert.equal(run(args, id.stdout).exit, 0);
    const blocked = run(['uninstall', '--target', 'hermes', '--gateway-dir', m.local, '--hermes-home', setup.flags[1]!, '--hermes-bin', path.join(m.base, 'no-such-hermes')]);
    assert.equal(blocked.body.reason, 'hermes_not_found', blocked.stdout);
    assert.ok(blocked.body.note.includes(`revoke --harness-id ${id.harness_id}`), blocked.body.note);
    assert.doesNotMatch(blocked.body.note, /token is revoked/);
    assert.equal(await exists(path.join(m.local, 'installs', 'hermes.json')), true, 'the receipt stays');
  });
});

test('a rollback of a remote install, for every installer, does not revoke anything in this machine\'s registry, and reports the unused identity', async () => {
  type Case = { name: Target['name']; skip: string | false; env?: Record<string, string>; prepare?: (setup: Setup, base: string) => Promise<() => Promise<void>> };
  const cases: Case[] = [
    { name: 'hermes', skip: false, env: { FAKE_HERMES_FAIL: 'set-url' } },
    { name: 'openclaw', skip: false, env: { FAKE_OPENCLAW_FAIL: 'plugins-enable' } },
    {
      // Codex: the skill can be written (skills/ is writable) but the config cannot be replaced
      name: 'codex', skip: false,
      prepare: async (setup) => {
        const home = setup.flags[setup.flags.indexOf('--codex-home') + 1]!;
        await fs.mkdir(path.join(home, 'skills'));
        await fs.chmod(home, 0o555);
        return async () => { await fs.chmod(home, 0o755); };
      },
    },
    {
      // Claude Code: a server of that name is already registered, so registering ours fails
      name: 'claude', skip: false,
      prepare: async (setup) => {
        const dir = setup.flags[setup.flags.indexOf('--claude-config-dir') + 1]!;
        const added = spawnSync(setup.flags[setup.flags.indexOf('--claude-bin') + 1]!, ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'theangry-skills', 'http://127.0.0.1:1/mcp'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: dir } });
        assert.equal(added.status, 0, added.stderr);
        return async () => undefined;
      },
    },
  ];
  for (const one of cases) {
    if (one.skip) continue;
    await withMachines(one.name, async (m) => {
      const setup = await targets.find((target) => target.name === one.name)!.setup(m.base);
      const id = m.enroll();
      // the same identity is also (wrongly) in this machine's registry; a rollback is about the remote identity and must leave it
      await enrollHarness(m.local, { mode: 'owner_vault', host: one.name, vaultRoot: m.vault }, { id: id.harness_id, token: id.token });
      const flag = (n: string) => setup.flags[setup.flags.indexOf(n) + 1]!;
      const common = { gatewayDir: m.local, vaultRoot: '', port: m.port, serveCommand: 'x', remote: { identity: { harnessId: id.harness_id, token: id.token }, sshTarget: null } };
      const restore = await one.prepare?.(setup, m.base);
      const saved = { ...process.env };
      Object.assign(process.env, one.env ?? {});
      try {
        const result = one.name === 'hermes' ? await installHermes({ ...common, hermesHome: flag('--hermes-home'), hermesBin: flag('--hermes-bin') }, true)
          : one.name === 'openclaw' ? await installOpenclaw({ ...common, openclawState: flag('--openclaw-state-dir'), openclawBin: flag('--openclaw-bin') }, true)
          : one.name === 'codex' ? await installCodexDirect({ ...common, codexHome: flag('--codex-home'), codexBin: flag('--codex-bin') }, true)
          : await installClaude({ ...common, claudeConfigDir: flag('--claude-config-dir'), claudeBin: flag('--claude-bin') }, true);
        assert.equal(result.reason, 'install_rolled_back', `${one.name}: ${JSON.stringify(result)}`);
        assert.equal((result as Record<string, unknown>).harness_id, id.harness_id, `${one.name}: the unused identity is named`);
        assert.ok(String((result as Record<string, unknown>).remote_note).includes(`revoke --harness-id ${id.harness_id}`));
      } finally {
        for (const key of Object.keys(one.env ?? {})) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
        await restore?.();
      }
      assert.equal(run(['list', '--gateway-dir', m.local]).body.harnesses.length, 1, `${one.name}: the entry in this machine's registry is left alone`);
    });
  }
});

test('the bounded stdin reader reports a read error, an input over the limit, and a stream that closes early, instead of throwing or growing without end', async () => {
  const { readLimited } = await import('../src/gateway/stdin.js');
  const { EventEmitter } = await import('node:events');
  const stream = () => Object.assign(new EventEmitter(), { setEncoding() {}, destroyed: false, destroy() { this.destroyed = true; } });
  // a reader that never settles must fail this test, not hang the run
  const settled = <T>(promise: Promise<T>) => Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the reader did not settle')), 2000).unref())]);

  const ok = stream();
  const reading = readLimited(ok as never, 10);
  ok.emit('data', Buffer.from('abc'));
  ok.emit('data', 'def');
  ok.emit('end');
  assert.deepEqual(await settled(reading), { kind: 'ok', text: 'abcdef' });

  const broken = stream();
  const failing = readLimited(broken as never, 10);
  broken.emit('data', Buffer.from('abc'));
  broken.emit('error', new Error('EIO'));
  assert.deepEqual(await settled(failing), { kind: 'failed' }, 'a read error is a refusal, not a crash, and not the part that was read');

  const big = stream();
  const tooBig = readLimited(big as never, 10);
  big.emit('data', Buffer.alloc(11));
  assert.deepEqual(await settled(tooBig), { kind: 'too_large' });
  assert.equal(big.destroyed, true, 'the stream is closed rather than read to the end');
  assert.equal(big.listenerCount('data'), 0, 'and nothing more is collected');

  const bytes = stream();
  const counted = readLimited(bytes as never, 10);
  bytes.emit('data', Buffer.alloc(6));
  bytes.emit('data', Buffer.alloc(6));
  assert.deepEqual(await settled(counted), { kind: 'too_large' }, 'the limit is on bytes read in total, not on chunks');

  const closed = stream();
  const early = readLimited(closed as never, 10);
  closed.emit('data', Buffer.from('xy'));
  closed.emit('close');
  assert.deepEqual(await settled(early), { kind: 'ok', text: 'xy' }, 'a stream that closes without an end is read as far as it got');
  closed.emit('error', new Error('late'));
  assert.deepEqual(await settled(early), { kind: 'ok', text: 'xy' }, 'and nothing after the first outcome changes it');
});

test('standard input that is far too large, or is not what enroll prints, is refused in a controlled way and nothing is written', async () => {
  await withMachines('hermes', async (m) => {
    const setup = await targets[0]!.setup(m.base);
    const args = ['install', '--target', 'hermes', '--gateway-dir', m.local, ...setup.flags, '--port', String(m.port), '--remote', '--apply'];
    const huge = run(args, 'x'.repeat(8 * 1024 * 1024));
    assert.equal(huge.exit === null, false, 'the process ended normally');
    assert.equal(huge.body.reason, 'remote_identity_too_large');
    assert.equal(await exists(path.join(m.base, 'hermes home')), false);
    assert.equal(await exists(path.join(m.local, 'installs')), false);
    assert.equal(run(args, '{"status":"ok","reason":"harness_enrolled","harness_id":"hermes-0123456789abcdef","host":"hermes","token":"short"}').body.reason, 'remote_identity_unreadable');
  });
});

test('a gateway\'s own folder is not accepted as the place for a remote install\'s receipts', async () => {
  await withMachines('hermes', async (m) => {
    const setup = await targets[0]!.setup(m.base);
    const id = m.enroll();
    // the remote gateway's folder has an enrollment in it: it is a gateway, not this machine's receipt folder
    const args = ['install', '--target', 'hermes', '--gateway-dir', m.remote, ...setup.flags, '--port', String(m.port), '--remote', '--apply'];
    const refused = run(args, id.stdout);
    assert.equal(refused.body.reason, 'gateway_dir_is_a_gateway', refused.stdout);
    assert.equal(run(['list', '--gateway-dir', m.remote]).body.harnesses.length, 1, 'its enrollment is untouched');
    assert.equal(await exists(path.join(m.base, 'hermes home')), false);
    assert.equal(await m.accepted(id.token), 200);
  });
});
