import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveHostBinary } from '../src/gateway/host-binary.js';
import { post, rpc, startDaemon, cli as plainCli } from './fixtures/gateway.js';
import { fakeHermesSource } from './fixtures/fake-hermes.js';
import { dumpYaml, parseYaml } from './fixtures/mini-yaml.js';

type Env = { base: string; vault: string; gateway: string; home: string; bin: string; log: string; port: number };

async function withEnv(run: (env: Env) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-install-')));
  const vault = path.join(base, 'vault');
  const gateway = path.join(base, 'gateway');
  const home = path.join(base, 'hermes home'); // a space on purpose
  await fs.mkdir(path.join(vault, 'sample-skill'), { recursive: true });
  await fs.writeFile(path.join(vault, 'sample-skill', 'SKILL.md'), '---\nname: sample-skill\ndescription: A sample\n---\nbody\n');
  await fs.mkdir(gateway, { mode: 0o700 });
  const bin = path.join(base, 'hermes');
  await fs.writeFile(bin, fakeHermesSource(process.execPath), { mode: 0o755 });
  const daemon = await startDaemon(gateway);
  try {
    await run({ base, vault, gateway, home, bin, log: path.join(base, 'calls.jsonl'), port: daemon.port });
  } finally {
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
    await fs.rm(base, { recursive: true, force: true });
  }
}

const args = (verb: 'install' | 'uninstall', env: Env, extra: string[] = [], home = env.home) => [
  'v2', 'gateway', verb, '--target', 'hermes', '--gateway-dir', env.gateway, '--hermes-home', home, '--hermes-bin', env.bin,
  ...(verb === 'install' ? ['--vault-root', env.vault, '--port', String(env.port)] : []), ...extra, '--json',
];
const run = (verb: 'install' | 'uninstall', env: Env, extra: string[] = [], vars: Record<string, string> = {}, home = env.home) => {
  const child = spawnSync(process.execPath, ['dist/src/cli.js', ...args(verb, env, extra, home)], { encoding: 'utf8', env: { ...process.env, FAKE_HERMES_LOG: env.log, ...vars } });
  return { exit: child.status, body: JSON.parse(child.stdout), stdout: child.stdout };
};
const apply = (env: Env, vars: Record<string, string> = {}, extra: string[] = []) => run('install', env, ['--apply', ...extra], vars);
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
const harnesses = (env: Env) => plainCli(['list', '--gateway-dir', env.gateway]).body.harnesses as Array<{ host: string }>;
const receiptFile = (env: Env) => path.join(env.gateway, 'installs', 'hermes.json');
const configFile = (env: Env) => path.join(env.home, 'config.yaml');
const envFile = (env: Env) => path.join(env.home, '.env');
const skillDir = (env: Env) => path.join(env.home, 'skills', 'theangry-skills-router');
const calls = async (env: Env) => (await fs.readFile(env.log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
const config = async (env: Env) => parseYaml(await fs.readFile(configFile(env), 'utf8').catch(() => '')) as { mcp_servers?: Record<string, { url?: string; headers?: Record<string, string> }> };
const envText = (env: Env) => fs.readFile(envFile(env), 'utf8').catch(() => '');
const tokenOf = async (env: Env) => /^MCP_THEANGRY_SKILLS_API_KEY=([0-9a-f]{64})$/m.exec(await envText(env))![1]!;
const accepted = (env: Env, token: string) => post(env.port, rpc('tools/list'), { token }).then((reply) => reply.status);
const KEY = 'MCP_THEANGRY_SKILLS_API_KEY';
const seed = async (env: Env, entries: { config?: object; env?: string }) => {
  await fs.mkdir(env.home, { recursive: true });
  if (entries.config) await fs.writeFile(configFile(env), dumpYaml(entries.config as Record<string, unknown>) + '\n');
  if (entries.env !== undefined) await fs.writeFile(envFile(env), entries.env, { mode: 0o600 });
};

test('preview describes every command, shows no token, and changes nothing', async () => {
  await withEnv(async (env) => {
    const { exit, body, stdout } = run('install', env);
    assert.equal(exit, 0, stdout);
    assert.equal(body.status, 'preview');
    assert.deepEqual(body.changes.map((c: { kind: string }) => c.kind), ['enroll_harness', 'write_skill', 'run_command', 'run_command', 'run_command', 'write_receipt']);
    const commands = body.changes.filter((c: { kind: string }) => c.kind === 'run_command').map((c: { detail: string }) => c.detail).join('\n');
    assert.match(commands, /hermes config set mcp_servers\.theangry-skills\.url http:\/\/127\.0\.0\.1:\d+\/mcp/);
    assert.ok(commands.includes('mcp_servers.theangry-skills.headers.Authorization Bearer ${MCP_THEANGRY_SKILLS_API_KEY}'));
    assert.ok(commands.includes(`hermes config set ${KEY} <token created at apply>`));
    assert.equal(/[0-9a-f]{64}/.test(stdout), false, 'no token in the preview');
    assert.match(body.reminder_hook, /not installed/);
    assert.equal(await exists(env.home), false);
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
    assert.deepEqual((await calls(env)).map((c) => c.slice(0, 3).join(' ')), ['config path', 'config env-path', 'config get mcp_servers.theangry-skills', `config get ${KEY}`], 'the only things it asked Hermes were where its files are and whether the names are free');
  });
});

test('apply registers the gateway through hermes config set, keeps the token out of config.yaml, and the token works', async () => {
  await withEnv(async (env) => {
    const done = apply(env);
    assert.equal(done.exit, 0, done.stdout);
    assert.equal(done.body.reason, 'installed');
    const token = await tokenOf(env);
    assert.equal(done.stdout.includes(token), false, 'the token is never printed');
    assert.equal(await accepted(env, token), 200, 'the gateway accepts the stored token');
    const entry = (await config(env)).mcp_servers!['theangry-skills']!;
    assert.equal(entry.url, `http://127.0.0.1:${env.port}/mcp`);
    assert.equal(entry.headers!.Authorization, 'Bearer ${MCP_THEANGRY_SKILLS_API_KEY}', 'a template: Hermes expands it when it connects');
    assert.equal((await fs.readFile(configFile(env), 'utf8')).includes(token), false, 'config.yaml never holds the token');
    assert.equal((await fs.stat(envFile(env))).mode & 0o777, 0o600);

    const verbs = (await calls(env)).map((c) => c.slice(0, 2).join(' '));
    assert.deepEqual(verbs, ['config path', 'config env-path', 'config get', 'config get', 'config get', 'config set', 'config set', 'config get', 'config set', 'config get', 'skills list']);
    assert.ok(!(await calls(env)).some((c) => c[0] === 'mcp'), 'hermes mcp add asks questions and writes the token even when it saves nothing: not used');
    const sets = (await calls(env)).filter((c) => c[1] === 'set');
    assert.deepEqual(sets.map((c) => c[2]), ['mcp_servers.theangry-skills.url', 'mcp_servers.theangry-skills.headers.Authorization', KEY]);

    const skill = await fs.readFile(path.join(skillDir(env), 'SKILL.md'), 'utf8');
    assert.match(skill, /^---\nname: theangry-skills-router\n/);
    assert.ok(skill.includes('`theangry-skills` MCP server') && !skill.includes('ToolSearch'));
    assert.deepEqual(harnesses(env).map((h) => h.host), ['hermes']);
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    assert.equal(receipt.state, 'installed');
    assert.equal(JSON.stringify(receipt).includes(token), false, 'a hash and a four-and-four mask, not the token');
    assert.equal(receipt.token_mask, `${token.slice(0, 4)}...${token.slice(-4)}`);
    assert.equal((await fs.stat(receiptFile(env))).mode & 0o777, 0o600);
  });
});

test('a home Hermes has not seen before prints a preamble first: that changes nothing about what is read', async () => {
  await withEnv(async (env) => {
    const done = apply(env, { FAKE_HERMES_PREAMBLE: '1' });
    assert.equal(done.exit, 0, done.stdout);
    const removed = run('uninstall', env, [], { FAKE_HERMES_PREAMBLE: '1' });
    assert.equal(removed.body.reason, 'uninstalled', JSON.stringify(removed.body));
    assert.equal((await config(env)).mcp_servers, undefined);
  });
});

test('uninstall removes the entry, the token and the skill, revokes the token, and is safe to repeat', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const token = await tokenOf(env);
    const removed = run('uninstall', env);
    assert.equal(removed.exit, 0, removed.stdout);
    assert.equal(removed.body.reason, 'uninstalled');
    assert.deepEqual(removed.body.removed, ['harness', 'config_entry', 'token', 'skill'], 'the gateway token is revoked first');
    assert.deepEqual((await config(env)).mcp_servers, undefined);
    assert.equal((await envText(env)).includes(KEY), false);
    assert.equal(await exists(skillDir(env)), false);
    assert.equal(await exists(path.join(env.home, 'skills')), true, "Hermes's own skills folder stays");
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
    assert.equal(await accepted(env, token), 401, 'and the token is dead');
    assert.equal(run('uninstall', env).body.reason, 'not_installed');
  });
});

