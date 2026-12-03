import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveHostBinary } from '../src/gateway/host-binary.js';
import { post, rpc, startDaemon, cli as plainCli } from './fixtures/gateway.js';
import { fakeOpenclawSource } from './fixtures/fake-openclaw.js';
import { hashPluginFiles } from '../src/gateway/install-openclaw.js';

type Env = { base: string; vault: string; gateway: string; state: string; bin: string; log: string; port: number };

async function withEnv(run: (env: Env) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openclaw-install-')));
  const vault = path.join(base, 'vault');
  const gateway = path.join(base, 'gateway');
  const state = path.join(base, 'openclaw state'); // a space on purpose
  await fs.mkdir(path.join(vault, 'sample-skill'), { recursive: true });
  await fs.writeFile(path.join(vault, 'sample-skill', 'SKILL.md'), '---\nname: sample-skill\ndescription: A sample\n---\nbody\n');
  await fs.mkdir(gateway, { mode: 0o700 });
  const bin = path.join(base, 'openclaw');
  await fs.writeFile(bin, fakeOpenclawSource(process.execPath), { mode: 0o755 });
  const daemon = await startDaemon(gateway);
  try {
    await run({ base, vault, gateway, state, bin, log: path.join(base, 'calls.jsonl'), port: daemon.port });
  } finally {
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
    await fs.rm(base, { recursive: true, force: true });
  }
}

