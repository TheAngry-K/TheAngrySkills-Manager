import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, realpathSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startGateway, type Gateway } from '../src/gateway/server.js';
import { fakeClaudeSource } from './fixtures/fake-claude.js';
import { cli } from './fixtures/gateway.js';
import { isRecord } from './fixtures/is-record.js';
import { fakeSystemOne, privateKey, type Answering } from './fixtures/system-one.js';

type Model = Awaited<ReturnType<typeof fakeSystemOne>>;
type Env = { base: string; vault: string; gateway: string; config: string; port: number; bin: string; model: Model | null; serving: Gateway | null };
type Setup = { model?: Answering; serve: boolean };

const prompt = 'make the landing page fonts nicer';
const reminder = /Skill vault: before deciding no skill applies, call mcp__theangry-skills__search/;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address !== null && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function withEnv(setup: Setup, run: (env: Env) => Promise<void>) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-hint-'));
  const vault = path.join(base, 'vault');
  for (const [folder, description] of [['alpha-design', 'Polish landing page typography and layout'], ['beta-security', 'Audit authentication flows']]) {
    await fs.mkdir(path.join(vault, folder!), { recursive: true });
    await fs.writeFile(path.join(vault, folder!, 'SKILL.md'), `---\nname: ${folder}\ndescription: ${description}\n---\n# ${folder}\n`);
  }
  const env: Env = { base, vault, gateway: path.join(base, 'gate way'), config: path.join(base, 'claude config'), port: await freePort(), bin: path.join(base, 'claude'), model: null, serving: null };
  await fs.mkdir(env.config);
  await fs.writeFile(env.bin, fakeClaudeSource(process.execPath), { mode: 0o755 });
  try {
    assert.equal(install(env).exit, 0);
    if (setup.model) {
      env.model = await fakeSystemOne(setup.model);
      const set = cli(['hint', '--gateway-dir', env.gateway, '--action', 'set', '--key-file', await privateKey(), '--base-url', env.model.url]);
      assert.equal(set.exit, 0, JSON.stringify(set.body));
    }
    if (setup.serve) env.serving = await startGateway({ gatewayDir: env.gateway, port: env.port });
    await run(env);
  } finally {
    await env.serving?.close();
    await env.model?.close();
    await fs.rm(base, { recursive: true, force: true });
  }
}

const install = (env: Env) => cli(['install', '--target', 'claude', '--gateway-dir', env.gateway, '--vault-root', env.vault,
  '--port', String(env.port), '--claude-config-dir', env.config, '--claude-bin', env.bin, '--apply']);
const uninstall = (env: Env) => cli(['uninstall', '--target', 'claude', '--gateway-dir', env.gateway, '--claude-config-dir', env.config, '--claude-bin', env.bin]);
const pluginDir = (env: Env) => path.join(env.config, 'skills', 'theangry-skills');
const tokenFile = (env: Env) => path.join(env.gateway, 'installs', 'claude.token');
const receiptFile = (env: Env) => path.join(env.gateway, 'installs', 'claude.json');
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);

function at(value: unknown, ...keys: Array<string | number>): unknown {
  let current = value;
  for (const key of keys) {
    if (typeof key === 'number') current = Array.isArray(current) ? current[key] : undefined;
    else current = isRecord(current) ? current[key] : undefined;
  }
  return current;
}

const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error(`expected a string, got ${JSON.stringify(value)}`);
  return value;
};

async function runHook(env: Env, message: string) {
  const hooks: unknown = JSON.parse(await fs.readFile(path.join(pluginDir(env), 'hooks', 'hooks.json'), 'utf8'));
  const command = text(at(hooks, 'hooks', 'UserPromptSubmit', 0, 'hooks', 0, 'command'));
  const child = spawn('sh', ['-c', command], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir(env) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', (error) => { if (!('code' in error) || error.code !== 'EPIPE') throw error; });
  child.stdin.end(JSON.stringify({ prompt: message, session_id: 'claude-session-1', cwd: env.base, hook_event_name: 'UserPromptSubmit' }));
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  return { code, stdout, stderr };
}

function addedContext(stdout: string): string {
  const out: unknown = JSON.parse(stdout);
  assert.equal(at(out, 'hookSpecificOutput', 'hookEventName'), 'UserPromptSubmit');
  return text(at(out, 'hookSpecificOutput', 'additionalContext'));
}

async function installedToken(env: Env): Promise<string> {
  const config: unknown = JSON.parse(await fs.readFile(path.join(env.config, '.claude.json'), 'utf8'));
  const found = /Bearer ([0-9a-f]{64})/.exec(text(at(config, 'mcpServers', 'theangry-skills', 'headers', 'Authorization')));
  if (!found?.[1]) throw new Error('no token in the registration');
  return found[1];
}

async function decisionRows(gatewayDir: string, count: number) {
  const { DatabaseSync } = await import('node:sqlite');
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const db = new DatabaseSync(path.join(gatewayDir, 'usage.sqlite'), { readOnly: true });
      const rows = db.prepare('SELECT host, trigger, action, folder FROM hint_decision ORDER BY id').all();
      db.close();
      if (rows.length >= count) return rows;
    } catch (error) {
      if (!(error instanceof Error) || !/no such table|unable to open database/.test(error.message)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`fewer than ${count} rows reached the decision store`);
}

const files = async (dir: string): Promise<string[]> => (await Promise.all((await fs.readdir(dir, { withFileTypes: true })).map(async (entry) => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? files(full) : [full];
}))).flat();