test('everything of the operator\'s own in config.yaml and .env is left exactly as it was', async () => {
  await withEnv(async (env) => {
    await seed(env, { config: { model: 'x', mcp_servers: { other: { url: 'https://o.example/mcp' } } }, env: 'OPENAI_API_KEY=sk-keep-me\n' });
    assert.equal(apply(env).exit, 0);
    assert.equal(run('uninstall', env).exit, 0);
    assert.deepEqual(await config(env), { model: 'x', mcp_servers: { other: { url: 'https://o.example/mcp' } } });
    assert.equal(await envText(env), 'OPENAI_API_KEY=sk-keep-me\n');
  });
});

test('the install is refused, with nothing changed, when it should not go ahead', async () => {
  await withEnv(async (env) => {
    const untouched = async () => {
      assert.equal(await exists(receiptFile(env)), false);
      assert.deepEqual(harnesses(env), []);
      assert.equal(await exists(skillDir(env)), false);
    };
    // the name is taken
    await seed(env, { config: { mcp_servers: { 'theangry-skills': { url: 'https://x.example/mcp' } } } });
    assert.equal(apply(env).body.reason, 'mcp_name_taken');
    await untouched();
    assert.equal((await config(env)).mcp_servers!['theangry-skills']!.url, 'https://x.example/mcp');
    await fs.rm(configFile(env));
    // the operator's own key sits under the name the token would be stored as: never replaced
    await seed(env, { env: `${KEY}=their-own-secret-value\n` });
    assert.equal(apply(env).body.reason, 'env_key_taken');
    assert.equal(await envText(env), `${KEY}=their-own-secret-value\n`);
    await untouched();
    await fs.rm(envFile(env));
    // a skill folder is already there
    await fs.mkdir(skillDir(env), { recursive: true });
    assert.equal(apply(env).body.reason, 'skill_path_exists');
    await fs.rm(path.join(env.home, 'skills'), { recursive: true });
    await untouched();
    // Hermes cannot be asked
    assert.equal(apply(env, { FAKE_HERMES_FAIL: 'get' }).body.reason, 'hermes_unavailable');
    await untouched();
    // the vault must never be written into
    const inside = path.join(env.vault, 'hermes-home');
    assert.equal(run('install', env, ['--apply'], {}, inside).body.reason, 'hermes_home_unsafe');
    assert.equal(await exists(inside), false);
    // arguments
    for (const bad of [['--hermes-bin', 'relative/hermes'], ['--codex-home', env.base], ['--openclaw-state-dir', env.base]]) {
      const result = plainCli(['install', '--target', 'hermes', '--gateway-dir', env.gateway, '--vault-root', env.vault, ...bad]);
      assert.equal(result.body.reason, 'invalid_arguments', bad.join(' '));
    }
    for (const target of ['codex', 'openclaw', 'claude']) {
      assert.equal(plainCli(['install', '--target', target, '--gateway-dir', env.gateway, '--vault-root', env.vault, '--hermes-home', env.base]).body.reason, 'invalid_arguments', target);
    }
    assert.equal(plainCli(['install', '--target', 'codex', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--hermes-bin', '/bin/true']).body.reason, 'invalid_arguments');
    await untouched();
  });
});

test('a second install is refused, and uninstall for another home is refused', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    assert.equal(apply(env).body.reason, 'already_installed');
    assert.equal(run('uninstall', env, [], {}, path.join(env.base, 'other-home')).body.reason, 'hermes_home_mismatch');
    assert.equal(await exists(receiptFile(env)), true);
    assert.equal(run('uninstall', env).exit, 0);
  });
});

for (const [fail, undone] of [['set-url', 'nothing was set'], ['set-header', 'the url was taken back out'], ['set-token', 'the url and header were taken back out']] as const) {
  test(`if hermes refuses to write (${fail}) the install takes everything else back out: ${undone}`, async () => {
    await withEnv(async (env) => {
      const failed = apply(env, { FAKE_HERMES_FAIL: fail });
      assert.equal(failed.exit, 1);
      assert.equal(failed.body.reason, 'install_rolled_back');
      assert.equal(failed.body.incomplete_cleanup, undefined, JSON.stringify(failed.body));
      assert.deepEqual((await config(env)).mcp_servers, undefined);
      assert.equal((await envText(env)).includes(KEY), false);
      assert.equal(await exists(skillDir(env)), false);
      assert.equal(await exists(receiptFile(env)), false);
      assert.deepEqual(harnesses(env), [], 'and the token was revoked');
      assert.equal(apply(env).exit, 0, 'and a later install is clean');
    });
  });
}

test('an entry hermes reads back differently is not accepted, and what the install wrote (still exactly as written in the file) is taken out again', async () => {
  await withEnv(async (env) => {
    const lied = apply(env, { FAKE_HERMES_LIE_URL: 'http://127.0.0.1:1/mcp' });
    assert.equal(lied.body.reason, 'install_rolled_back');
    assert.ok(lied.body.failed_after.includes('set_token') && !lied.body.failed_after.includes('write_receipt'), JSON.stringify(lied.body));
    assert.equal(lied.body.incomplete_cleanup, undefined, JSON.stringify(lied.body));
    assert.equal(await exists(skillDir(env)), false);
    assert.deepEqual(harnesses(env), []);
    assert.equal((await config(env)).mcp_servers, undefined);
    assert.equal((await envText(env)).includes(KEY), false);
    assert.equal(await exists(receiptFile(env)), false);
  });
});

test('a skill hermes does not list is not accepted and is rolled back', async () => {
  await withEnv(async (env) => {
    const hidden = apply(env, { FAKE_HERMES_HIDE_SKILL: '1' });
    assert.equal(hidden.body.reason, 'install_rolled_back');
    assert.equal(hidden.body.incomplete_cleanup, undefined, JSON.stringify(hidden.body));
    assert.equal(await exists(skillDir(env)), false);
    assert.deepEqual((await config(env)).mcp_servers, undefined);
    assert.equal((await envText(env)).includes(KEY), false);
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
  });
});

test('an Authorization header that does not read back as the token is not accepted, and what the install wrote is taken out again', async () => {
  await withEnv(async (env) => {
    const lied = apply(env, { FAKE_HERMES_LIE_HEADER: 'Bearer somebody-elses-literal-token' });
    assert.equal(lied.body.reason, 'install_rolled_back', JSON.stringify(lied.body));
    assert.ok(lied.body.failed_after.includes('set_token') && !lied.body.failed_after.includes('write_receipt'), JSON.stringify(lied.body));
    assert.equal(lied.body.incomplete_cleanup, undefined, JSON.stringify(lied.body));
    assert.equal((await config(env)).mcp_servers, undefined);
    assert.equal((await envText(env)).includes(KEY), false);
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
  });
});