const args = (verb: 'install' | 'uninstall', env: Env, extra: string[] = [], state = env.state) => [
  'v2', 'gateway', verb, '--target', 'openclaw', '--gateway-dir', env.gateway, '--openclaw-state-dir', state, '--openclaw-bin', env.bin,
  ...(verb === 'install' ? ['--vault-root', env.vault, '--port', String(env.port)] : []), ...extra, '--json',
];
const run = (verb: 'install' | 'uninstall', env: Env, extra: string[] = [], vars: Record<string, string> = {}, state = env.state) => {
  const child = spawnSync(process.execPath, ['dist/src/cli.js', ...args(verb, env, extra, state)], { encoding: 'utf8', env: { ...process.env, FAKE_OPENCLAW_LOG: env.log, ...vars } });
  return { exit: child.status, body: JSON.parse(child.stdout), stdout: child.stdout };
};
const apply = (env: Env, vars: Record<string, string> = {}, extra: string[] = []) => run('install', env, ['--apply', ...extra], vars);
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
const harnesses = (env: Env) => plainCli(['list', '--gateway-dir', env.gateway]).body.harnesses as Array<{ host: string }>;
const receiptFile = (env: Env) => path.join(env.gateway, 'installs', 'openclaw.json');
const configFile = (env: Env) => path.join(env.state, 'openclaw.json');
const pluginDir = (env: Env) => path.join(env.gateway, 'installs', 'openclaw-plugin');
const tokenFile = (env: Env) => path.join(env.gateway, 'installs', 'openclaw.token');
const pluginFiles = ['README.md', 'hint.js', 'index.js', 'openclaw.plugin.json', 'package.json', 'skills/skill-vault/SKILL.md'];
/** The files under a folder, at any depth, as sorted "/" separated paths. */
const filesUnder = async (dir: string) => (await fs.readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => !e.isDirectory()).map((e) => path.relative(dir, path.join(e.parentPath, e.name))).sort();
const calls = async (env: Env) => (await fs.readFile(env.log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
const verbs = async (env: Env) => (await calls(env)).map((c) => c.slice(0, 2).join(' '));
const openclawConfig = async (env: Env) => JSON.parse(await fs.readFile(configFile(env), 'utf8').catch(() => '{}')) as any;
const linked = async (env: Env) => Object.keys((await openclawConfig(env)).plugins?.installs ?? {});
const settings = async (env: Env) => (await openclawConfig(env)).plugins?.entries?.['theangry-skills']?.config ?? {};
const accepted = (env: Env, token: string) => post(env.port, rpc('tools/list'), { token }).then((reply) => reply.status);
const tokenOf = async (env: Env) => (await fs.readFile(tokenFile(env), 'utf8')).trim();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const unusedPort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
/** Nothing of an install is left anywhere. */
const nothingLeft = async (env: Env) => {
  assert.equal(await exists(receiptFile(env)), false, 'no receipt');
  assert.deepEqual(harnesses(env), [], 'no harness');
  assert.equal(await exists(pluginDir(env)), false, 'no plugin copy');
  assert.equal(await exists(tokenFile(env)), false, 'no token file');
  assert.deepEqual(await linked(env), [], 'nothing linked in OpenClaw');
};

test('preview describes every command, shows no token, and changes nothing', async () => {
  await withEnv(async (env) => {
    const { exit, body, stdout } = run('install', env);
    assert.equal(exit, 0, stdout);
    assert.equal(body.status, 'preview');
    assert.deepEqual(body.changes.map((c: { kind: string }) => c.kind), ['enroll_harness', 'write_plugin_source', 'write_token_file', 'run_command', 'run_command', 'run_command', 'run_command', 'run_command', 'run_command', 'write_receipt']);
    const commands = body.changes.filter((c: { kind: string }) => c.kind === 'run_command').map((c: { detail: string }) => c.detail);
    assert.equal(commands[0], `openclaw plugins install --link --force --accept-capabilities ${pluginDir(env)}`);
    assert.match(body.changes[3].description, /--force and --accept-capabilities are passed because the plugin is a local path.*outside ClawHub review/);
    assert.deepEqual(commands.slice(1, 4), [
      `openclaw config set plugins.entries.theangry-skills.config.gatewayUrl http://127.0.0.1:${env.port}/mcp`,
      `openclaw config set plugins.entries.theangry-skills.config.tokenFile ${tokenFile(env)}`,
      `openclaw config set plugins.entries.theangry-skills.config.vaultRoot ${env.vault}`,
    ]);
    assert.equal(commands[4], 'openclaw plugins enable theangry-skills');
    assert.match(body.changes[2].description, /private file.*not into openclaw\.json/);
    assert.equal(/[0-9a-f]{64}/.test(stdout), false, 'no token in the preview');
    assert.equal(await exists(env.state), false);
    assert.equal(await exists(path.join(env.gateway, 'installs')), false);
    assert.deepEqual(harnesses(env), []);
    assert.deepEqual(await verbs(env), ['plugins inspect'], 'the only thing it asked OpenClaw was whether the plugin id is free');
  });
});

test('apply copies the plugin, keeps the token in a private file, links and enables the plugin through OpenClaw\'s own commands, and the token works', async () => {
  await withEnv(async (env) => {
    const done = apply(env);
    assert.equal(done.exit, 0, done.stdout);
    assert.equal(done.body.reason, 'installed');
    assert.equal(done.body.plugin_dir, pluginDir(env));
    assert.equal(done.body.config_path, configFile(env));
    assert.match(done.body.note, /next start \(`openclaw gateway restart`\)/);
    assert.equal(done.body.reminder_hook, undefined);
    assert.equal(done.body.note_backup, undefined);

    // the token: in a private file only, and it is the one the gateway enrolled
    const token = await tokenOf(env);
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal((await fs.stat(tokenFile(env))).mode & 0o777, 0o600);
    assert.equal(done.stdout.includes(token), false, 'the token is never printed');
    assert.equal(await accepted(env, token), 200, 'the gateway accepts it');
    assert.deepEqual(harnesses(env).map((h) => h.host), ['openclaw']);
    assert.equal((await fs.readFile(configFile(env), 'utf8')).includes(token), false, 'openclaw.json never holds the token');
    assert.equal((await fs.readFile(configFile(env) + '.bak', 'utf8').catch(() => '')).includes(token), false, 'nor does its backup');
    for (const [, args] of (await calls(env)).entries()) assert.equal(args.some((a) => a.includes(token)), false, 'the token is on no command line');

    // what OpenClaw was asked, in order, and nothing else
    assert.deepEqual(await verbs(env), ['plugins inspect', 'plugins install', 'config set', 'config set', 'config set', 'plugins enable', 'plugins inspect', 'config get', 'config get', 'config get']);
    const all = await calls(env);
    assert.deepEqual(all[1], ['plugins', 'install', '--link', '--force', '--accept-capabilities', pluginDir(env)]);
    assert.deepEqual(all.slice(2, 5).map((c) => c.slice(2)), [
      ['plugins.entries.theangry-skills.config.gatewayUrl', `http://127.0.0.1:${env.port}/mcp`],
      ['plugins.entries.theangry-skills.config.tokenFile', tokenFile(env)],
      ['plugins.entries.theangry-skills.config.vaultRoot', env.vault],
    ]);
    assert.deepEqual(all[5], ['plugins', 'enable', 'theangry-skills']);
    assert.deepEqual(await settings(env), { gatewayUrl: `http://127.0.0.1:${env.port}/mcp`, tokenFile: tokenFile(env), vaultRoot: env.vault });
    const config = await openclawConfig(env);
    assert.deepEqual(config.plugins.load.paths, [pluginDir(env)]);
    assert.equal(config.plugins.entries['theangry-skills'].enabled, true);
    assert.equal(config.mcp, undefined, 'no MCP server is registered any more');
    assert.equal(await exists(path.join(env.state, 'skills')), false, 'and no skill is installed');

    const source = path.resolve('integrations/openclaw');
    assert.deepEqual(await filesUnder(pluginDir(env)), pluginFiles);
    for (const name of pluginFiles) assert.deepEqual(await fs.readFile(path.join(pluginDir(env), name)), await fs.readFile(path.join(source, name)), name);
    assert.equal((await fs.stat(pluginDir(env))).mode & 0o777, 0o700);
    for (const name of pluginFiles) assert.equal((await fs.stat(path.join(pluginDir(env), name))).mode & 0o777, 0o644, name);

    // the receipt is the record
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    assert.equal(receipt.schema_version, 'theangryskills.gateway-install-openclaw.v2');
    assert.equal(receipt.state, 'installed');
    assert.equal(receipt.state_dir, env.state);
    assert.equal(receipt.config_path, configFile(env));
    assert.equal(receipt.plugin_id, 'theangry-skills');
    assert.equal(receipt.plugin_dir, pluginDir(env));
    assert.equal(receipt.token_file, tokenFile(env));
    assert.equal(receipt.url, `http://127.0.0.1:${env.port}/mcp`);
    assert.equal(receipt.token_sha256, sha(token));
    assert.equal(receipt.plugin_sha256, hashPluginFiles(await Promise.all(pluginFiles.map(async (name) => ({ name, bytes: await fs.readFile(path.join(source, name)) })))));
    assert.equal(JSON.stringify(receipt).includes(token), false, 'a hash, not the token');
    assert.equal((await fs.stat(receiptFile(env))).mode & 0o777, 0o600);
  });
});

test('uninstall unlinks the plugin, removes the token file and the copy, revokes the token, and is safe to repeat', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const token = await tokenOf(env);
    const removed = run('uninstall', env);
    assert.equal(removed.exit, 0, removed.stdout);
    assert.equal(removed.body.reason, 'uninstalled');
    assert.deepEqual(removed.body.removed, ['harness', 'plugin', 'token_file', 'plugin_copy'], 'the token is revoked first');
    await nothingLeft(env);
    assert.equal(await accepted(env, token), 401, 'and the token is dead');
    // what OpenClaw leaves of its own accord is its own
    assert.deepEqual((await openclawConfig(env)).plugins.entries['theangry-skills'], { enabled: false });
    assert.equal(run('uninstall', env).body.reason, 'not_installed');
    assert.deepEqual((await calls(env)).filter((c) => c[1] === 'uninstall'), [['plugins', 'uninstall', '--force', 'theangry-skills']]);
    assert.equal(apply(env).exit, 0, 'and a later install is clean');
  });
});