test('the installed hook prints the hint the gateway gives for the prompt it was handed', async () => {
  await withEnv({ model: { pick: 'alpha-design' }, serve: true }, async (env) => {
    const ran = await runHook(env, prompt);
    assert.equal(ran.code, 0, ran.stderr);
    assert.match(addedContext(ran.stdout), /`alpha-design` looks made for this request/);
    assert.match(addedContext(ran.stdout), /mcp__theangry-skills__load \{"name": "alpha-design"\}/, 'the hint names the tool Claude Code has');
    assert.doesNotMatch(addedContext(ran.stdout), /vault_load|dispatch_action/, 'and none of OpenClaw\'s tools');
    assert.ok(env.model?.seen.every((request) => request.body.state.request === prompt), 'the decision model was asked about the user\'s prompt');
    assert.ok((env.model?.seen.length ?? 0) > 0);
  });
});

test('a prompt longer than 4,000 characters is cut before it leaves the machine', async () => {
  await withEnv({ model: { pick: 'alpha-design' }, serve: true }, async (env) => {
    const ran = await runHook(env, `${prompt} ${'x'.repeat(6_000)}`);
    assert.equal(ran.code, 0, ran.stderr);
    assert.match(addedContext(ran.stdout), /alpha-design/);
    const sent = env.model?.seen.map((request) => text(request.body.state.request).length) ?? [];
    assert.ok(sent.length > 0 && sent.every((length) => length <= 4_000), JSON.stringify(sent));
  });
});

test('when the gateway decides nothing fits the hook prints nothing at all', async () => {
  await withEnv({ model: { isTask: 0.05 }, serve: true }, async (env) => {
    const ran = await runHook(env, 'thanks!');
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(ran.stdout, '');
  });
});

test('with the gateway down the hook prints today\'s reminder and exits 0', async () => {
  await withEnv({ serve: false }, async (env) => {
    const ran = await runHook(env, prompt);
    assert.equal(ran.code, 0, ran.stderr);
    assert.match(addedContext(ran.stdout), reminder);
    assert.match(addedContext(ran.stdout), /ToolSearch/);
  });
});

test('once the node the hook was installed with is gone, as after a Homebrew upgrade, the hook still prints the reminder and exits 0', async () => {
  await withEnv({ serve: false }, async (env) => {
    const file = path.join(pluginDir(env), 'hooks', 'hooks.json');
    const installed = await fs.readFile(file, 'utf8');
    const node = realpathSync(process.execPath);
    assert.ok(installed.includes(JSON.stringify(node).slice(1, -1)), 'the hook names the node the installer ran on');
    await fs.writeFile(file, installed.replace(JSON.stringify(node).slice(1, -1), '/opt/homebrew/Cellar/node/0.0.0-gone/bin/node'));
    const ran = await runHook(env, prompt);
    assert.equal(ran.code, 0, ran.stderr);
    assert.match(addedContext(ran.stdout), reminder);
  });
});

test('with the gateway hint not configured the hook prints the reminder', async () => {
  await withEnv({ serve: true }, async (env) => {
    const ran = await runHook(env, prompt);
    assert.equal(ran.code, 0, ran.stderr);
    assert.match(addedContext(ran.stdout), reminder);
  });
});

test('a missing token file, an unreadable stdin or a refused token all fall back to the reminder', async () => {
  await withEnv({ model: { pick: 'alpha-design' }, serve: true }, async (env) => {
    await fs.writeFile(tokenFile(env), `${'0'.repeat(64)}\n`, { mode: 0o600 });
    assert.match(addedContext((await runHook(env, prompt)).stdout), reminder, 'a token the gateway does not know');
    await fs.rm(tokenFile(env));
    assert.match(addedContext((await runHook(env, prompt)).stdout), reminder, 'no token file');
    assert.match(addedContext((await runHook(env, '')).stdout), reminder, 'an empty prompt has nothing to ask about');
    assert.equal(env.model?.seen.length, 0, 'none of those reached the decision model');
  });
});

test('every hint the hook asks for lands in the decision store as a Claude turn a person started', async () => {
  await withEnv({ model: { pick: 'alpha-design' }, serve: true }, async (env) => {
    assert.equal((await runHook(env, prompt)).code, 0);
    const rows = await decisionRows(env.gateway, 1);
    assert.deepEqual(rows.map((row) => [row.host, row.trigger, row.action, row.folder]), [['claude', 'user', 'hint', 'alpha-design']]);
  });
});