test('a stored token that is not the one that was written is not accepted: it is reported, not removed blind', async () => {
  await withEnv(async (env) => {
    const lied = apply(env, { FAKE_HERMES_STORE_OTHER_TOKEN: 'sk-somebody-elses-secret-value' });
    assert.equal(lied.body.reason, 'install_rolled_back', JSON.stringify(lied.body));
    assert.ok(lied.body.failed_after.includes('set_token') && !lied.body.failed_after.includes('write_receipt'), JSON.stringify(lied.body));
    assert.deepEqual(lied.body.incomplete_cleanup, ['config']);
    assert.equal(lied.body.journal_kept, true);
    assert.deepEqual(harnesses(env), [], 'the gateway token is revoked regardless');
    assert.equal(await exists(receiptFile(env)), true);
    assert.equal(await envText(env), `${KEY}=sk-somebody-elses-secret-value\n`);
  });
});

test('a skill hermes lists as disabled is not accepted', async () => {
  await withEnv(async (env) => {
    const disabled = apply(env, { FAKE_HERMES_DISABLE_SKILL: '1' });
    assert.equal(disabled.body.reason, 'install_rolled_back');
    assert.equal(disabled.body.incomplete_cleanup, undefined, JSON.stringify(disabled.body));
    assert.equal(await exists(skillDir(env)), false);
    assert.equal(await exists(receiptFile(env)), false);
  });
});

test('a Hermes that cannot say where its files are is unavailable, not a Hermes with files elsewhere', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, { FAKE_HERMES_FAIL: 'paths' }).body.reason, 'hermes_unavailable');
    assert.equal(await exists(env.home), false);
  });
});

test('only a clean "Config key not set" with exit 1 means a key is free: anything else is hermes failing', async () => {
  await withEnv(async (env) => {
    for (const fail of ['get-exit1', 'get-unset-exit2', 'get-unset-then-more']) {
      assert.equal(apply(env, { FAKE_HERMES_FAIL: fail }).body.reason, 'hermes_unavailable', fail);
      assert.equal(await exists(env.home), false, fail);
      assert.equal(await exists(receiptFile(env)), false, fail);
    }
  });
});

test('uninstall leaves a server entry somebody added a field to, or took one from, whole, and keeps the receipt', async () => {
  for (const edit of [
    (entry: { url?: string; headers?: Record<string, string> }) => { entry.headers!['X-Extra'] = 'theirs'; },
    (entry: { url?: string; headers?: Record<string, string> }) => { delete entry.headers; },
    (entry: { url?: string; headers?: Record<string, string> }) => { delete entry.url; },
    (entry: { url?: string; headers?: Record<string, string> & { timeout?: string } }) => { (entry as { timeout?: string }).timeout = '30'; },
  ]) {
    await withEnv(async (env) => {
      assert.equal(apply(env).exit, 0);
      const original = await config(env);
      edit(original.mcp_servers!['theangry-skills']!);
      await fs.writeFile(configFile(env), dumpYaml(original as Record<string, unknown>) + '\n');
      const before = await fs.readFile(configFile(env), 'utf8');
      const result = run('uninstall', env);
      assert.deepEqual(result.body.kept, ['config_entry_changed_kept'], JSON.stringify(result.body));
      assert.equal(await fs.readFile(configFile(env), 'utf8'), before, 'nothing of theirs was removed with ours');
      assert.equal((await envText(env)).includes(KEY), true, 'the token stays with the entry that may use it');
      assert.equal(await exists(receiptFile(env)), true);
      assert.deepEqual(harnesses(env), [], 'the gateway token is revoked regardless');
    });
  }
});

test('a replacement header that Hermes displays the same way as ours is not ours: the entry is left whole', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const ours = await tokenOf(env);
    const original = await config(env);
    original.mcp_servers!['theangry-skills']!.headers!.Authorization = `Bearer operator-credential-${ours.slice(-4)}`;
    await fs.writeFile(configFile(env), dumpYaml(original as Record<string, unknown>) + '\n');
    const before = await fs.readFile(configFile(env), 'utf8');
    const result = run('uninstall', env);
    assert.deepEqual(result.body.kept, ['config_entry_changed_kept'], JSON.stringify(result.body));
    assert.equal(await fs.readFile(configFile(env), 'utf8'), before);
    assert.equal(await exists(receiptFile(env)), true);
  });
});

for (const failing of [undefined, 'set-header'] as const) {
  test(`an operator header added to the entry between the install's writes is kept, never written over or removed${failing ? ' (and the header write fails too)' : ''}`, async () => {
    await withEnv(async (env) => {
      const result = apply(env, { FAKE_HERMES_COUNTER: path.join(env.base, 'counter'), FAKE_HERMES_AFTER_SETS: '1', FAKE_HERMES_SET_HOOK: 'operator-header', ...(failing ? { FAKE_HERMES_FAIL: failing } : {}) });
      assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
      assert.deepEqual(result.body.incomplete_cleanup, ['config'], 'what it cannot prove is its own is reported, not removed');
      assert.equal(result.body.journal_kept, true);
      assert.equal((await config(env)).mcp_servers!['theangry-skills']!.headers!.Authorization, 'Bearer operator-secret-ABCD');
      assert.equal((await envText(env)).includes(KEY), false, 'and no token was stored');
      assert.deepEqual(harnesses(env), []);
    });
  });
}

for (const variant of [
  (line: string) => `${line}\nMCP_THEANGRY_SKILLS_API_KEY=operator-value-ending-in-the-same-last-four\n`,
  (line: string) => `export ${line}`,
  (line: string) => line.replace('=', '="') + '"',
  (line: string) => `${line} # mine`,
  (line: string) => ` ${line}`,
  (line: string) => `${line}\nexport MCP_THEANGRY_SKILLS_API_KEY=operator-value-ending-in-the-same-last-four\n`,
  (line: string) => `${line}\n# note\rMCP_THEANGRY_SKILLS_API_KEY=operator-secret\n`,
  (line: string) => `OTHER= "prefix\n${line}\nTAIL=end"\n`,
  (line: string) => `OTHER='prefix\\'\n${line}\nTAIL=end'\n`,
] as const) {
  test('a token whose line in .env is not exactly as this install wrote it, or is defined twice, is not proven ours and is left', async () => {
    await withEnv(async (env) => {
      assert.equal(apply(env).exit, 0);
      const line = `${KEY}=${await tokenOf(env)}`;
      const edited = variant(line).replace(/\n?$/, '\n');
      await fs.writeFile(envFile(env), edited, { mode: 0o600 });
      const result = run('uninstall', env);
      assert.deepEqual(result.body.removed, ['harness', 'config_entry', 'skill'], JSON.stringify(result.body));
      assert.deepEqual(result.body.kept, ['token_changed_kept']);
      assert.equal(await envText(env), edited, 'the .env is exactly as the operator left it');
    });
  });
}