test('the install is refused, with nothing changed, when it should not go ahead', async () => {
  await withEnv(async (env) => {
    const untouched = async () => {
      assert.equal(await exists(receiptFile(env)), false);
      assert.deepEqual(harnesses(env), []);
      assert.equal(await exists(tokenFile(env)), false);
    };
    // the plugin id is taken
    await fs.mkdir(env.state, { recursive: true });
    const theirs = path.join(env.base, 'their-plugin');
    await fs.mkdir(theirs);
    await fs.writeFile(configFile(env), JSON.stringify({ plugins: { installs: { 'theangry-skills': { source: 'path', installPath: theirs, sourcePath: theirs } } } }));
    assert.equal(apply(env).body.reason, 'plugin_id_taken');
    await untouched();
    assert.equal(await exists(pluginDir(env)), false);
    assert.equal(Object.keys(JSON.parse(await fs.readFile(configFile(env), 'utf8')).plugins.installs).length, 1);
    await fs.rm(configFile(env));
    // a plugin folder is already there
    await fs.mkdir(pluginDir(env), { recursive: true });
    await fs.writeFile(path.join(pluginDir(env), 'precious.txt'), 'precious');
    assert.equal(apply(env).body.reason, 'plugin_source_exists');
    assert.equal(await fs.readFile(path.join(pluginDir(env), 'precious.txt'), 'utf8'), 'precious', 'never adopted, written into or removed');
    assert.deepEqual(await fs.readdir(pluginDir(env)), ['precious.txt']);
    await fs.rm(path.join(env.gateway, 'installs'), { recursive: true });
    // a token file is already there
    await fs.mkdir(path.join(env.gateway, 'installs'), { mode: 0o700 });
    await fs.writeFile(tokenFile(env), 'mine');
    assert.equal(apply(env).body.reason, 'token_file_exists');
    assert.equal(await fs.readFile(tokenFile(env), 'utf8'), 'mine');
    assert.equal(await exists(pluginDir(env)), false);
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
    await fs.rm(tokenFile(env));
    // OpenClaw cannot be asked
    assert.equal(apply(env, { FAKE_OPENCLAW_FAIL: 'plugins-inspect' }).body.reason, 'openclaw_unavailable');
    await untouched();
    assert.equal(await exists(pluginDir(env)), false);
    // the vault must never be written into
    const inside = path.join(env.vault, 'oc-state');
    assert.equal(run('install', env, ['--apply'], {}, inside).body.reason, 'openclaw_state_unsafe');
    assert.equal(await exists(inside), false);
    // arguments
    for (const bad of [['--openclaw-bin', 'relative/openclaw'], ['--codex-home', env.base], ['--claude-config-dir', env.base]]) {
      const result = plainCli(['install', '--target', 'openclaw', '--gateway-dir', env.gateway, '--vault-root', env.vault, ...bad]);
      assert.equal(result.body.reason, 'invalid_arguments', bad.join(' '));
    }
    assert.equal(plainCli(['install', '--target', 'codex', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--openclaw-state-dir', env.base]).body.reason, 'invalid_arguments');
    await untouched();
  });
});

test('a second install is refused, and uninstall for another state directory is refused', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    assert.equal(apply(env).body.reason, 'already_installed');
    assert.equal(run('uninstall', env, [], {}, path.join(env.base, 'other-state')).body.reason, 'openclaw_state_mismatch');
    assert.equal(await exists(receiptFile(env)), true);
    assert.equal(run('uninstall', env).exit, 0);
  });
});

