import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startGateway } from '../src/gateway/server.js';
import { fakeCodexSource } from './fixtures/fake-codex.js';
import { cli } from './fixtures/gateway.js';
import { isRecord } from './fixtures/is-record.js';
import { fakeSystemOne, type Answering } from './fixtures/system-one.js';

const prompt = 'make the landing page fonts nicer';
const reminder = /Skill vault: before deciding no skill applies/;
const codexOnly = /ToolSearch|vault_load|dispatch_action/;
const otherA = { matcher: 'first', hooks: [{ type: 'command', command: 'printf first' }] };
const otherB = { hooks: [{ type: 'command', command: 'printf second' }] };
const original = { description: 'fixture hooks', hooks: { UserPromptSubmit: [otherA, otherB], Stop: [otherB] } };
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
const parse = (data: string): unknown => JSON.parse(data);

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('expected a JSON object');
  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected a JSON array');
  return value;
}

function commandOf(group: unknown): string {
  const handlers = array(record(group).hooks);
  assert.equal(handlers.length, 1);
  const handler = record(handlers[0]);
  assert.equal(handler.type, 'command');
  assert.ok(handler.async === undefined || handler.async === false);
  if (typeof handler.command !== 'string') throw new Error('missing hook command');
  return handler.command;
}

const groupsOf = (doc: unknown) => array(record(record(doc).hooks).UserPromptSubmit);
const readDoc = async (file: string) => parse(await fs.readFile(file, 'utf8'));
const save = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value) + '\n');

async function listen(callback: http.RequestListener) {
  const server = http.createServer(callback);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no loopback port');
  return { port: address.port, close: () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }) };
}

type Env = {
  base: string; gateway: string; home: string; hooks: string; token: string; receipt: string; config: string;
  install: (apply?: boolean) => ReturnType<typeof cli>; uninstall: () => ReturnType<typeof cli>;
  model: Awaited<ReturnType<typeof fakeSystemOne>> | undefined; closeGateway: () => Promise<void>;
};