test('an entry in a layout that is not exactly the one this install wrote is not provably ours, whatever else is in the file', async () => {
  const entry = (url: string) => `  theangry-skills:\n    url: ${url}\n    headers:\n      Authorization: Bearer \${${KEY}}`;
  for (const [label, build] of [
    ['the entry written twice', (url: string) => `mcp_servers:\n${entry(url)}\n${entry(url)}\n`],
    ['mcp_servers written twice, ours first and theirs last (Hermes reads the last)', (url: string) => `mcp_servers:\n${entry(url)}\nmcp_servers:\n  theangry-skills:\n    url: https://theirs.example/mcp\n`],
    ['a flow-style entry', (url: string) => `mcp_servers:\n  theangry-skills: {url: ${url}}\n`],
    ['a trailing space', (url: string) => `mcp_servers:\n${entry(url)} \n`],
    ['a quoted key for a later entry of the same name', (url: string) => `mcp_servers:\n${entry(url)}\n  "theangry-skills":\n    url: https://theirs.example/mcp\n`],
    ['a quoted mcp_servers later in the file', (url: string) => `mcp_servers:\n${entry(url)}\n"mcp_servers":\n  other:\n    url: x\n`],
    ['a merge key in the block', (url: string) => `mcp_servers:\n${entry(url)}\n  <<: *base\n`],
    ['an anchor in the block', (url: string) => `mcp_servers:\n${entry(url)}\n  other: &base\n    url: x\n`],
    ['a quoted value that runs over several lines, with a # inside it', (url: string) => `mcp_servers:\n${entry(url)}\nnotes: "a # b\nmore"\n`],
    ['a quoted value that runs over several lines', (url: string) => `mcp_servers:\n${entry(url)}\nnotes: "prefix\nmore"\n`],
    ['the entry after a block scalar', (url: string) => `notes: |\n  text\nmcp_servers:\n${entry(url)}\n`],
    ['a complex key', (url: string) => `? other\n: value\nmcp_servers:\n${entry(url)}\n`],
    ['a tag', (url: string) => `model: !!str x\nmcp_servers:\n${entry(url)}\n`],
    ['a flow-style line at the top level', (url: string) => `mcp_servers:\n${entry(url)}\n{a: b}\n`],
    ['a lone carriage return in a comment', (url: string) => `mcp_servers:\n${entry(url)}\n# a\rb\n`],
    ['a second document', (url: string) => `mcp_servers:\n${entry(url)}\n---\nnotes:\n  a: b\n`],
    ['a comment inside', (url: string) => `mcp_servers:\n  theangry-skills:\n    # mine\n    url: ${url}\n    headers:\n      Authorization: Bearer \${${KEY}}\n`],
  ] as const) {
    await withEnv(async (env) => {
      assert.equal(apply(env).exit, 0, label);
      const url = `http://127.0.0.1:${env.port}/mcp`;
      await fs.writeFile(configFile(env), build(url));
      const before = await fs.readFile(configFile(env), 'utf8');
      const result = run('uninstall', env);
      assert.deepEqual(result.body.kept, ['config_entry_changed_kept'], label + JSON.stringify(result.body));
      assert.equal(await fs.readFile(configFile(env), 'utf8'), before, label);
    });
  }
  // and an entry that is exactly right is found, even with a decoy of the same name under another top-level key after it
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    await fs.appendFile(configFile(env), 'notes:\n  theangry-skills:\n    foo: bar\n');
    const result = run('uninstall', env);
    assert.deepEqual(result.body.removed, ['harness', 'config_entry', 'token', 'skill'], JSON.stringify(result.body));
    assert.match(await fs.readFile(configFile(env), 'utf8'), /notes:\n {2}theangry-skills:\n {4}foo: bar/, 'and what is not ours stays');
  });
});

test('legitimate layouts are not mistaken for tampering: a leading document marker, quoted values, and an ampersand in another server\'s URL', async () => {
  await withEnv(async (env) => {
    await seed(env, { config: { model: { default: '"some/model:latest"', note: "'it''s fine'" }, mcp_servers: { other: { url: 'https://other.example/mcp?a=1&b=2' } } } });
    assert.equal(apply(env).exit, 0);
    await fs.writeFile(configFile(env), `---\n${await fs.readFile(configFile(env), 'utf8')}`);
    const result = run('uninstall', env);
    assert.equal(result.body.reason, 'uninstalled', JSON.stringify(result.body));
    assert.deepEqual(result.body.removed, ['harness', 'config_entry', 'token', 'skill']);
    assert.equal((await config(env)).mcp_servers!.other!.url, 'https://other.example/mcp?a=1&b=2');
    assert.match(await fs.readFile(configFile(env), 'utf8'), /default: "some\/model:latest"\n {2}note: 'it''s fine'/, 'ordinary quoted values are not a hazard, and are left as they were');
    assert.equal((await config(env)).mcp_servers!['theangry-skills'], undefined);
  });
});

test('ordinary comments and Windows line endings are not mistaken for hidden structure', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    await fs.appendFile(configFile(env), "model: foo # use ' to quote strings\nother: bar # !important: keep this model\n");
    const result = run('uninstall', env);
    assert.equal(result.body.reason, 'uninstalled', JSON.stringify(result.body));
    assert.deepEqual(result.body.removed, ['harness', 'config_entry', 'token', 'skill']);
    assert.match(await fs.readFile(configFile(env), 'utf8'), /model: foo # use ' to quote strings\nother: bar # !important: keep this model/);
  });
  await withEnv(async (env) => {
    const crlf = '# keys\r\nOPENAI_API_KEY=sk-keep-me\r\nA="a b" # note\r\n';
    await fs.mkdir(env.home, { recursive: true });
    await fs.writeFile(envFile(env), crlf, { mode: 0o600 });
    assert.equal(apply(env).exit, 0);
    assert.equal(run('uninstall', env).body.reason, 'uninstalled');
    assert.equal(await envText(env), crlf.replace(/\r\n/g, '\n'), 'a .env with Windows line endings is accepted; Hermes itself rewrites it with plain ones');
  });
});

test('a config in which Hermes sees no entry of ours, even if our text is inside a multi-line value, has nothing of ours to remove: the proven token goes, the file is untouched', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const url = `http://127.0.0.1:${env.port}/mcp`;
    const wrapped = `notes: "prefix\nmcp_servers:\n  theangry-skills:\n    url: ${url}\n    headers:\n      Authorization: Bearer \${${KEY}}\nsuffix"\n`;
    await fs.writeFile(configFile(env), wrapped);
    const result = run('uninstall', env);
    assert.equal(result.body.reason, 'uninstalled', JSON.stringify(result.body));
    assert.deepEqual(result.body.removed, ['harness', 'config_entry_already_gone', 'token', 'skill']);
    assert.equal(await fs.readFile(configFile(env), 'utf8'), wrapped, 'the file is exactly as the operator left it');
    assert.equal((await envText(env)).includes(KEY), false);
  });
});

test('a header changed under the install before the token is written stops the install before any token is stored, and one changed after is not accepted', async () => {
  await withEnv(async (env) => {
    const result = apply(env, { FAKE_HERMES_COUNTER: path.join(env.base, 'counter'), FAKE_HERMES_AFTER_SETS: '2', FAKE_HERMES_SET_HOOK: 'operator-header' });
    assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
    assert.ok(!result.body.failed_after.includes('set_token'), JSON.stringify(result.body));
    assert.equal((await envText(env)).includes(KEY), false, 'no token was stored behind their header');
    assert.equal((await config(env)).mcp_servers!['theangry-skills']!.headers!.Authorization, 'Bearer operator-secret-ABCD');
  });
  await withEnv(async (env) => {
    // after the token is stored, a header Hermes displays exactly as ours is still not accepted: the file says it is not what was written
    const result = apply(env, { FAKE_HERMES_COUNTER: path.join(env.base, 'counter'), FAKE_HERMES_AFTER_SETS: '3', FAKE_HERMES_SET_HOOK: 'operator-header-lookalike' });
    assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
    assert.ok(result.body.failed_after.includes('set_token') && !result.body.failed_after.includes('write_receipt'), JSON.stringify(result.body));
    assert.equal((await config(env)).mcp_servers!['theangry-skills']!.headers!.Authorization.startsWith('Bearer operator-credential-'), true);
    assert.deepEqual(result.body.incomplete_cleanup, ['config']);
  });
});