test('a step that fails takes everything the install did back out, whichever step it was', async () => {
  for (const [fail, after] of [['plugins-install', ['write_plugin_source', 'write_token_file']], ['config-set', ['plugins_install']], ['plugins-enable', ['config_set']], ['config-get', ['plugins_enable']]] as const) {
    await withEnv(async (env) => {
      const failed = apply(env, { FAKE_OPENCLAW_FAIL: fail });
      assert.equal(failed.exit, 1, fail);
      assert.equal(failed.body.reason, 'install_rolled_back', fail);
      assert.ok(after.every((step) => failed.body.failed_after.includes(step)), `${fail}: ${JSON.stringify(failed.body.failed_after)}`);
      assert.equal(failed.body.failed_after.includes('plugins_enable'), fail === 'config-get', `${fail}: it stopped at the right step`);
      assert.equal(failed.body.incomplete_cleanup, undefined, fail);
      await nothingLeft(env);
      assert.equal(JSON.stringify(await openclawConfig(env)).includes('theangry-skills-token'), false);
      assert.equal(apply(env).exit, 0, `${fail}: and a later install is clean`);
    });
  }
});

test('a plugin OpenClaw reports linked somewhere else than this install\'s copy is not accepted, is not taken out (it is not ours to show), and everything else is taken back', async () => {
  await withEnv(async (env) => {
    const failed = apply(env, { FAKE_OPENCLAW_INSTALL_PATH: path.join(env.base, 'somewhere-else') });
    assert.equal(failed.body.reason, 'install_rolled_back');
    assert.ok(failed.body.failed_after.includes('plugins_enable'));
    assert.equal(failed.body.incomplete_cleanup, undefined);
    assert.equal(await exists(pluginDir(env)), false);
    assert.equal(await exists(tokenFile(env)), false);
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), [], 'the token behind it is revoked');
    assert.deepEqual(await verbs(env).then((v) => v.filter((x) => x === 'plugins uninstall')), [], 'no uninstall of a plugin that cannot be shown to be ours');
  });
});

test('if the gateway is not running the install still completes (the plugin reads the token when a tool is called), and says how to start it', async () => {
  await withEnv(async (env) => {
    const done = run('install', { ...env, port: await unusedPort() }, ['--apply']);
    assert.equal(done.exit, 0, done.stdout);
    assert.match(done.body.note, /gateway.*not running/);
    assert.match(done.body.note, /gateway serve/);
  });
});