async function withEnv(opts: { model?: Answering; preexisting?: boolean; port?: number; skipInstall?: boolean }, run: (env: Env) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hint-')));
  const gateway = path.join(base, 'gate way');
  const home = path.join(base, "codex's home");
  const vault = path.join(base, 'vault');
  const bin = path.join(base, 'fake-codex');
  const hooks = path.join(home, 'hooks.json');
  let serving: Awaited<ReturnType<typeof startGateway>> | undefined;
  let model: Env['model'];
  const closeGateway = async () => {
    await serving?.close();
    serving = undefined;
  };
  try {
    await fs.mkdir(home, { mode: 0o700 });
    await fs.mkdir(gateway, { mode: 0o700 });
    for (const [name, description] of [['alpha-design', 'Polish landing page typography and layout'], ['beta-audit', 'Audit authentication flows']]) {
      await fs.mkdir(path.join(vault, name!), { recursive: true });
      await fs.writeFile(path.join(vault, name!, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
    }
    await fs.writeFile(bin, fakeCodexSource(process.execPath), { mode: 0o700 });
    if (opts.preexisting) await save(hooks, original);
    if (opts.model) {
      model = await fakeSystemOne(opts.model);
      const key = path.join(base, 'fixture-model.key');
      await fs.writeFile(key, 'fixture-key\n', { mode: 0o600 });
      const set = cli(['hint', '--gateway-dir', gateway, '--action', 'set', '--key-file', key, '--base-url', model.url]);
      assert.equal(set.exit, 0, 'fixture model configuration');
    }
    if (opts.port === undefined) serving = await startGateway({ gatewayDir: gateway, port: 0 });
    const port = opts.port ?? serving?.port;
    assert.ok(port);
    const args = ['--target', 'codex', '--gateway-dir', gateway, '--codex-home', home, '--codex-bin', bin];
    const install = (apply = true) => cli(['install', ...args, '--vault-root', vault, '--port', String(port), ...(apply ? ['--apply'] : [])]);
    const uninstall = () => cli(['uninstall', ...args]);
    if (!opts.skipInstall) assert.equal(install().body.reason, 'installed');
    await run({ base, gateway, home, hooks, token: path.join(gateway, 'installs', 'codex.token'), receipt: path.join(gateway, 'installs', 'codex.json'), config: path.join(home, 'config.toml'), install, uninstall, model, closeGateway });
  } finally {
    await closeGateway();
    await model?.close();
    await fs.rm(base, { recursive: true, force: true });
  }
}

async function runHook(env: Env, message: string, change: (command: string) => string = (command) => command) {
  const command = commandOf(groupsOf(await readDoc(env.hooks)).at(-1));
  const child = spawn('/bin/sh', ['-c', change(command)], {
    env: { PATH: '/usr/bin:/bin', HOME: env.base, CODEX_HOME: env.home, TMPDIR: env.base, TMP: env.base, TEMP: env.base },
    cwd: env.base, stdio: ['pipe', 'pipe', 'pipe'], timeout: 12_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  child.stdin.on('error', (error) => { if (!('code' in error) || error.code !== 'EPIPE') child.kill(); });
  child.stdin.end(JSON.stringify({ prompt: message, session_id: 'fixture-must-not-leave', cwd: env.base, hook_event_name: 'UserPromptSubmit', trigger: 'agent' }));
  assert.equal(await exited, 0);
  assert.equal(stderr.length, 0, 'hook diagnostics are silent');
  return stdout;
}

function context(stdout: string): string {
  const root = record(parse(stdout));
  assert.deepEqual(Object.keys(root), ['hookSpecificOutput']);
  const output = record(root.hookSpecificOutput);
  assert.deepEqual(Object.keys(output).sort(), ['additionalContext', 'hookEventName']);
  assert.equal(output.hookEventName, 'UserPromptSubmit');
  if (typeof output.additionalContext !== 'string') throw new Error('missing additionalContext');
  return output.additionalContext;
}

function checkReminder(stdout: string) {
  const text = context(stdout);
  assert.match(text, reminder);
  assert.match(text, /mcp__theangry_skills.*search/);
  assert.match(text, /load/);
  assert.doesNotMatch(text, codexOnly);
}

test('Codex hook: the installed command renders the real gateway hint with Codex tools', async () => {
  await withEnv({ model: { pick: 'alpha-design' } }, async (env) => {
    const text = context(await runHook(env, prompt));
    assert.match(text, /`alpha-design` looks made for this request/);
    assert.match(text, /mcp__theangry_skills.*load.*alpha-design/);
    assert.doesNotMatch(text, codexOnly);
    assert.ok(env.model?.seen.length);
    assert.ok(env.model.seen.every(({ body }) => body.state.request === prompt));
  });
});

test('Codex hook: an explicit quiet decision exits 0 without output', async () => {
  await withEnv({ model: { isTask: 0.05 } }, async (env) => {
    assert.equal(await runHook(env, 'thanks!'), '');
    assert.ok(env.model?.seen.length);
  });
});

test('Codex hook: gateway down exits 0 with the fixed reminder', async () => {
  await withEnv({}, async (env) => {
    await env.closeGateway();
    checkReminder(await runHook(env, prompt));
  });
});

test('Codex hook: missing token file exits 0 with the fixed reminder', async () => {
  await withEnv({ model: { pick: 'alpha-design' } }, async (env) => {
    await fs.unlink(env.token);
    checkReminder(await runHook(env, prompt));
    assert.equal(env.model?.seen.length, 0);
  });
});

test('Codex hook: refused token exits 0 with the fixed reminder', async () => {
  await withEnv({ model: { pick: 'alpha-design' } }, async (env) => {
    assert.equal((await fs.stat(env.token)).mode & 0o777, 0o600);
    await fs.writeFile(env.token, '0'.repeat(64) + '\n');
    checkReminder(await runHook(env, prompt));
    assert.equal(env.model?.seen.length, 0);
  });
});

test('Codex hook: missing Node uses the POSIX fallback and exits 0', async () => {
  await withEnv({ model: { pick: 'alpha-design' } }, async (env) => {
    const missing = path.join(env.base, 'missing node');
    assert.equal(await exists(missing), false);
    checkReminder(await runHook(env, prompt, (command) => {
      assert.ok(command.includes(process.execPath), 'the installed command pins Node');
      return command.replace(process.execPath, missing.replace(/ /g, '\\ '));
    }));
    assert.equal(env.model?.seen.length, 0);
  });
});

test('Codex hook: private token file is the only hook credential source', async () => {
  await withEnv({ skipInstall: true }, async (env) => {
    const preview = env.install(false);
    assert.equal(preview.body.status, 'preview');
    assert.equal(await exists(env.hooks), false);
    assert.equal(await exists(env.token), false);
    const installed = env.install();
    assert.equal(installed.body.reason, 'installed');
    const mcpToken = /Bearer ([0-9a-f]{64})/.exec(await fs.readFile(env.config, 'utf8'))?.[1];
    if (!mcpToken) throw new Error('the MCP bearer is missing');
    assert.equal((await fs.stat(env.token)).mode & 0o777, 0o600);
    assert.ok((await fs.readFile(env.token, 'utf8')).trim() === mcpToken, 'the hook reuses the enrolled identity');
    for (const metadata of [await fs.readFile(env.hooks, 'utf8'), await fs.readFile(env.receipt, 'utf8'), JSON.stringify(preview.body), JSON.stringify(installed.body)]) {
      assert.ok(!metadata.includes(mcpToken), 'bearer absent from hook registration, journal, and CLI output');
    }
    const removed = env.uninstall();
    assert.equal(removed.body.reason, 'uninstalled');
    assert.equal(await exists(env.token), false);
    assert.equal(await exists(env.hooks), false);
    assert.equal(await exists(env.receipt), false);
  });
});

test('Codex hook: only the appended group is removed; other groups keep their order', async () => {
  await withEnv({ preexisting: true }, async (env) => {
    const doc = record(await readDoc(env.hooks));
    const groups = groupsOf(doc);
    assert.equal(groups.length, 3);
    assert.deepEqual(groups.slice(0, 2), [otherA, otherB]);
    assert.equal(record(groups[2]).matcher, undefined);
    commandOf(groups[2]);
    assert.deepEqual(record(doc.hooks).Stop, [otherB]);
    const later = { hooks: [{ type: 'command', command: 'printf later' }] };
    groups.splice(1, 0, later);
    await save(env.hooks, doc);
    assert.equal(env.uninstall().body.reason, 'uninstalled');
    assert.deepEqual(await readDoc(env.hooks), { ...original, hooks: { UserPromptSubmit: [otherA, later, otherB], Stop: [otherB] } });
  });
});

test('Codex hook: an edited or duplicated owned group is kept, reported, and retryable', async () => {
  for (const duplicate of [false, true]) {
    await withEnv({ preexisting: true }, async (env) => {
      const doc = record(await readDoc(env.hooks));
      const groups = groupsOf(doc);
      assert.equal(groups.length, 3);
      const own = record(groups[2]);
      if (duplicate) groups.push(own);
      else record(array(own.hooks)[0]).command = 'printf replaced';
      await save(env.hooks, doc);
      const before = await fs.readFile(env.hooks, 'utf8');
      const done = env.uninstall();
      assert.equal(done.body.reason, 'uninstalled_with_leftovers');
      assert.ok(array(done.body.kept).some((item) => typeof item === 'string' && item.includes('hook')));
      assert.equal(await fs.readFile(env.hooks, 'utf8'), before);
      assert.equal(await exists(env.receipt), true);
      assert.equal(await exists(env.token), false);
      await save(env.hooks, original);
      assert.equal(env.uninstall().body.reason, 'uninstalled');
      assert.equal(await exists(env.receipt), false);
    });
  }
});

test('Codex hook: a receipt targeting outside the prepared gateway is refused before mutation', async () => {
  await withEnv({}, async (env) => {
    const receipt = record(await readDoc(env.receipt));
    const hook = record(receipt.hook ?? {});
    const outside = path.join(env.base, 'codex.token');
    await fs.writeFile(outside, 'leave me alone', { mode: 0o600 });
    hook.token_file = outside;
    receipt.hook = hook;
    await save(env.receipt, receipt);
    const config = await fs.readFile(env.config, 'utf8');
    const response = env.uninstall();
    assert.equal(response.body.reason, 'receipt_invalid');
    assert.equal(await fs.readFile(outside, 'utf8'), 'leave me alone');
    assert.ok((await fs.readFile(env.config, 'utf8')) === config, 'MCP config unchanged');
    assert.equal(await exists(env.receipt), true);
  });
});

test('Codex hook: a legacy receipt without hook metadata still uninstalls', async () => {
  await withEnv({ preexisting: true }, async (env) => {
    const receipt = record(await readDoc(env.receipt));
    delete receipt.hook;
    await save(env.receipt, receipt);
    await save(env.hooks, original);
    await fs.rm(env.token, { force: true });
    assert.equal(env.uninstall().body.reason, 'uninstalled');
    assert.equal(await exists(env.config), false);
    assert.equal(await exists(env.receipt), false);
    assert.deepEqual(await readDoc(env.hooks), original);
  });
});

test('Codex hook: only a bounded prompt and fixed trigger leave the hook; malformed replies fall back', async () => {
  let received: unknown;
  const listener = await listen((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      received = parse(body);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'ok', action: 'hint', text: null } }));
    });
  });
  try {
    await withEnv({ port: listener.port }, async (env) => {
      const input = prompt + 'x'.repeat(6_000);
      checkReminder(await runHook(env, input));
      assert.deepEqual(received, { jsonrpc: '2.0', id: 1, method: 'theangryskills/hint', params: { message: input.slice(0, 4_000), trigger: 'user' } });
    });
  } finally {
    await listener.close();
  }
});