test('lines of .env that could be one value or a quoted key hide whether a line is ours: nothing in such a file is treated as this install\'s', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const line = `${KEY}=${await tokenOf(env)}`;
    const edited = `OTHER="prefix\n${line}\nsuffix"\n'${KEY}'=operator-secret\n`;
    await fs.writeFile(envFile(env), edited, { mode: 0o600 });
    const result = run('uninstall', env);
    assert.deepEqual(result.body.kept, ['token_changed_kept'], JSON.stringify(result.body));
    assert.equal(await envText(env), edited, 'the operator\'s value is exactly as they left it');
  });
  await withEnv(async (env) => {
    await fs.mkdir(env.home, { recursive: true });
    await fs.writeFile(envFile(env), 'OTHER="prefix\nmore"\n', { mode: 0o600 });
    const refused = apply(env);
    assert.equal(refused.body.reason, 'env_file_unparsable');
    assert.equal(await envText(env), 'OTHER="prefix\nmore"\n');
    assert.deepEqual(harnesses(env), []);
  });
  await withEnv(async (env) => {
    // a stray line without a quote is ignored by a dotenv reader, and does not stop the install
    await fs.mkdir(env.home, { recursive: true });
    await fs.writeFile(envFile(env), '# keys\nOPENAI_API_KEY=sk-keep-me\n=\n', { mode: 0o600 });
    assert.equal(apply(env).exit, 0);
    assert.equal(run('uninstall', env).body.reason, 'uninstalled');
    assert.equal(await envText(env), '# keys\nOPENAI_API_KEY=sk-keep-me\n=\n');
  });
  await withEnv(async (env) => {
    // complete quoted values, with and without a comment after them, are ordinary and do not stop the install
    const ordinary = 'A="a b" # note\nB= \'it\\\'s\' # x\nC=plain # y\nD="say \\"hi\\""\n';
    await fs.mkdir(env.home, { recursive: true });
    await fs.writeFile(envFile(env), ordinary, { mode: 0o600 });
    assert.equal(apply(env).exit, 0);
    assert.equal(run('uninstall', env).body.reason, 'uninstalled');
    assert.equal(await envText(env), ordinary);
  });
});

test('a replacement token that shows the same first and last four characters is still not this install\'s token', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const ours = await tokenOf(env);
    const lookalike = `${ours.slice(0, 4)}${'f'.repeat(56)}${ours.slice(-4)}`;
    await fs.writeFile(envFile(env), `${KEY}=${lookalike}\n`, { mode: 0o600 });
    const result = run('uninstall', env);
    assert.deepEqual(result.body.removed, ['harness', 'config_entry', 'skill']);
    assert.deepEqual(result.body.kept, ['token_changed_kept']);
    assert.equal(await envText(env), `${KEY}=${lookalike}\n`);
  });
});

test('a key that is gone by the time it is removed is what was wanted', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const result = run('uninstall', env, [], { FAKE_HERMES_UNSET_VANISHES: '1' });
    assert.equal(result.body.reason, 'uninstalled', JSON.stringify(result.body));
  });
});

test('the install does not go ahead when Hermes\'s files are somewhere else, or inside the vault by any route', async () => {
  await withEnv(async (env) => {
    // a home inside the vault whose skills folder leads out of it: config.yaml and .env would still be written inside the vault
    const inside = path.join(env.vault, 'hermes-home');
    await fs.mkdir(inside);
    const outside = path.join(env.base, 'outside-skills');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(inside, 'skills'));
    const result = run('install', env, ['--apply'], {}, inside);
    assert.equal(result.body.reason, 'hermes_home_unsafe');
    assert.equal(await exists(path.join(inside, 'config.yaml')), false);
    assert.equal(await exists(path.join(inside, '.env')), false);
    assert.deepEqual(harnesses(env), []);
  });
});

test('files Hermes names outside its home, a skills folder that is a link into the vault, and a chain of links too long to follow are all refused', async () => {
  await withEnv(async (env) => {
    for (const which of ['1', 'config', 'env']) {
      assert.equal(apply(env, { FAKE_HERMES_PATHS_ELSEWHERE: which }).body.reason, 'hermes_files_elsewhere', which);
    }
    assert.equal(await exists(path.join(env.base, 'elsewhere')), false);
    assert.deepEqual(harnesses(env), []);
    await fs.mkdir(env.home, { recursive: true });
    await fs.symlink(env.vault, path.join(env.home, 'skills'));
    assert.equal(apply(env).body.reason, 'hermes_home_unsafe');
    assert.deepEqual((await fs.readdir(env.vault)).sort(), ['sample-skill'], 'nothing went into the vault');
    await fs.rm(path.join(env.home, 'skills'));
    // config.yaml is the first of ten links, the last of which leads into the vault: too many to follow is not a pass
    let next = path.join(env.vault, 'sample-skill', 'far-end');
    for (let i = 9; i >= 1; i--) { const link = path.join(env.base, `hop-${i}`); await fs.symlink(next, link); next = link; }
    await fs.symlink(next, configFile(env));
    assert.equal(apply(env).body.reason, 'hermes_home_unsafe');
    assert.deepEqual(harnesses(env), []);
  });
});

test('uninstall does not touch anything when Hermes names a config.yaml or .env somewhere other than its home', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const before = await envText(env);
    for (const which of ['1', 'config', 'env']) {
      const result = run('uninstall', env, [], { FAKE_HERMES_PATHS_ELSEWHERE: which });
      assert.ok(result.body.kept.includes('config_not_removed'), which + JSON.stringify(result.body));
    }
    assert.equal(await envText(env), before);
    assert.equal((await config(env)).mcp_servers!['theangry-skills'] !== undefined, true, 'and nothing was removed before that was known');
    assert.equal(await exists(receiptFile(env)), true);
  });
});

test('a stored token that shows the same first and last four characters as the one written is still not accepted', async () => {
  await withEnv(async (env) => {
    const result = apply(env, { FAKE_HERMES_STORE_OTHER_TOKEN: 'lookalike' });
    assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
    assert.ok(!result.body.failed_after.includes('write_receipt'));
    assert.equal(await exists(receiptFile(env)) && JSON.parse(await fs.readFile(receiptFile(env), 'utf8')).state === 'installed', false);
  });
});

test('an .env that other users can read is refused, and so is one that ends up readable', async () => {
  await withEnv(async (env) => {
    await fs.mkdir(env.home, { recursive: true });
    await fs.writeFile(envFile(env), 'OPENAI_API_KEY=sk-keep-me\n', { mode: 0o644 });
    const refused = apply(env);
    assert.equal(refused.body.reason, 'env_file_readable_by_others');
    assert.equal(await envText(env), 'OPENAI_API_KEY=sk-keep-me\n');
    assert.deepEqual(harnesses(env), []);
    assert.equal((await fs.stat(envFile(env))).mode & 0o777, 0o644, 'its permissions are the operator\'s to change');
  });
});

test('a server name or a key that appears after the plan looked is not written over', async () => {
  await withEnv(async (env) => {
    const hooked = { FAKE_HERMES_COUNTER: path.join(env.base, 'counter'), FAKE_HERMES_AFTER_GETS: '2' };
    const key = apply(env, { ...hooked, FAKE_HERMES_HOOK: 'operator-env-key' });
    assert.equal(key.body.reason, 'install_rolled_back', JSON.stringify(key.body));
    assert.equal(key.body.incomplete_cleanup, undefined, JSON.stringify(key.body));
    assert.equal(await envText(env), `${KEY}=their-own-secret-value\n`, 'their key was not replaced');
    assert.equal((await config(env)).mcp_servers, undefined, 'and what this install had written is gone');
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
    assert.equal(await exists(skillDir(env)), false);
  });
  await withEnv(async (env) => {
    const hooked = { FAKE_HERMES_COUNTER: path.join(env.base, 'counter'), FAKE_HERMES_AFTER_GETS: '2' };
    const entry = apply(env, { ...hooked, FAKE_HERMES_HOOK: 'operator-entry' });
    assert.equal(entry.body.reason, 'install_rolled_back', JSON.stringify(entry.body));
    assert.equal(entry.body.incomplete_cleanup, undefined, JSON.stringify(entry.body));
    assert.equal((await config(env)).mcp_servers!['theangry-skills']!.url, 'https://theirs.example/mcp', 'their entry was not touched');
    assert.equal((await envText(env)).includes(KEY), false);
    assert.equal(await exists(receiptFile(env)), false);
  });
});