test('an unlink that fails is reported, keeps the receipt, the token file and the copy, and the uninstall can be finished', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const result = run('uninstall', env, [], { FAKE_OPENCLAW_FAIL: 'plugins-uninstall' });
    assert.equal(result.body.reason, 'uninstalled_with_leftovers');
    assert.deepEqual(result.body.kept.sort(), ['plugin_copy_not_removed', 'plugin_not_removed', 'token_file_not_removed']);
    assert.deepEqual(await linked(env), ['theangry-skills']);
    assert.equal(await exists(pluginDir(env)), true, 'the plugin is still linked to it, so it stays');
    assert.equal(await exists(tokenFile(env)), true);
    assert.equal(await exists(receiptFile(env)), true, 'the receipt is the only record of the plugin');
    assert.deepEqual(harnesses(env), [], 'the token is dead all the same');
    assert.equal(run('uninstall', env).body.reason, 'uninstalled', 'and it finishes once OpenClaw lets it');
    await nothingLeft(env);
  });
});

test('an OpenClaw that cannot be asked at uninstall is not taken for "already gone"', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const token = await tokenOf(env);
    const result = run('uninstall', env, [], { FAKE_OPENCLAW_FAIL: 'plugins-inspect' });
    assert.equal(result.body.reason, 'uninstalled_with_leftovers');
    assert.ok(result.body.kept.includes('plugin_not_removed'), JSON.stringify(result.body));
    assert.ok(!result.body.removed.includes('plugin_already_gone'));
    assert.equal(await exists(receiptFile(env)), true);
    assert.equal(await accepted(env, token), 401, 'the token was revoked all the same');
    assert.equal(run('uninstall', env).body.reason, 'uninstalled');
  });
});

test('a plugin linked from somewhere else is left alone; the token file and the copy, which are ours, go', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const result = run('uninstall', env, [], { FAKE_OPENCLAW_INSTALL_PATH: path.join(env.base, 'somewhere-else') });
    assert.equal(result.body.reason, 'uninstalled_with_leftovers');
    assert.deepEqual(result.body.kept, ['plugin_changed_kept']);
    assert.deepEqual(result.body.removed, ['harness', 'token_file', 'plugin_copy']);
    assert.deepEqual(await linked(env), ['theangry-skills'], 'OpenClaw was not asked to unlink it');
    assert.equal(await exists(receiptFile(env)), false, 'nothing of ours is left for the receipt to describe');
  });
});

test('a plugin copy that is no longer what was installed is kept, reported, and not touched; the rest goes', async () => {
  const copied = (env: Env, name: string) => path.join(pluginDir(env), name);
  for (const [what, tamper] of [
    ['an edited file', async (env: Env) => fs.appendFile(copied(env, 'index.js'), '\n// the operator edited this\n')],
    ['an extra file', async (env: Env) => fs.writeFile(copied(env, 'notes.txt'), 'mine')],
    ['a missing file', async (env: Env) => fs.rm(copied(env, 'README.md'))],
    ['a file replaced by a link to a file with the very same content', async (env: Env) => {
      const copy = path.join(env.base, 'same-content.js'); await fs.copyFile(copied(env, 'index.js'), copy);
      await fs.rm(copied(env, 'index.js')); await fs.symlink(copy, copied(env, 'index.js')); }],
    ['a file renamed, its bytes unchanged', async (env: Env) => fs.rename(copied(env, 'hint.js'), copied(env, 'hint-renamed.js'))],
    ['two files merged into one, the names and bytes in the same order', async (env: Env) => {
      const first = await fs.readFile(copied(env, 'hint.js')); const second = await fs.readFile(copied(env, 'index.js'));
      await fs.writeFile(copied(env, 'hint.js'), Buffer.concat([first, Buffer.from('\0index.js\0'), second])); await fs.rm(copied(env, 'index.js')); }],
    ['an extra folder', async (env: Env) => fs.mkdir(copied(env, 'node_modules'))],
    ['an edited entry skill', async (env: Env) => fs.appendFile(copied(env, 'skills/skill-vault/SKILL.md'), '\nmine\n')],
    ['an extra skill', async (env: Env) => { await fs.mkdir(copied(env, 'skills/mine')); await fs.writeFile(copied(env, 'skills/mine/SKILL.md'), 'mine'); }],
    ['a skill folder replaced by a link', async (env: Env) => {
      const elsewhere = path.join(env.base, 'elsewhere'); await fs.cp(copied(env, 'skills/skill-vault'), elsewhere, { recursive: true });
      await fs.rm(copied(env, 'skills/skill-vault'), { recursive: true }); await fs.symlink(elsewhere, copied(env, 'skills/skill-vault')); }],
  ] as const) {
    await withEnv(async (env) => {
      assert.equal(apply(env).exit, 0);
      await tamper(env);
      const before = await filesUnder(pluginDir(env));
      const result = run('uninstall', env);
      assert.equal(result.body.reason, 'uninstalled_with_leftovers', what);
      assert.deepEqual(result.body.kept, ['plugin_copy_changed_kept'], `${what}: ${JSON.stringify(result.body)}`);
      assert.deepEqual(result.body.removed, ['harness', 'plugin', 'token_file'], what);
      assert.deepEqual(await filesUnder(pluginDir(env)), before, `${what}: nothing in it was touched`);
      assert.deepEqual(await linked(env), [], `${what}: it is unlinked all the same`);
      assert.equal(await exists(receiptFile(env)), false, what);
    });
  }
});

