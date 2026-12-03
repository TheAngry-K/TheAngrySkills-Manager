import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildFleet } from '../src/fleet/projection.js';
import { fakeClaudeSource } from './fixtures/fake-claude.js';
import { isRecord } from './fixtures/is-record.js';
import { callTool, cli, post, rpc, startDaemon, type Reply } from './fixtures/gateway.js';

const enrollArgs = (gatewayDir: string, root: string, host: string) =>
  ['enroll', '--gateway-dir', gatewayDir, '--mode', 'owner-vault', '--host', host, '--vault-root', root];
const enroll = (gatewayDir: string, root: string, host: string) => cli(enrollArgs(gatewayDir, root, host));

function identity(reply: ReturnType<typeof cli>) {
  const body: unknown = reply.body;
  assert.equal(reply.exit, 0);
  assert.ok(isRecord(body) && body.reason === 'harness_enrolled' && body.mode === 'owner_vault');
  const { token, harness_id: id } = body;
  assert.ok(typeof token === 'string' && /^[0-9a-f]{64}$/.test(token));
  assert.ok(typeof id === 'string');
  return { token, id };
}

function contents(reply: Reply) {
  assert.equal(reply.status, 200);
  const body: unknown = reply.json;
  assert.ok(isRecord(body) && isRecord(body.result) && isRecord(body.result.structuredContent));
  const content = body.result.structuredContent;
  assert.equal(content.schema_version, 'theangryskills.owner-vault.v1');
  return content;
}

async function handleOf(port: number, token: string) {
  const result = contents(await callTool(port, token, 'search', { query: 'visible', limit: 5 }));
  assert.equal(result.status, 'ok');
  const first: unknown = Array.isArray(result.candidates) ? result.candidates[0] : null;
  assert.ok(isRecord(first) && typeof first.handle === 'string');
  return first.handle;
}

async function withGateway(run: (ctx: { dir: string; port: number; a: { base: string; root: string }; tokenA: string; tokenB: string; idA: string; stop: () => Promise<void> }) => Promise<void>) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-test-'));
  try {
    const [root, rootB] = ['a', 'b'].map((name) => path.join(base, name));
    for (const [vault, skill, body] of [[root, 'first-skill', 'firstharnesscanary'], [rootB, 'second-skill', 'secondharnesscanary'], [root, 'other-skill', 'in the same vault']]) {
      const folder = path.join(vault, skill);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, 'SKILL.md'), `---\nname: ${skill}\ndescription: ${skill === 'other-skill' ? 'Other task' : 'Visible skill'}\n---\n${body}\n`);
    }
    const dir = path.join(base, 'gateway');
    const first = identity(enroll(dir, root, 'claude'));
    const second = identity(enroll(dir, rootB, 'codex'));
    const daemon = await startDaemon(dir);
    const exited = once(daemon.child, 'exit');
    const stop = async () => { daemon.child.kill('SIGTERM'); await exited; };
    try {
      await run({ dir, port: daemon.port, a: { base, root }, tokenA: first.token, tokenB: second.token, idA: first.id, stop });
    } finally { await stop(); }
  } finally { await fs.rm(base, { recursive: true, force: true }); }
}

test('one daemon serves the five owner-vault tools over HTTP MCP to an enrolled harness', async () => {
  await withGateway(async ({ port, tokenA }) => {
    const init = await post(port, rpc('initialize', { protocolVersion: '2025-06-18' }), { token: tokenA });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.protocolVersion, '2025-06-18');
    assert.equal(init.json.result.serverInfo.name, 'theangry-skills-gateway');
    const old = await post(port, rpc('initialize', { protocolVersion: '1999-01-01' }), { token: tokenA });
    assert.equal(old.json.result.protocolVersion, '2024-11-05');
    assert.equal((await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, { token: tokenA })).status, 202);
    const tools = await post(port, rpc('tools/list'), { token: tokenA });
    assert.deepEqual(tools.json.result.tools.map((t: { name: string }) => t.name), ['search', 'describe', 'load', 'read_resource', 'catalog']);
    const load = contents(await callTool(port, tokenA, 'load', { handle: await handleOf(port, tokenA) }));
    assert.equal(load.status, 'ok');
    assert.ok(typeof load.body === 'string' && load.body.includes('firstharnesscanary'));
  });
});