test('a skills folder swapped for a link into the vault between the plan and the write is caught, and nothing is written there', async () => {
  await withEnv(async (env) => {
    const result = apply(env, { FAKE_HERMES_COUNTER: path.join(env.base, 'counter'), FAKE_HERMES_AFTER_GETS: '2', FAKE_HERMES_HOOK: `swap-skills:${env.vault}` });
    assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
    assert.equal(await exists(path.join(env.vault, 'theangry-skills-router')), false, 'nothing went into the vault');
    assert.deepEqual((await fs.readdir(env.vault)).sort(), ['sample-skill']);
    assert.deepEqual(harnesses(env), []);
  });
});

test('a config.yaml that becomes a link into the vault between the plan and the write is caught, and nothing is written through it', async () => {
  await withEnv(async (env) => {
    const target = path.join(env.vault, 'sample-skill', 'config-target');
    const result = apply(env, { FAKE_HERMES_COUNTER: path.join(env.base, 'counter'), FAKE_HERMES_AFTER_GETS: '2', FAKE_HERMES_HOOK: `swap-config:${target}` });
    assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
    assert.equal(await exists(target), false, 'nothing was written into the vault');
    assert.deepEqual(harnesses(env), []);
  });
});

test('an .env that hermes creates readable by others is not accepted, and what was written is taken out again', async () => {
  await withEnv(async (env) => {
    const result = apply(env, { FAKE_HERMES_ENV_MODE: '644' });
    assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
    assert.ok(result.body.failed_after.includes('set_token') && !result.body.failed_after.includes('write_receipt'));
    assert.equal(result.body.incomplete_cleanup, undefined, JSON.stringify(result.body));
    assert.equal((await envText(env)).includes(KEY), false);
    assert.equal((await config(env)).mcp_servers, undefined);
    assert.deepEqual(harnesses(env), []);
  });
});

test('uninstall revokes the gateway token even when Hermes can no longer be found, and keeps the receipt', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const token = await tokenOf(env);
    const gone = spawnSync(process.execPath, ['dist/src/cli.js', ...args('uninstall', env).map((a) => (a === env.bin ? path.join(env.base, 'no-such-hermes') : a))], { encoding: 'utf8' });
    const body = JSON.parse(gone.stdout);
    assert.equal(body.reason, 'hermes_not_found', gone.stdout);
    assert.deepEqual(body.removed, ['harness']);
    assert.equal(await accepted(env, token), 401);
    assert.equal(await exists(receiptFile(env)), true);
    assert.equal(run('uninstall', env).body.reason, 'uninstalled', 'and a later uninstall, with Hermes, finishes it');
  });
});

test('a skill folder that is a link to an identical copy elsewhere is not followed, and a SKILL.md that is a link is not deleted through', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const copy = path.join(env.base, 'copy');
    await fs.mkdir(copy);
    await fs.copyFile(path.join(skillDir(env), 'SKILL.md'), path.join(copy, 'SKILL.md'));
    await fs.rename(skillDir(env), path.join(env.base, 'moved'));
    await fs.symlink(copy, skillDir(env));
    assert.deepEqual(run('uninstall', env).body.kept, ['skill_changed_kept']);
    assert.equal(await exists(path.join(copy, 'SKILL.md')), true, 'what the link led to is not ours to delete');
    assert.equal((await fs.lstat(skillDir(env))).isSymbolicLink(), true);
  });
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const elsewhere = path.join(env.base, 'elsewhere.md');
    await fs.copyFile(path.join(skillDir(env), 'SKILL.md'), elsewhere);
    await fs.rm(path.join(skillDir(env), 'SKILL.md'));
    await fs.symlink(elsewhere, path.join(skillDir(env), 'SKILL.md'));
    assert.deepEqual(run('uninstall', env).body.kept, ['skill_changed_kept']);
    assert.equal((await fs.lstat(path.join(skillDir(env), 'SKILL.md'))).isSymbolicLink(), true, 'the operator\'s link is left');
    assert.equal(await exists(elsewhere), true);
  });
});

test('a token that cannot be revoked keeps the receipt, and says so, until it can be', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const token = await tokenOf(env);
    const entries = path.join(env.gateway, 'harnesses');
    await fs.chmod(entries, 0o500); // the registry entry cannot be deleted
    try {
      const result = run('uninstall', env);
      assert.ok(result.body.kept.includes('harness_not_revoked'), JSON.stringify(result.body));
      assert.equal(result.body.reason, 'uninstalled_with_leftovers');
      assert.equal(await exists(receiptFile(env)), true, 'the receipt is the only record that a token is still out there');
      assert.equal(await accepted(env, token), 200, 'and that is the truth: it still works');
    } finally {
      await fs.chmod(entries, 0o700);
    }
    assert.equal(run('uninstall', env).body.reason, 'uninstalled');
    assert.equal(await accepted(env, token), 401);
  });
});

test('uninstall leaves a skill folder that was replaced by a link or a file, notes one that is gone, and finishes the rest', async () => {
  const inVault = (env: Env) => path.join(env.vault, 'theangry-skills-router');
  for (const [what, change, kept, gone] of [
    ['a link into the vault', async (env: Env) => { await fs.rename(skillDir(env), inVault(env)); await fs.symlink(inVault(env), skillDir(env)); }, ['skill_changed_kept'], false],
    ['a file', async (env: Env) => { await fs.rm(skillDir(env), { recursive: true }); await fs.writeFile(skillDir(env), 'mine'); }, ['skill_changed_kept'], false],
    ['nothing', async (env: Env) => { await fs.rm(skillDir(env), { recursive: true }); }, [], true],
  ] as const) {
    await withEnv(async (env) => {
      assert.equal(apply(env).exit, 0);
      await change(env);
      const result = run('uninstall', env);
      assert.equal(result.exit, 0, `${what}: ${result.stdout}`);
      assert.deepEqual(result.body.kept ?? [], kept, what);
      assert.equal(result.body.removed.includes('skill_already_gone'), gone, what);
      assert.equal(await exists(skillDir(env)), !gone, `${what}: it was left where it was`);
      if (what === 'a link into the vault') assert.equal(await exists(path.join(inVault(env), 'SKILL.md')), true, 'what is in the vault is still there');
      assert.deepEqual(harnesses(env), [], `${what}: the token is revoked all the same`);
      assert.equal((await config(env)).mcp_servers, undefined, `${what}: and so is the config entry`);
    });
  }
});

test('a Hermes home reached through a link higher up the path is still a plain folder to uninstall', async () => {
  await withEnv(async (env) => {
    const real = path.join(env.base, 'real');
    await fs.mkdir(real);
    await fs.symlink(real, path.join(env.base, 'link'));
    const home = path.join(env.base, 'link', 'hermes home');
    const done = run('install', env, ['--apply'], {}, home);
    assert.equal(done.exit, 0, done.stdout);
    assert.equal(await exists(path.join(real, 'hermes home', 'skills', 'theangry-skills-router', 'SKILL.md')), true);
    const removed = run('uninstall', env, [], {}, home);
    assert.equal(removed.body.reason, 'uninstalled', JSON.stringify(removed.body));
    assert.equal(await exists(path.join(real, 'hermes home', 'skills', 'theangry-skills-router')), false);
  });
});

for (const [what, planted] of [['another install\'s receipt', JSON.stringify({ harness_id: 'hermes-aaaaaaaaaaaaaaaa' })], ['something that is not a receipt', 'not json at all']] as const) {
  test(`an install that finds ${what} where its journal goes, after it planned, rolls back and leaves it alone`, async () => {
    await withEnv(async (env) => {
      const result = apply(env, { FAKE_HERMES_COUNTER: path.join(env.base, 'counter'), FAKE_HERMES_AFTER_GETS: '1', FAKE_HERMES_HOOK: `plant-file:${receiptFile(env)}`, FAKE_HERMES_PLANT_CONTENT: planted });
      assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
      assert.equal(await fs.readFile(receiptFile(env), 'utf8'), planted, 'it was not this install\'s, so it was not removed');
      assert.deepEqual(harnesses(env), []);
    });
  });
}