test('a copy made by the earlier four-file plugin is still recognised and removed', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    // What the previous version installed: no skills folder, and a receipt hash over the four files it had.
    await fs.rm(path.join(pluginDir(env), 'skills'), { recursive: true });
    const earlier = pluginFiles.filter((name) => !name.startsWith('skills/'));
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    receipt.plugin_sha256 = hashPluginFiles(await Promise.all(earlier.map(async (name) => ({ name, bytes: await fs.readFile(path.join(pluginDir(env), name)) }))));
    await fs.writeFile(receiptFile(env), JSON.stringify(receipt));
    const result = run('uninstall', env);
    assert.deepEqual(result.body.kept ?? [], [], JSON.stringify(result.body));
    assert.ok(result.body.removed.includes('plugin_copy'), JSON.stringify(result.body));
    assert.equal(await exists(pluginDir(env)), false);
  });
});

test('a token file that was replaced is kept and reported; so is a plugin folder replaced by a link into the vault', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    await fs.writeFile(tokenFile(env), 'someone elses token\n');
    const result = run('uninstall', env);
    assert.deepEqual(result.body.kept, ['token_file_changed_kept']);
    assert.equal(await fs.readFile(tokenFile(env), 'utf8'), 'someone elses token\n');
    assert.equal(await exists(pluginDir(env)), false);
  });
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const inVault = path.join(env.vault, 'openclaw-plugin');
    await fs.rename(pluginDir(env), inVault);
    await fs.symlink(inVault, pluginDir(env));
    const result = run('uninstall', env);
    assert.ok(result.body.kept.includes('plugin_copy_changed_kept'), JSON.stringify(result.body));
    assert.deepEqual(await filesUnder(inVault), pluginFiles, 'what is in the vault is still there');
    assert.equal((await fs.lstat(pluginDir(env))).isSymbolicLink(), true);
  });
});

test('a receipt that names anything this install would not have written is refused, and nothing outside the gateway folder is removed', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const good = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    const decoy = path.join(env.base, 'precious');
    await fs.mkdir(decoy, { recursive: true });
    await fs.writeFile(path.join(decoy, 'keep.txt'), 'keep');
    for (const edit of [
      (r: any) => { r.plugin_dir = path.join(decoy, 'openclaw-plugin'); },
      (r: any) => { r.token_file = path.join(decoy, 'openclaw.token'); },
      (r: any) => { r.token_file = path.join(decoy, 'keep.txt'); },
      (r: any) => { r.plugin_id = 'other'; },
      (r: any) => { r.plugin_sha256 = 'nothex'; },
      (r: any) => { r.target = 'codex'; },
      (r: any) => { r.schema_version = 'theangryskills.gateway-install-openclaw.v3'; },
      (r: any) => { r.url = 'http://example.com/mcp'; },
      (r: any) => { r.config_path = 'relative.json'; },
      (r: any) => { r.config_path = path.join(env.base, 'someone-elses-config.json'); },
      (r: any) => { const odd = path.join(env.base, 'odd\nstate'); r.state_dir = odd; r.config_path = path.join(odd, 'openclaw.json'); }, // consistent, but not representable
      (r: any) => { r.state_dir = 'relative'; },
    ]) {
      const bad = JSON.parse(JSON.stringify(good));
      edit(bad);
      await fs.writeFile(receiptFile(env), JSON.stringify(bad));
      assert.equal(run('uninstall', env).body.reason, 'receipt_invalid');
      assert.equal(await fs.readFile(path.join(decoy, 'keep.txt'), 'utf8'), 'keep');
    }
    // a receipt whose paths are well formed but are not where THIS gateway folder keeps them
    const moved = JSON.parse(JSON.stringify(good));
    moved.plugin_dir = path.join(decoy, 'openclaw-plugin');
    await fs.writeFile(receiptFile(env), JSON.stringify(moved));
    assert.equal(run('uninstall', env).body.reason, 'receipt_invalid');
    await fs.writeFile(receiptFile(env), JSON.stringify(good));
    assert.equal(run('uninstall', env).exit, 0);
  });
});