test('owner vault handles are isolated and a caller view cannot widen its harness scope', async () => {
  await withGateway(async ({ dir, port, idA, tokenA, tokenB }) => {
    const handleA = await handleOf(port, tokenA);
    const handleB = await handleOf(port, tokenB);
    assert.notEqual(handleA, handleB);
    for (const [token, handle, own, other] of [[tokenA, handleA, 'firstharnesscanary', 'secondharnesscanary'], [tokenB, handleB, 'secondharnesscanary', 'firstharnesscanary']]) {
      const loaded = contents(await callTool(port, token, 'load', { handle }));
      assert.ok(typeof loaded.body === 'string' && loaded.body.includes(own) && !loaded.body.includes(other));
    }
    for (const [token, handle] of [[tokenA, handleB], [tokenB, handleA]]) {
      assert.equal(contents(await callTool(port, token, 'load', { handle })).reason, 'unknown_handle');
    }
    assert.equal(cli(['scope', '--gateway-dir', dir, '--harness-id', idA, '--action', 'set', '--skill', 'other-skill', '--apply']).exit, 0);
    const scoped = contents(await callTool(port, tokenA, 'load', { name: 'other-skill' }));
    assert.equal(scoped.status, 'ok');
    for (const args of [{ handle: handleA }, { name: 'other-skill' }]) {
      const reply = await post(port, rpc('tools/call', { name: 'load', arguments: args, _meta: { 'theangryskills/view': { only: ['first-skill'] } } }), { token: tokenA });
      assert.equal(contents(reply).status, 'not_found');
    }
  });
});

test('missing, wrong, malformed and revoked tokens are all the same 401', async () => {
  await withGateway(async ({ dir, port, idA, tokenA }) => {
    const message = rpc('tools/list');
    const wrong = '0'.repeat(64);
    const replies = await Promise.all([
      post(port, message),
      post(port, message, { token: wrong }),
      post(port, message, { headers: { Authorization: 'Bearer nothex' } }),
      post(port, message, { headers: { Authorization: `Basic ${tokenA}` } }),
    ]);
    for (const reply of replies) { assert.equal(reply.status, 401); assert.deepEqual(reply.json, replies[0].json); }
    assert.equal(replies[0].json.reason, 'token_required');
    assert.equal((await post(port, message, { token: tokenA })).status, 200);
    assert.equal(cli(['revoke', '--gateway-dir', dir, '--harness-id', idA]).exit, 0);
    const revoked = await post(port, message, { token: tokenA });
    assert.equal(revoked.status, 401);
    assert.deepEqual(revoked.json, replies[0].json);
    assert.equal(cli(['revoke', '--gateway-dir', dir, '--harness-id', idA]).body.reason, 'unknown_harness');
  });
});