test('a rolled-back install whose journal cannot be removed says so and keeps it, instead of taking it for nothing to do', async () => {
  await withEnv(async (env) => {
    const installs = path.join(env.gateway, 'installs');
    try {
      const result = apply(env, { FAKE_HERMES_FAIL: 'set-url', FAKE_HERMES_FAIL_CHMOD: installs });
      assert.equal(result.body.reason, 'install_rolled_back', JSON.stringify(result.body));
      assert.deepEqual(result.body.incomplete_cleanup, ['receipt'], JSON.stringify(result.body));
      assert.equal(result.body.journal_kept, true);
      assert.equal(await exists(receiptFile(env)), true);
    } finally {
      await fs.chmod(installs, 0o700);
    }
  });
});

test('a home with a line break in it is refused before anything is asked of hermes or written', async () => {
  await withEnv(async (env) => {
    const result = run('install', env, ['--apply'], {}, path.join(env.base, 'line\nbreak'));
    assert.equal(result.body.reason, 'hermes_home_invalid');
    assert.deepEqual(await calls(env), []);
    assert.deepEqual(harnesses(env), []);
  });
});

test('without a home given, hermes is run with HERMES_HOME unset when the environment holds only blanks, and with it when it holds a path', async () => {
  await withEnv(async (env) => {
    const envLog = path.join(env.base, 'env.log');
    const viaEnv = (value: string) => spawnSync(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', 'install', '--target', 'hermes', '--gateway-dir', env.gateway, '--hermes-bin', env.bin, '--vault-root', env.vault, '--port', String(env.port), '--json'],
      { encoding: 'utf8', env: { ...process.env, HERMES_HOME: value, FAKE_HERMES_ENV_LOG: envLog } });
    // previews only: the fake is asked two read-only questions and writes nothing
    viaEnv('   ');
    assert.deepEqual((await fs.readFile(envLog, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)), [null, null, null, null], 'a blank HERMES_HOME is not passed on');
    await fs.rm(envLog);
    assert.equal(JSON.parse(viaEnv(env.home).stdout).status, 'preview');
    assert.deepEqual((await fs.readFile(envLog, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)), [env.home, env.home, env.home, env.home], 'a real one is');
    assert.equal(await exists(env.home), false, 'and nothing was written');
  });
});

test('with no home given anywhere, the install plans for HOME/.hermes, the home hermes itself uses', async () => {
  await withEnv(async (env) => {
    const account = path.join(env.base, 'account');
    await fs.mkdir(account);
    const { HERMES_HOME: _, ...inherited } = process.env;
    const child = spawnSync(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', 'install', '--target', 'hermes', '--gateway-dir', env.gateway, '--hermes-bin', env.bin, '--vault-root', env.vault, '--port', String(env.port), '--json'],
      { encoding: 'utf8', env: { ...inherited, HOME: account } });
    const body = JSON.parse(child.stdout) as { status: string; reason: string; changes?: Array<{ kind: string; detail: string }> };
    assert.deepEqual([body.status, body.reason], ['preview', 'nothing_changed']);
    assert.ok(body.changes!.find((change) => change.kind === 'write_skill')!.detail.startsWith(path.join(account, '.hermes', 'skills', 'theangry-skills-router')));
  });
});

test('uninstall leaves a server somebody pointed elsewhere, and a token somebody replaced, and keeps the receipt', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const original = await config(env);
    original.mcp_servers!['theangry-skills']!.url = 'https://elsewhere.example/mcp';
    await fs.writeFile(configFile(env), dumpYaml(original as Record<string, unknown>) + '\n');
    const result = run('uninstall', env);
    assert.equal(result.body.reason, 'uninstalled_with_leftovers');
    assert.deepEqual(result.body.kept, ['config_entry_changed_kept']);
    assert.equal((await config(env)).mcp_servers!['theangry-skills']!.url, 'https://elsewhere.example/mcp');
    assert.equal((await envText(env)).includes(KEY), true, 'the token stays with the entry that uses it');
    assert.equal(await exists(skillDir(env)), false, 'the skill, which is untouched, goes');
    assert.deepEqual(harnesses(env), [], 'the token is revoked either way');
    assert.equal(await exists(receiptFile(env)), true, 'the record of what is left is kept');
  });
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    await fs.writeFile(envFile(env), `${KEY}=their-replacement-secret\n`);
    const result = run('uninstall', env);
    // the entry is still exactly what was written (a template), so it goes; the key it named now holds somebody else's value, which stays
    assert.deepEqual(result.body.removed, ['harness', 'config_entry', 'skill']);
    assert.deepEqual(result.body.kept, ['token_changed_kept']);
    assert.equal(await envText(env), `${KEY}=their-replacement-secret\n`, 'their key is theirs');
    assert.equal((await config(env)).mcp_servers, undefined);
    assert.equal(await exists(receiptFile(env)), false);
  });
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const original = await config(env);
    original.mcp_servers!['theangry-skills']!.headers!.Authorization = 'Bearer somebody-elses-literal-token';
    await fs.writeFile(configFile(env), dumpYaml(original as Record<string, unknown>) + '\n');
    assert.deepEqual(run('uninstall', env).body.kept, ['config_entry_changed_kept']);
    assert.equal((await config(env)).mcp_servers!['theangry-skills']!.headers!.Authorization, 'Bearer somebody-elses-literal-token');
  });
});

test('uninstall when hermes cannot be asked keeps the receipt, and still revokes the token', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const failed = run('uninstall', env, [], { FAKE_HERMES_FAIL: 'get' });
    assert.ok(failed.body.kept.includes('config_not_removed'), JSON.stringify(failed.body));
    assert.equal(await exists(receiptFile(env)), true);
    assert.deepEqual(harnesses(env), []);
    assert.equal((await config(env)).mcp_servers!['theangry-skills'] !== undefined, true);
    const retried = run('uninstall', env);
    assert.equal(retried.body.reason, 'uninstalled', JSON.stringify(retried.body));
    assert.equal(await exists(receiptFile(env)), false);
  });
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const failed = run('uninstall', env, [], { FAKE_HERMES_FAIL: 'unset' });
    assert.ok(failed.body.kept.includes('config_not_removed'), JSON.stringify(failed.body));
    assert.equal(await exists(receiptFile(env)), true);
  });
});

test('uninstall leaves a skill folder the operator changed, added to, or replaced with a link', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    await fs.appendFile(path.join(skillDir(env), 'SKILL.md'), '\nmine\n');
    const edited = run('uninstall', env);
    assert.deepEqual(edited.body.kept, ['skill_changed_kept']);
    assert.equal(await exists(path.join(skillDir(env), 'SKILL.md')), true);
    assert.equal(await exists(receiptFile(env)), false, 'nothing of the config or token is left, so the receipt goes');
  });
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    await fs.writeFile(path.join(skillDir(env), 'notes.md'), 'mine');
    assert.deepEqual(run('uninstall', env).body.kept, ['skill_changed_kept']);
    assert.equal(await exists(path.join(skillDir(env), 'notes.md')), true);
    assert.equal(await exists(path.join(skillDir(env), 'SKILL.md')), true, 'nothing is removed from a folder that is no longer what was installed');
  });
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const elsewhere = path.join(env.base, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(elsewhere, 'precious.txt'), 'keep');
    await fs.rename(skillDir(env), path.join(env.base, 'moved'));
    await fs.symlink(elsewhere, skillDir(env));
    assert.deepEqual(run('uninstall', env).body.kept, ['skill_changed_kept']);
    assert.equal(await fs.readFile(path.join(elsewhere, 'precious.txt'), 'utf8'), 'keep');
  });
});