test('an install that died part way is finished by uninstall', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    receipt.state = 'installing';
    receipt.config_path = null;
    await fs.writeFile(receiptFile(env), JSON.stringify(receipt));
    assert.equal(apply(env).body.reason, 'incomplete_install');
    assert.equal(run('uninstall', env).body.reason, 'uninstalled');
    await nothingLeft(env);
  });
});

// The real OpenClaw takes a few seconds per command, so this one is opt-in: THEANGRY_REAL_OPENCLAW=1 npm test
const real = process.env.THEANGRY_REAL_OPENCLAW ? await resolveHostBinary('openclaw') : null;
test('end to end against the real OpenClaw, in an isolated state directory', { skip: process.env.THEANGRY_REAL_OPENCLAW && real ? false : 'set THEANGRY_REAL_OPENCLAW=1 (needs openclaw)', timeout: 900_000 }, async () => {
  await withEnv(async (env) => {
    const state = path.join(env.base, 'real-state');
    const sh = (verb: 'install' | 'uninstall', extra: string[] = []) => {
      const child = spawnSync(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', verb, '--target', 'openclaw', '--gateway-dir', env.gateway, '--openclaw-state-dir', state, ...(verb === 'install' ? ['--vault-root', env.vault, '--port', String(env.port)] : []), ...extra, '--json'], { encoding: 'utf8' });
      return { exit: child.status, body: JSON.parse(child.stdout) };
    };
    const oc = (...a: string[]) => spawnSync(real!, a, { encoding: 'utf8', env: { ...process.env, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: path.join(state, 'openclaw.json') } });
    const installed = sh('install', ['--apply']);
    assert.equal(installed.exit, 0, JSON.stringify(installed.body));
    const inspect = oc('plugins', 'inspect', 'theangry-skills', '--json');
    const row = JSON.parse(inspect.stdout.slice(inspect.stdout.indexOf('{')));
    assert.equal(row.plugin.enabled, true);
    assert.equal(await fs.realpath(row.install.installPath), await fs.realpath(pluginDir(env)));
    assert.equal(oc('config', 'get', 'plugins.entries.theangry-skills.config.tokenFile').stdout.trim(), tokenFile(env));
    assert.equal((await fs.readFile(path.join(state, 'openclaw.json'), 'utf8')).includes(await tokenOf(env)), false, 'the token is not in OpenClaw\'s config');
    // The plugin's entry skill is in the agent's skill list, where the model sees it.
    const listed = oc('skills', 'list', '--json');
    const skills = JSON.parse(listed.stdout.slice(listed.stdout.indexOf('{'))).skills as Array<{ name: string; eligible: boolean; modelVisible: boolean }>;
    const entry = skills.find((skill) => skill.name === 'skill-vault');
    assert.ok(entry, `skill-vault is listed: ${listed.stdout.slice(0, 400)}${listed.stderr.slice(0, 400)}`);
    assert.equal(entry.eligible && entry.modelVisible, true, JSON.stringify(entry));
    const removed = sh('uninstall');
    assert.equal(removed.body.reason, 'uninstalled', JSON.stringify(removed.body));
    assert.equal(oc('plugins', 'inspect', 'theangry-skills', '--json').status, 1);
    await nothingLeft(env);
    assert.equal(sh('install', ['--apply']).exit, 0, 'a reinstall after an uninstall works');
    assert.equal(sh('uninstall').body.reason, 'uninstalled');
  });
});

test('a v1 install (router skill and MCP server) is still uninstalled the way it was installed: server unset, skill and kept source removed, token revoked', async () => {
  await withEnv(async (env) => {
    const slug = 'theangry-skills-router';
    const enrolled = plainCli(['enroll', '--gateway-dir', env.gateway, '--mode', 'owner-vault', '--host', 'openclaw', '--vault-root', env.vault]);
    const { harness_id: harnessId, token } = enrolled.body as { harness_id: string; token: string };
    const url = `http://127.0.0.1:${env.port}/mcp`;
    const source = path.join(env.gateway, 'installs', 'openclaw-skill', slug);
    const skillText = '---\nname: theangry-skills-router\n---\nrouter\n';
    await fs.mkdir(source, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(source, 'SKILL.md'), skillText);
    const dir = path.join(env.state, 'skills', slug);
    await fs.mkdir(path.join(dir, '.openclaw'), { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), skillText);
    await fs.writeFile(path.join(dir, '.openclaw', 'source-origin.json'), JSON.stringify({ version: 1, source: 'path', spec: source, slug, installedAt: 1 }));
    await fs.writeFile(configFile(env), JSON.stringify({ mcp: { servers: { 'theangry-skills': { url, transport: 'streamable-http', headers: { Authorization: `Bearer ${token}` } } } } }));
    await fs.writeFile(receiptFile(env), JSON.stringify({
      schema_version: 'theangryskills.gateway-install-openclaw.v1', state: 'installed', target: 'openclaw', harness_id: harnessId, mcp_name: 'theangry-skills', state_dir: env.state, config_path: configFile(env),
      skill_slug: slug, skill_dir: dir, source_dir: source, skill_sha256: sha(skillText), url, token_sha256: sha(token), installed_at: 1,
    }));
    assert.equal(apply(env).body.reason, 'already_installed', 'a v1 install blocks a new one');
    const removed = run('uninstall', env);
    assert.equal(removed.exit, 0, removed.stdout);
    assert.equal(removed.body.reason, 'uninstalled');
    assert.deepEqual(removed.body.removed, ['harness', 'mcp_server', 'skill', 'skill_source']);
    assert.deepEqual((await openclawConfig(env)).mcp.servers, {});
    assert.equal(await exists(dir), false);
    assert.equal(await exists(path.join(env.gateway, 'installs', 'openclaw-skill')), false);
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
    assert.equal(await accepted(env, token), 401);
    assert.deepEqual((await calls(env)).filter((c) => c[1] === 'unset'), [['mcp', 'unset', 'theangry-skills']]);
    assert.equal(await exists(path.join(env.gateway, 'installs', 'openclaw-plugin')), false, 'no plugin was involved');
  });
});

test('the caller\'s own OpenClaw location variables do not redirect an install aimed at another state directory', async () => {
  await withEnv(async (env) => {
    const elsewhere = path.join(env.base, 'real-user-config.json');
    const done = apply(env, { OPENCLAW_CONFIG_PATH: elsewhere, OPENCLAW_STATE_DIR: path.join(env.base, 'real-user-state') });
    assert.equal(done.exit, 0, done.stdout);
    assert.equal(await exists(elsewhere), false, 'the other config was never touched');
    assert.equal(await exists(path.join(env.base, 'real-user-state')), false);
    assert.deepEqual(await linked(env), ['theangry-skills'], 'the plugin went to the state directory that was asked for');
    assert.equal(run('uninstall', env, [], { OPENCLAW_CONFIG_PATH: elsewhere }).body.reason, 'uninstalled');
  });
});

test('an install whose journal cannot be written leaves what occupies the receipt path alone', async () => {
  await withEnv(async (env) => {
    await fs.mkdir(path.join(env.gateway, 'installs'), { mode: 0o700 });
    await fs.symlink(path.join(env.base, 'nowhere'), receiptFile(env));
    const result = apply(env);
    assert.equal(result.body.reason, 'install_rolled_back');
    assert.equal((await fs.lstat(receiptFile(env))).isSymbolicLink(), true, 'it was not this install\'s, so it was not removed');
    assert.deepEqual(await linked(env), []);
    assert.equal(await exists(pluginDir(env)), false);
    assert.equal(await exists(tokenFile(env)), false);
    assert.deepEqual(harnesses(env), []);
  });
});

test('a failure while removing something cannot leave the token alive', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const token = await tokenOf(env);
    await fs.chmod(pluginDir(env), 0o000); // the plugin copy cannot be read
    try {
      const result = run('uninstall', env);
      assert.equal(result.exit, 0, result.stdout);
      assert.equal(result.body.reason, 'uninstalled_with_leftovers');
      assert.deepEqual(result.body.kept, ['plugin_copy_not_removed'], JSON.stringify(result.body));
      assert.ok(result.body.removed.includes('plugin') && result.body.removed.includes('token_file'));
    } finally {
      await fs.chmod(pluginDir(env), 0o755);
    }
    assert.equal(await accepted(env, token), 401, 'the token was revoked all the same');
    assert.deepEqual(harnesses(env), []);
    assert.equal(await exists(receiptFile(env)), true, 'and the receipt stays for what is left');
    assert.equal(run('uninstall', env).body.reason, 'uninstalled', 'which a second run finishes');
    await nothingLeft(env);
  });
});