test('the transport refuses foreign hosts and origins, other methods, other types, batches and oversize bodies', async () => {
  await withGateway(async ({ port, tokenA }) => {
    const message = rpc('tools/list');
    assert.equal((await post(port, message, { token: tokenA, headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await post(port, message, { token: tokenA, headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await post(port, message, { token: tokenA, headers: { Origin: 'http://localhost:3000' } })).status, 200);
    const get = await post(port, null, { token: tokenA, method: 'GET' });
    assert.equal(get.status, 405);
    assert.equal(get.headers.allow, 'POST');
    assert.equal((await post(port, message, { token: tokenA, headers: { 'Content-Type': 'text/plain' } })).status, 415);
    assert.equal((await post(port, [message], { token: tokenA })).json.reason, 'batch_unsupported');
    assert.equal((await post(port, null, { token: tokenA, raw: '{not json' })).json.reason, 'invalid_request');
    const big = 'x'.repeat(1024 * 1024 + 1);
    const declared = await post(port, null, { token: tokenA, raw: JSON.stringify({ pad: big }) });
    assert.equal(declared.status, 413);
    assert.equal(declared.json.reason, 'body_too_large');
    const chunked = await post(port, null, { token: tokenA, chunks: ['{"pad":"', big.slice(0, 600 * 1024), big.slice(600 * 1024), '"}'] });
    assert.equal(chunked.status, 413);
    assert.equal(chunked.json.reason, 'body_too_large');
    assert.equal((await post(port, message, { token: tokenA })).status, 200, 'the daemon still serves after refusing oversize bodies');
    assert.equal((await post(port, rpc('tools/call', { name: 'rm', arguments: {} }), { token: tokenA })).json.error.message, 'invalid_request');
  });
});

test('the registry is one private file per harness holding the token hash only', async () => {
  await withGateway(async ({ dir, tokenA, tokenB }) => {
    const entries = path.join(dir, 'harnesses');
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(entries).mode & 0o777, 0o700);
    const names = (await fs.readdir(entries)).sort();
    assert.equal(names.length, 2);
    for (const name of names) {
      assert.match(name, /^[0-9a-f]{64}\.json$/);
      assert.equal(statSync(path.join(entries, name)).mode & 0o777, 0o600);
      const text = await fs.readFile(path.join(entries, name), 'utf8');
      assert.equal(text.includes(tokenA) || text.includes(tokenB), false);
    }
    const listed = cli(['list', '--gateway-dir', dir]);
    assert.deepEqual(listed.body.harnesses.map((h: { host: string }) => h.host).sort(), ['claude', 'codex']);
    assert.equal(JSON.stringify(listed.body).includes(tokenA), false);
  });
});

test('gateway commands reject malformed arguments and enrolment needs a real directory', async () => {
  await withGateway(async ({ dir, a }) => {
    assert.equal(cli(['enroll', '--gateway-dir', dir, '--host', 'claude']).body.reason, 'invalid_arguments');
    assert.equal(cli(['list', '--gateway-dir', dir, '--port', '1']).body.reason, 'invalid_arguments');
    assert.equal(cli(['bogus', '--gateway-dir', dir]).body.reason, 'unknown_operation');
    assert.equal(enroll(dir, a.root, 'Bad Host').exit, 1);
    assert.equal(enroll(dir, path.join(dir, 'missing'), 'claude').exit, 1);
    const file = path.join(a.root, 'first-skill', 'SKILL.md');
    assert.equal(enroll(dir, file, 'claude').body.reason, 'vault_root_not_a_directory');
  });
});

test('a token revoked while its request is still uploading does not record a load', async () => {
  await withGateway(async ({ dir, port, idA, tokenA, tokenB, stop }) => {
    const handle = await handleOf(port, tokenA);
    const text = JSON.stringify(rpc('tools/call', { name: 'load', arguments: { handle } }));
    const request = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}`, 'Content-Length': String(text.length) } });
    const answer = new Promise<Reply>((resolve, reject) => {
      request.once('response', (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, json: JSON.parse(body) }));
        response.on('error', reject);
      });
      request.once('error', reject);
    });
    request.write(text.slice(0, 10));
    const [, reply] = await Promise.all([
      new Promise<void>((resolve) => setTimeout(resolve, 400)).then(() => {
        const revoked = cli(['revoke', '--gateway-dir', dir, '--harness-id', idA]);
        request.end(text.slice(10));
        assert.equal(revoked.exit, 0);
      }),
      answer,
    ]);
    assert.equal(reply.status, 401);
    assert.equal(reply.json.reason, 'token_required');
    assert.equal(contents(await callTool(port, tokenB, 'load', { handle: await handleOf(port, tokenB) })).status, 'ok');
    await stop();
    const { exit, body } = cli(['usage', '--gateway-dir', dir, '--action', 'summary']);
    assert.equal(exit, 0);
    assert.equal(body.reason, 'usage_summarized');
    assert.deepEqual(body.rows.map(({ folder, loads }: { folder: string; loads: number }) => ({ folder, loads })), [{ folder: 'second-skill', loads: 1 }]);
  });
});

test('parallel enrolments all survive: no shared file is rewritten', async () => {
  await withGateway(async ({ dir, a }) => {
    const before = cli(['list', '--gateway-dir', dir]).body.harnesses.length;
    const runs = await Promise.all(Array.from({ length: 10 }, (_, i) => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', ...enrollArgs(dir, a.root, `h${i}`), '--json'], { stdio: 'ignore' });
      child.once('exit', resolve);
    })));
    assert.deepEqual(runs, Array(10).fill(0));
    assert.equal(cli(['list', '--gateway-dir', dir]).body.harnesses.length, before + 10);
  });
});

test('a revoke that races parallel enrolments stays revoked and loses no enrolment', async () => {
  await withGateway(async ({ dir, a, idA }) => {
    const exits = await Promise.all([
      new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', 'revoke', '--gateway-dir', dir, '--harness-id', idA, '--json'], { stdio: 'ignore' });
        child.once('exit', resolve);
      }),
      ...Array.from({ length: 12 }, (_, i) => new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', ...enrollArgs(dir, a.root, `r${i}`), '--json'], { stdio: 'ignore' });
        child.once('exit', resolve);
      })),
    ]);
    assert.deepEqual(exits, Array(13).fill(0));
    const ids = cli(['list', '--gateway-dir', dir]).body.harnesses.map((h: { id: string }) => h.id);
    assert.equal(ids.includes(idA), false, 'the revoked harness must not come back');
    assert.equal(ids.length, 1 + 12, 'the other harness plus every new enrolment');
  });
});

test('a gateway directory is refused when the path to it goes through any symlink that is not root\'s', async () => {
  await withGateway(async ({ dir, a }) => {
    // The target is perfectly safe; the hop is the problem, because whoever owns the link can repoint it.
    const hop = path.join(a.base, 'hop');
    await fs.symlink(a.base, hop);
    assert.equal(cli(['list', '--gateway-dir', path.join(hop, 'gateway')]).exit, 1);

    // A chain of two hops, the second through a world-writable directory the final path never touches.
    const writable = path.join(a.base, 'writable');
    await fs.mkdir(writable);
    await fs.chmod(writable, 0o777);
    await fs.symlink(a.base, path.join(writable, 'bridge'));
    await fs.symlink(path.join(writable, 'bridge'), path.join(a.base, 'jump'));
    assert.equal(cli(['list', '--gateway-dir', path.join(a.base, 'jump', 'gateway')]).exit, 1);

    // The gateway directory itself as a symlink.
    const link = path.join(a.base, 'gateway-link');
    await fs.symlink(dir, link);
    assert.equal(cli(['list', '--gateway-dir', link]).exit, 1);

    // Root's own symlinks (macOS /var -> private/var) are fine: the real directory works through them.
    assert.equal(cli(['list', '--gateway-dir', dir]).exit, 0);
  });
});

test('a gateway directory under a world-writable parent is refused, a missing one is empty, and a bad entry is not "empty"', async () => {
  await withGateway(async ({ dir, port, a, tokenA }) => {
    const open = path.join(a.base, 'open');
    await fs.mkdir(open, { mode: 0o777 });
    await fs.chmod(open, 0o777);
    await fs.mkdir(path.join(open, 'gw'), { mode: 0o700 });
    assert.equal(cli(['list', '--gateway-dir', path.join(open, 'gw')]).exit, 1);

    const missing = cli(['list', '--gateway-dir', path.join(a.base, 'never-created')]);
    assert.equal(missing.exit, 0);
    assert.deepEqual(missing.body.harnesses, []);

    // A malformed entry makes listing fail loudly, but it does not take other harnesses' tokens down with it.
    const entries = path.join(dir, 'harnesses');
    const junk = path.join(entries, `${'f'.repeat(64)}.json`);
    await fs.writeFile(junk, '{not json', { mode: 0o600 });
    assert.equal(cli(['list', '--gateway-dir', dir]).exit, 1);
    assert.equal((await post(port, rpc('tools/list'), { token: tokenA })).status, 200, 'one harness\'s bad neighbour does not deny it');
    await fs.rm(junk);

    // An entry whose content does not match its own file name is rejected.
    const [existing] = await fs.readdir(entries);
    await fs.copyFile(path.join(entries, existing!), junk);
    await fs.chmod(junk, 0o600);
    assert.equal(cli(['list', '--gateway-dir', dir]).exit, 1);
    await fs.rm(junk);
    assert.equal(cli(['list', '--gateway-dir', dir]).exit, 0);

    // The entries directory must stay private too.
    await fs.chmod(entries, 0o755);
    assert.equal(cli(['list', '--gateway-dir', dir]).exit, 1);
    const loose = await post(port, rpc('tools/list'), { token: tokenA });
    assert.equal(loose.status, 500, 'a running daemon refuses to serve from a loosened entries directory');
    assert.equal(loose.json.status, 'unavailable');
    assert.equal(JSON.stringify(loose.json).includes(dir), false, 'and does not leak the path');
    assert.equal(enroll(dir, a.root, 'claude').exit, 1, 'enrolling into a loosened entries directory is refused too');
    await fs.chmod(entries, 0o700);
  });
});

test('enrolment stops at the harness cap and leaves the registry alone', async () => {
  await withGateway(async ({ dir, a }) => {
    const entries = path.join(dir, 'harnesses');
    const [template] = await fs.readdir(entries);
    const base = JSON.parse(await fs.readFile(path.join(entries, template!), 'utf8'));
    const have = (await fs.readdir(entries)).length;
    for (let i = 0; i < 256 - have; i++) {
      const hash = (i + 1).toString(16).padStart(64, '0');
      await fs.writeFile(path.join(entries, `${hash}.json`), JSON.stringify({ ...base, id: `filler-${i}`, token_sha256: hash }) + '\n', { mode: 0o600 });
    }
    assert.equal((await fs.readdir(entries)).length, 256);
    assert.equal(enroll(dir, a.root, 'claude').exit, 1);
    assert.equal((await fs.readdir(entries)).length, 256, 'no entry and no leftover temporary file');
  });
});

test('concurrent enrolments near the cap never leave the registry over it', async () => {
  await withGateway(async ({ dir, a }) => {
    const entries = path.join(dir, 'harnesses');
    const [template] = await fs.readdir(entries);
    const base = JSON.parse(await fs.readFile(path.join(entries, template!), 'utf8'));
    const have = (await fs.readdir(entries)).length;
    for (let i = 0; i < 255 - have; i++) {
      const hash = (i + 1).toString(16).padStart(64, '0');
      await fs.writeFile(path.join(entries, `${hash}.json`), JSON.stringify({ ...base, id: `filler-${i}`, token_sha256: hash }) + '\n', { mode: 0o600 });
    }
    const exits = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', ...enrollArgs(dir, a.root, `cap${i}`), '--json'], { stdio: 'ignore' });
      child.once('exit', resolve);
    })));
    const files = (await fs.readdir(entries)).filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
    assert.ok(files.length <= 256, `registry holds ${files.length}`);
    assert.ok(exits.filter((code) => code === 0).length <= 1, 'at most one enrolment fits');
    assert.equal(files.length, 255 + exits.filter((code) => code === 0).length, 'refused enrolments leave nothing behind');
    assert.deepEqual((await fs.readdir(entries)).filter((name) => name.startsWith('.tmp-')), []);
  });
});

test('revoking and listing while others revoke succeeds for every process', async () => {
  await withGateway(async ({ dir, a }) => {
    const ids = await Promise.all(Array.from({ length: 16 }, async (_, i) => identity(enroll(dir, a.root, `n${i}`)).id));
    const spawnCli = (args: string[]) => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', ...args, '--gateway-dir', dir, '--json'], { stdio: 'ignore' });
      child.once('exit', resolve);
    });
    const results = await Promise.all([
      ...ids.map((id) => spawnCli(['revoke', '--harness-id', id])),
      ...Array.from({ length: 8 }, () => spawnCli(['list'])),
    ]);
    assert.deepEqual(results, Array(24).fill(0), 'no revoke or listing fails because a neighbour disappeared mid-scan (the narrow window is raced, not forced)');
    const left = cli(['list', '--gateway-dir', dir]).body.harnesses.map((h: { id: string }) => h.id);
    assert.equal(left.some((id: string) => ids.includes(id)), false);
  });
});

test('authenticated JSON null uses the vault invalid request envelope', async () => {
  await withGateway(async ({ port, tokenA }) => {
    const reply = await post(port, null, { token: tokenA, raw: 'null' });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.json, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid_request' } });
  });
});

test('default enrollment canonicalizes the vault and rejects governed input before mutation', async () => {
  await withGateway(async ({ a }) => {
    const dir = path.join(a.base, 'other-gateway');
    const link = path.join(a.base, 'vault-link');
    await fs.symlink(a.root, link);
    const args = ['enroll', '--gateway-dir', dir, '--host', 'openclaw', '--vault-root', link];
    for (const retired of [['--mode', 'governed'], ['--fixture-mode'], ['--config', link], ['--state-dir', a.base], ['--session-id', 'obsolete']]) {
      assert.equal(cli([...args, ...retired]).exit, 1);
      await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
    }
    const { token, id } = identity(cli(args));
    const hash = createHash('sha256').update(token).digest('hex');
    const row: unknown = JSON.parse(await fs.readFile(path.join(dir, 'harnesses', `${hash}.json`), 'utf8'));
    assert.ok(isRecord(row) && row.id === id && row.token_sha256 === hash);
    assert.equal(row.vault_root, await fs.realpath(a.root));
  });
});

test('retired v2 commands reject cleanly', () => {
  for (const command of ['disclosure', 'catalog', 'flow', 'map', 'operations', 'router', 'adapter', 'inventory']) {
    const reply = spawnSync(process.execPath, ['dist/src/cli.js', 'v2', command, '--json'], { encoding: 'utf8' });
    assert.equal(reply.status, 1);
    assert.equal(reply.stdout, '');
    assert.equal(reply.stderr, `Unknown v2 command: ${command}\n`);
  }
});

test('legacy rows are inert and preserved beside owner administration, but still block remote receipts', async () => {
  await withGateway(async ({ dir, port, a, idA, tokenA }) => {
    const entries = path.join(dir, 'harnesses');
    const legacy = [];
    for (const mode of ['governed', undefined]) {
      const token = randomBytes(32).toString('hex');
      const hash = createHash('sha256').update(token).digest('hex');
      const id = mode ? 'legacy-explicit' : 'legacy-pre-mode';
      const text = JSON.stringify({ schema_version: 'theangryskills.gateway-harness.v1', id, host: 'hermes', token_sha256: hash,
        created_at: 1, mode, config_path: path.join(a.base, 'old-config.json'), state_dir: path.join(a.base, 'old-state'), session_id: 'unused' }) + '\n';
      const file = path.join(entries, `${hash}.json`);
      await fs.writeFile(file, text, { mode: 0o600 });
      legacy.push({ token, file, text, id });
    }
    const msg = rpc('tools/list');
    const unknown = await post(port, msg, { token: '0'.repeat(64) });
    assert.equal(unknown.status, 401);
    for (const row of legacy) {
      const inactive = await post(port, msg, { token: row.token });
      assert.equal(inactive.status, 401);
      assert.deepEqual(inactive.json, unknown.json);
      assert.equal(cli(['revoke', '--gateway-dir', dir, '--harness-id', row.id]).body.reason, 'unknown_harness');
    }
    assert.equal((await post(port, msg, { token: tokenA })).status, 200);
    const listed = cli(['list', '--gateway-dir', dir]);
    assert.equal(listed.exit, 0);
    assert.deepEqual(listed.body.harnesses.map((row: { host: string }) => row.host).sort(), ['claude', 'codex']);
    const fleet = await buildFleet({ vaultRoot: a.root, gatewayDir: dir, home: a.base });
    assert.equal(fleet.basis.gateway, 'read');
    assert.deepEqual(fleet.harnesses.filter((row) => row.routed).map((row) => row.host), ['claude']);
    assert.equal(cli(['scope', '--gateway-dir', dir, '--harness-id', idA, '--action', 'set', '--skill', 'other-skill', '--apply']).exit, 0);

    const claudeHome = path.join(a.base, 'claude-home');
    const fakeBin = path.join(a.base, 'fake-claude');
    await fs.mkdir(claudeHome);
    await fs.writeFile(fakeBin, fakeClaudeSource(process.execPath), { mode: 0o755 });
    const common = ['--gateway-dir', dir, '--target', 'claude', '--claude-config-dir', claudeHome, '--claude-bin', fakeBin];
    const remote = () => cli(['install', ...common, '--remote']);
    assert.equal(remote().body.reason, 'gateway_dir_is_a_gateway');
    const installed = cli(['install', ...common, '--vault-root', a.root, '--port', String(port), '--apply']);
    assert.equal(installed.body.reason, 'installed');
    assert.equal(installed.body.mcp_status, '✔ Connected');
    const removed = cli(['uninstall', ...common]);
    assert.equal(removed.body.reason, 'uninstalled');
    assert.ok(removed.body.removed.includes('harness'));
    for (const { id } of listed.body.harnesses) assert.equal(cli(['revoke', '--gateway-dir', dir, '--harness-id', id]).exit, 0);
    assert.deepEqual(cli(['list', '--gateway-dir', dir]).body.harnesses, []);
    assert.equal(remote().body.reason, 'gateway_dir_is_a_gateway', 'even an inactive-only registry is not a receipts folder');

    const bad = path.join(entries, `${'f'.repeat(64)}.json`);
    await fs.writeFile(bad, '{not json', { mode: 0o600 });
    assert.equal(cli(['list', '--gateway-dir', dir]).body.reason, 'gateway_operation_failed');
    assert.equal(remote().body.reason, 'gateway_operation_failed');
    await fs.rm(bad);
    await fs.chmod(legacy[0].file, 0o644);
    assert.equal(remote().body.reason, 'gateway_operation_failed');
    await fs.chmod(legacy[0].file, 0o600);
    for (const { file, text } of legacy) assert.ok(await fs.readFile(file, 'utf8') === text);
  });
});