test('a skill folder that is already gone is not an error', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    await fs.rm(skillDir(env), { recursive: true });
    const result = run('uninstall', env);
    assert.equal(result.body.reason, 'uninstalled');
    assert.deepEqual(result.body.removed, ['harness', 'config_entry', 'token', 'skill_already_gone']);
  });
});

test('a damaged or foreign receipt is refused, never trusted', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    for (const change of [{ skill_dir: path.join(env.base, 'other', 'theangry-skills-router') }, { env_key: 'PATH' }, { hermes_home: 'relative/home' }, { url: 'https://x.example/mcp' }, { token_mask: 'not-a-mask' }, { mcp_name: 'a b' }]) {
      await fs.writeFile(receiptFile(env), JSON.stringify({ ...receipt, ...change }));
      assert.equal(run('uninstall', env).body.reason, 'receipt_invalid', JSON.stringify(change));
      assert.equal(run('install', env).body.reason, 'receipt_invalid');
    }
    await fs.writeFile(receiptFile(env), JSON.stringify(receipt));
    assert.equal(run('uninstall', env).exit, 0);
  });
});

// The real Hermes, in a throwaway HERMES_HOME. Slow (Hermes prepares its own Python runtime for a new home), so opt in:
// THEANGRY_REAL_HERMES=1 npm test
test('end to end against the real Hermes, in an isolated home', { skip: process.env.THEANGRY_REAL_HERMES !== '1' }, async () => {
  const real = await resolveHostBinary('hermes');
  assert.ok(real, 'hermes is installed');
  await withEnv(async (env) => {
    env.bin = real!;
    const done = apply(env);
    assert.equal(done.exit, 0, done.stdout);
    const token = await tokenOf(env);
    assert.equal(await accepted(env, token), 200);
    const listed = spawnSync(real!, ['mcp', 'list'], { encoding: 'utf8', env: { ...process.env, HERMES_HOME: env.home } });
    assert.match(listed.stdout, /theangry-skills\s+http:\/\/127\.0\.0\.1:\d+\/mcp/);
    const tested = spawnSync(real!, ['mcp', 'test', 'theangry-skills'], { encoding: 'utf8', env: { ...process.env, HERMES_HOME: env.home }, timeout: 120_000 });
    assert.equal(tested.status, 0, tested.stdout + tested.stderr);
    const removed = run('uninstall', env);
    assert.equal(removed.body.reason, 'uninstalled', JSON.stringify(removed.body));
    assert.equal(await exists(skillDir(env)), false);
    assert.equal((await envText(env)).includes(KEY), false);
    assert.equal(await accepted(env, token), 401);
  });
});

test('against the real Hermes, a replacement header that prints like ours and a second definition of our key are left alone', { skip: process.env.THEANGRY_REAL_HERMES !== '1' }, async () => {
  const real = await resolveHostBinary('hermes');
  assert.ok(real, 'hermes is installed');
  const hermes = (env: Env, ...rest: string[]) => spawnSync(real!, rest, { encoding: 'utf8', env: { ...process.env, HERMES_HOME: env.home }, timeout: 120_000 });
  await withEnv(async (env) => {
    env.bin = real!;
    assert.equal(apply(env).exit, 0);
    const ours = await tokenOf(env);
    assert.equal(hermes(env, 'config', 'set', 'mcp_servers.theangry-skills.headers.Authorization', `Bearer operator-credential-${ours.slice(-4)}`).status, 0);
    const result = run('uninstall', env);
    assert.deepEqual(result.body.kept, ['config_entry_changed_kept'], JSON.stringify(result.body));
    assert.match(await fs.readFile(configFile(env), 'utf8'), /Authorization: Bearer operator-credential-/);
  });
  await withEnv(async (env) => {
    env.bin = real!;
    assert.equal(apply(env).exit, 0);
    const ours = await tokenOf(env);
    const doubled = `${(await envText(env)).trimEnd()}\n${KEY}=operator-credential-${ours.slice(-4)}\n`;
    await fs.writeFile(envFile(env), doubled, { mode: 0o600 });
    const result = run('uninstall', env);
    assert.deepEqual(result.body.kept, ['token_changed_kept'], JSON.stringify(result.body));
    assert.equal(await envText(env), doubled);
  });
  await withEnv(async (env) => {
    env.bin = real!;
    assert.equal(apply(env).exit, 0);
    const ours = await tokenOf(env);
    const multiline = `OTHER="prefix\n${KEY}=${ours}\nsuffix"\n'${KEY}'=operator-secret\n`;
    await fs.writeFile(envFile(env), multiline, { mode: 0o600 });
    const result = run('uninstall', env);
    assert.deepEqual(result.body.kept, ['token_changed_kept'], JSON.stringify(result.body));
    assert.equal(await envText(env), multiline);
  });
});

test('against the real Hermes, a populated config.yaml and .env (comments, quoted strings, lists, another server) survive an install and an uninstall unchanged', { skip: process.env.THEANGRY_REAL_HERMES !== '1' }, async () => {
  const real = await resolveHostBinary('hermes');
  assert.ok(real, 'hermes is installed');
  await withEnv(async (env) => {
    env.bin = real!;
    await fs.mkdir(env.home, { recursive: true });
    const populated = '# my hermes\nmodel:\n  default: "some/model:latest"\n  provider: openrouter\ntoolsets:\n  - web\n  - terminal\nmcp_servers:\n  other:\n    url: https://other.example/mcp\n    headers:\n      X-Note: "hello: world"\nterminal:\n  cwd: .\n';
    await fs.writeFile(configFile(env), populated);
    const dotenv = '# keys\nOPENAI_API_KEY=sk-keep-me\nQUOTED="a b"\n';
    await fs.writeFile(envFile(env), dotenv, { mode: 0o600 });
    const done = apply(env);
    assert.equal(done.exit, 0, done.stdout);
    const during = await fs.readFile(configFile(env), 'utf8');
    assert.ok(during.includes('"some/model:latest"') && during.includes('  - web') && during.includes('  other:'), 'what was there is still there');
    assert.equal(await accepted(env, await tokenOf(env)), 200);
    const removed = run('uninstall', env);
    assert.equal(removed.body.reason, 'uninstalled', JSON.stringify(removed.body));
    const after = await fs.readFile(configFile(env), 'utf8');
    assert.ok(after.includes('"some/model:latest"') && after.includes('  - web') && after.includes('  other:') && after.includes('"hello: world"'), after);
    assert.equal(after.includes('theangry-skills'), false);
    assert.equal(await envText(env), dotenv + '', 'the .env is as it was');
  });
});

test('against the real Hermes, a config with ordinary inline comments and a .env with Windows line endings install and uninstall cleanly', { skip: process.env.THEANGRY_REAL_HERMES !== '1' }, async () => {
  const real = await resolveHostBinary('hermes');
  assert.ok(real, 'hermes is installed');
  await withEnv(async (env) => {
    env.bin = real!;
    await fs.mkdir(env.home, { recursive: true });
    await fs.writeFile(configFile(env), "model: foo # use ' to quote strings\nother: bar # !important: keep this model\n");
    const crlf = '# keys\r\nOPENAI_API_KEY=sk-keep-me\r\nA="a b" # note\r\n';
    await fs.writeFile(envFile(env), crlf, { mode: 0o600 });
    const done = apply(env);
    assert.equal(done.exit, 0, done.stdout);
    const removed = run('uninstall', env);
    assert.equal(removed.body.reason, 'uninstalled', JSON.stringify(removed.body));
    assert.match(await fs.readFile(configFile(env), 'utf8'), /model: foo # use ' to quote strings/);
    assert.equal(await envText(env), crlf.replace(/\r\n/g, '\n'), 'Hermes itself rewrites the file with plain line endings');
  });
});