test('the token lives in one private file the hook reads, and in no plugin file', async () => {
  await withEnv({ serve: false }, async (env) => {
    const token = await installedToken(env);
    assert.equal(await fs.readFile(tokenFile(env), 'utf8'), `${token}\n`);
    assert.equal(statSync(tokenFile(env)).mode & 0o777, 0o600);
    const plugin = await files(pluginDir(env));
    assert.ok(plugin.some((file) => file.endsWith('hint.mjs')), 'the hook script is part of the plugin');
    for (const file of plugin) assert.ok(!(await fs.readFile(file, 'utf8')).includes(token), `${path.relative(pluginDir(env), file)} holds the token`);
    const preview = cli(['install', '--target', 'claude', '--gateway-dir', path.join(env.base, 'another'), '--vault-root', env.vault,
      '--port', String(env.port), '--claude-config-dir', path.join(env.base, 'another config'), '--claude-bin', env.bin]);
    assert.doesNotMatch(JSON.stringify(preview.body), new RegExp(token));
  });
});

test('uninstall leaves no token file, and keeps one the operator has since replaced', async () => {
  await withEnv({ serve: false }, async (env) => {
    assert.equal(await exists(tokenFile(env)), true);
    const removed = uninstall(env);
    assert.equal(removed.exit, 0, JSON.stringify(removed.body));
    assert.ok(removed.body.removed.includes('token_file'), JSON.stringify(removed.body));
    assert.equal(await exists(tokenFile(env)), false);
    assert.equal(await exists(path.join(env.gateway, 'installs', 'claude.json')), false);
  });
  await withEnv({ serve: false }, async (env) => {
    await fs.writeFile(tokenFile(env), 'the operator put their own token here\n', { mode: 0o600 });
    const kept = uninstall(env);
    assert.ok(kept.body.kept.includes('token_file_changed_kept'), JSON.stringify(kept.body));
    assert.equal(await fs.readFile(tokenFile(env), 'utf8'), 'the operator put their own token here\n');
  });
});

test('an install that already has a token file there is refused, and one that fails later takes its token file back', async () => {
  await withEnv({ serve: false }, async (env) => {
    assert.equal(uninstall(env).exit, 0);
    await fs.writeFile(tokenFile(env), 'someone else\n', { mode: 0o600 });
    const refused = install(env);
    assert.equal(refused.body.reason, 'token_file_exists');
    assert.equal(await fs.readFile(tokenFile(env), 'utf8'), 'someone else\n');
    await fs.rm(tokenFile(env));
    const taken = spawnSync(env.bin, ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'theangry-skills', 'http://127.0.0.1:1/mcp'], { env: { ...process.env, CLAUDE_CONFIG_DIR: env.config } });
    assert.equal(taken.status, 0);
    const failed = install(env);
    assert.equal(failed.body.reason, 'install_rolled_back', JSON.stringify(failed.body));
    assert.equal(await exists(tokenFile(env)), false, 'the token file is gone again');
    assert.equal(await exists(pluginDir(env)), false);
  });
});

test('a receipt from before the hint hook, which lists hooks/remind.sh, still uninstalls', async () => {
  await withEnv({ serve: false }, async (env) => {
    const remind = '#!/bin/sh\necho old reminder\n';
    await fs.rm(path.join(pluginDir(env), 'hooks', 'hint.mjs'), { force: true });
    await fs.writeFile(path.join(pluginDir(env), 'hooks', 'remind.sh'), remind, { mode: 0o755 });
    await fs.rm(tokenFile(env), { force: true });
    const row: unknown = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    if (!isRecord(row) || !Array.isArray(row.files)) throw new Error('unexpected receipt');
    delete row.token_file;
    const old = row.files.filter((file) => at(file, 'path') !== 'hooks/hint.mjs');
    old.push({ path: 'hooks/remind.sh', sha256: createHash('sha256').update(remind).digest('hex') });
    row.files = old;
    await fs.writeFile(receiptFile(env), `${JSON.stringify(row)}\n`, { mode: 0o600 });
    const removed = uninstall(env);
    assert.equal(removed.exit, 0, JSON.stringify(removed.body));
    assert.deepEqual(removed.body.kept, []);
    assert.equal(await exists(pluginDir(env)), false, 'the whole old plugin is gone, remind.sh included');
  });
});

test('a receipt cannot point the token file anywhere but where this gateway keeps it', async () => {
  await withEnv({ serve: false }, async (env) => {
    const original = await fs.readFile(receiptFile(env), 'utf8');
    const victim = path.join(env.base, 'victim.txt');
    await fs.writeFile(victim, 'keep me');
    for (const aim of [victim, 'claude.token', path.join(env.base, 'claude.token')]) {
      const row: unknown = JSON.parse(original);
      if (!isRecord(row)) throw new Error('unexpected receipt');
      row.token_file = aim;
      await fs.writeFile(receiptFile(env), `${JSON.stringify(row)}\n`, { mode: 0o600 });
      assert.equal(uninstall(env).body.reason, 'receipt_invalid', aim);
      assert.equal(await fs.readFile(victim, 'utf8'), 'keep me');
    }
    await fs.writeFile(receiptFile(env), original, { mode: 0o600 });
    assert.equal(uninstall(env).exit, 0);
  });
});
