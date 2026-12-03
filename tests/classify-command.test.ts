import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { serialize } from '../src/vault/type-store.js';
import { callTool, cli, startDaemon } from './fixtures/gateway.js';

type Env = { base: string; vault: string; gateway: string; bin: string; log: string };

/**
 * A stand-in `claude` that logs how it was called and answers every skill id it is shown. FAKE_FAIL_CALL=n makes call n
 * exit non-zero; FAKE_ANSWER picks the category it answers with.
 */
const fakeClaude = (log: string) => `#!${process.execPath}
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (c) => { input += c; }).on('end', () => {
  const calls = fs.existsSync(${JSON.stringify(log)}) ? fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('\\n').filter(Boolean).length : 0;
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), input }) + '\\n');
  if (String(calls + 1) === process.env.FAKE_FAIL_CALL) process.exit(1);
  const reply = {};
  const control = { c1: 'git-ci-release', c2: 'mobile-native' };
  for (const m of input.matchAll(/"id":"((?:s|c)\\d+)"/g)) reply[m[1]] = process.env.FAKE_HIJACK ? 'unclassified' : (control[m[1]] || process.env.FAKE_ANSWER || 'docs-writing');
  // FAKE_OPERATOR_EDIT='file|hash': on the first call, an operator saves an override while the run is in flight
  if (calls === 0 && process.env.FAKE_OPERATOR_EDIT) {
    const [file, hash] = process.env.FAKE_OPERATOR_EDIT.split('|');
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    store.entries[hash] = { category: 'security', source: 'operator', model: null, at: 1 };
    fs.writeFileSync(file, JSON.stringify(store), { mode: 0o600 });
  }
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(reply) }));
});
`;

async function withEnv(unclassified: number, run: (env: Env) => Promise<void>) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'classify-cmd-'));
  const env: Env = { base, vault: path.join(base, 'vault'), gateway: path.join(base, 'gateway'), bin: path.join(base, 'claude'), log: path.join(base, 'calls.jsonl') };
  await fs.mkdir(env.vault);
  for (let i = 0; i < unclassified; i += 1) {
    await fs.mkdir(path.join(env.vault, `mystery-${i}`));
    await fs.writeFile(path.join(env.vault, `mystery-${i}`, 'SKILL.md'), `---\nname: mystery-${i}\ndescription: Does a thing number ${i}\n---\nSECRETBODYCANARY ${i}\n`);
  }
  // one the rules place by themselves, and one that declares its own type: neither may reach the model
  await fs.mkdir(path.join(env.vault, 'code-review'));
  await fs.writeFile(path.join(env.vault, 'code-review', 'SKILL.md'), '---\nname: code-review\ndescription: Use when reviewing a branch\n---\nbody\n');
  await fs.mkdir(path.join(env.vault, 'declared'));
  await fs.writeFile(path.join(env.vault, 'declared', 'SKILL.md'), '---\nname: declared\ndescription: Something\nmetadata:\n  type: security\n---\nbody\n');
  await fs.writeFile(env.bin, fakeClaude(env.log), { mode: 0o755 });
  try {
    await run(env);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

function classify(env: Env, args: string[] = [], vars: Record<string, string> = {}) {
  const bin = args.includes('--provider-bin') ? [] : ['--provider-bin', env.bin];
  const child = spawnSync(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', 'classify', '--gateway-dir', env.gateway, '--vault-root', env.vault, ...bin, ...args, '--json'],
    { encoding: 'utf8', env: { ...process.env, ...vars } });
  return { exit: child.status, body: JSON.parse(child.stdout) };
}
const calls = async (env: Env) => (await fs.readFile(env.log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; input: string });
const storeOf = async (env: Env) => JSON.parse(await fs.readFile(path.join(env.gateway, 'types.json'), 'utf8')).entries as Record<string, { category: string; source: string; model: string }>;

test('preview plans the batches and makes no call and no file', async () => {
  await withEnv(60, async (env) => {
    const { exit, body } = classify(env);
    assert.equal(exit, 0);
    assert.equal(body.status, 'preview');
    assert.equal(body.reason, 'nothing_changed');
    assert.equal(body.vault_skills, 62);
    assert.equal(body.to_classify, 60, 'only the skills no declared type or rule placed');
    assert.equal(body.calls_needed, 3);
    assert.equal(body.batch_size, 25);
    assert.equal(body.provider, 'claude');
    assert.equal(body.model, 'haiku');
    assert.deepEqual(await calls(env), []);
    await assert.rejects(fs.stat(env.gateway));
  });
});

test('apply classifies 60 skills in 3 calls, saves them privately, and never shows a skill body', async () => {
  await withEnv(60, async (env) => {
    const { exit, body } = classify(env, ['--apply']);
    assert.equal(exit, 0, JSON.stringify(body));
    assert.equal(body.reason, 'classified');
    assert.equal(body.calls, 3);
    assert.equal(body.classified, 60);
    assert.deepEqual(body.by_category, { 'docs-writing': 60 });
    assert.equal(body.left_unclassified, 0);

    const made = await calls(env);
    assert.equal(made.length, 3, 'one call per batch, not per skill');
    for (const call of made) {
      assert.ok(!call.input.includes('SECRETBODYCANARY'), 'no skill body is sent');
      assert.ok(!call.input.includes('"name":"code-review"') && !call.input.includes('"name":"declared"'), 'skills already placed are not sent');
    }
    const store = await storeOf(env);
    assert.equal(Object.keys(store).length, 60);
    assert.ok(Object.values(store).every((entry) => entry.source === 'model' && entry.model === 'claude:haiku' && entry.category === 'docs-writing'));
    assert.equal((await fs.stat(path.join(env.gateway, 'types.json'))).mode & 0o777, 0o600);
    assert.deepEqual((await fs.readdir(env.gateway)).filter((name) => name.endsWith('.tmp')), []);
  });
});

test('the model runs with no tools, no settings, no MCP, no session and on the chosen model', async () => {
  await withEnv(3, async (env) => {
    assert.equal(classify(env, ['--apply', '--model', 'haiku']).exit, 0);
    const [{ argv }] = await calls(env);
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    assert.ok(argv.includes('-p'));
    assert.equal(flag('--model'), 'haiku');
    assert.equal(flag('--tools'), '');
    assert.equal(flag('--setting-sources'), '');
    assert.ok(argv.includes('--disable-slash-commands') && argv.includes('--no-session-persistence') && argv.includes('--strict-mcp-config'));
    assert.equal(flag('--mcp-config'), '{"mcpServers":{}}');
    assert.equal(flag('--output-format'), 'json');
    assert.ok(argv.includes('--max-budget-usd'));
    assert.ok(!argv.includes('--bare'), '--bare would drop the subscription login');
  });
});

test('a second run asks nothing about skills it already has, and a changed skill is asked again alone', async () => {
  await withEnv(30, async (env) => {
    assert.equal(classify(env, ['--apply']).body.calls, 2);
    const again = classify(env, ['--apply']);
    assert.equal(again.body.reason, 'nothing_to_classify');
    assert.equal(again.body.calls, 0);
    assert.equal(again.body.already_answered, 30);
    assert.equal((await calls(env)).length, 2, 'no new call');

    await fs.writeFile(path.join(env.vault, 'mystery-4', 'SKILL.md'), '---\nname: mystery-4\ndescription: Does a thing number 4\n---\nA CHANGED BODY\n');
    await fs.mkdir(path.join(env.vault, 'brand-new'));
    await fs.writeFile(path.join(env.vault, 'brand-new', 'SKILL.md'), '---\nname: brand-new\ndescription: A newly added skill\n---\nfresh\n');
    const third = classify(env, ['--apply']);
    assert.equal(third.body.to_classify, 2);
    assert.equal(third.body.calls, 1, 'the two together, in one call');
    assert.equal((await calls(env)).length, 3);
  });
});

test('the call budget refuses a run that would need more calls, before making any', async () => {
  await withEnv(60, async (env) => {
    const { exit, body } = classify(env, ['--apply', '--max-calls', '2']);
    assert.equal(exit, 1);
    assert.equal(body.reason, 'too_many_calls');
    assert.equal(body.calls_needed, 3);
    assert.deepEqual(await calls(env), []);
    assert.equal(classify(env, ['--apply', '--batch-size', '40', '--max-calls', '2']).body.calls, 2, 'a bigger batch fits the same budget');
  });
});

test('a failed call keeps what earlier batches already saved and says what is left', async () => {
  await withEnv(60, async (env) => {
    const { exit, body } = classify(env, ['--apply', '--max-calls', '3'], { FAKE_FAIL_CALL: '2' });
    assert.equal(exit, 1);
    assert.equal(body.reason, 'classified_partially');
    assert.equal(body.failed_calls, 1);
    // batches of 25, 25, 10: the second fails, the third succeeds, and the budget of 3 leaves no call to retry the second
    assert.equal(body.classified, 35);
    assert.equal(Object.keys(await storeOf(env)).length, 35, 'saved as it went');
    assert.equal(body.left_unclassified, 25);
    // and a later run picks up exactly the rest
    const rest = classify(env, ['--apply']);
    assert.equal(rest.body.to_classify, 25);
    assert.equal(rest.body.calls, 1);
    assert.equal(Object.keys(await storeOf(env)).length, 60);
  });
});

test('a provider that is declared but not wired up, an unknown one and bad numbers are refused with no call', async () => {
  await withEnv(5, async (env) => {
    const cursor = classify(env, ['--apply', '--provider', 'cursor']);
    assert.equal(cursor.body.reason, 'provider_not_implemented');
    assert.equal(classify(env, ['--apply', '--provider', 'grok']).body.reason, 'provider_not_implemented');
    const unknown = classify(env, ['--apply', '--provider', 'nope']);
    assert.equal(unknown.body.reason, 'unknown_provider');
    assert.ok(unknown.body.providers.includes('cursor'));
    for (const size of ['0', '41', 'x']) assert.equal(classify(env, ['--batch-size', size]).body.reason, 'invalid_batch_size', size);
    for (const max of ['0', '101']) assert.equal(classify(env, ['--max-calls', max]).body.reason, 'invalid_max_calls', max);
    assert.equal(classify(env, ['--apply', '--model', 'bad model; rm -rf /']).body.reason, 'model_invalid');
    assert.equal(classify(env, ['--apply', '--provider-bin', 'relative/claude']).body.reason, 'provider_not_installed');
    assert.equal(classify(env, ['--apply', '--provider-bin', path.join(env.base, 'missing')]).body.reason, 'provider_not_installed');
    assert.deepEqual(await calls(env), []);
  });
});

test('a store that cannot be read is never overwritten', async () => {
  await withEnv(5, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const file = path.join(env.gateway, 'types.json');
    for (const [content, mode] of [['{"schema_version":"nope"}', 0o600], ['{broken', 0o600], ['{"schema_version":"theangryskills.skill-types.v1","entries":{}}', 0o644]] as const) {
      await fs.writeFile(file, content, { mode });
      await fs.chmod(file, mode);
      const result = classify(env, ['--apply']);
      assert.equal(result.body.reason, 'types_store_unreadable', content);
      assert.equal(await fs.readFile(file, 'utf8'), content, 'left exactly as it was');
    }
    assert.deepEqual(await calls(env), []);
  });
});

test('the gateway serves a model-classified skill under its category, and an operator override beats it', async () => {
  await withEnv(4, async (env) => {
    assert.equal(classify(env, ['--apply', '--max-calls', '2'], { FAKE_ANSWER: 'frontend-design' }).exit, 0);
    const enrolled = cli(['enroll', '--gateway-dir', env.gateway, '--mode', 'owner-vault', '--host', 'claude', '--vault-root', env.vault]);
    const daemon = await startDaemon(env.gateway);
    try {
      const structured = async (args: Record<string, unknown>) => (await callTool(daemon.port, enrolled.body.token, 'catalog', args)).json.result.structuredContent;
      const listed = await structured({ category: 'frontend-design' });
      assert.equal(listed.total, 4);
      assert.ok(listed.skills.every((entry: { source: string }) => entry.source === 'model'));
      assert.equal((await structured({})).categories.find((entry: { category: string }) => entry.category === 'unclassified'), undefined);

      // an operator entry for one of them (written by hand: the CLI for it comes with the app) wins over the model's
      const store = JSON.parse(await fs.readFile(path.join(env.gateway, 'types.json'), 'utf8'));
      const hash = Object.keys(store.entries)[0]!;
      store.entries[hash] = { category: 'security', source: 'operator', model: null, at: 1 };
      await fs.writeFile(path.join(env.gateway, 'types.json'), JSON.stringify(store), { mode: 0o600 });
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const after = await structured({ category: 'security' });
      assert.equal(after.total, 2, 'the declared one and the overridden one');
      assert.ok(after.skills.some((entry: { source: string }) => entry.source === 'operator'));
      assert.equal((await structured({ category: 'frontend-design' })).total, 3);
    } finally {
      daemon.child.kill('SIGTERM');
      await new Promise((resolve) => daemon.child.once('exit', resolve));
    }
  });
});

const skillHash = async (env: Env, folder: string) => createHash('sha256').update((await fs.readFile(path.join(env.vault, folder, 'SKILL.md'))).toString('latin1')).digest('hex').slice(0, 32);

test('an override saved while the run is in flight survives it, and the rest of the answers are still saved', async () => {
  await withEnv(30, async (env) => {
    classify(env); // preview only; the gateway dir is created by the first apply
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const file = path.join(env.gateway, 'types.json');
    await fs.writeFile(file, JSON.stringify({ schema_version: 'theangryskills.skill-types.v1', entries: {} }), { mode: 0o600 });
    const hash = await skillHash(env, 'mystery-0');
    const result = classify(env, ['--apply'], { FAKE_OPERATOR_EDIT: `${file}|${hash}` });
    assert.equal(result.exit, 0, JSON.stringify(result.body));
    const store = await storeOf(env);
    assert.equal(store[hash]!.source, 'operator', 'the operator\'s entry was not overwritten by the model');
    assert.equal(store[hash]!.category, 'security');
    assert.equal(Object.keys(store).length, 30);
    assert.equal(Object.values(store).filter((entry) => entry.source === 'model').length, 29);
  });
});

test('a hijacked model run saves nothing and reports the suspicious calls', async () => {
  await withEnv(10, async (env) => {
    const { exit, body } = classify(env, ['--apply'], { FAKE_HIJACK: '1' });
    assert.equal(exit, 1);
    assert.equal(body.reason, 'classified_partially');
    assert.equal(body.suspicious_calls, 2, 'the batch and its one retry');
    assert.equal(body.classified, 0);
    assert.equal(body.left_unclassified, 10);
    await assert.rejects(fs.stat(path.join(env.gateway, 'types.json')), 'no store was written');
  });
});

test('only one run writes at a time: a held lock refuses the next run before any call, and is released afterwards', async () => {
  await withEnv(5, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const lock = path.join(env.gateway, 'types.lock');
    await fs.writeFile(lock, '{"pid":1,"nonce":"someone-else"}', { mode: 0o600 });
    const refused = classify(env, ['--apply']);
    assert.equal(refused.exit, 1);
    assert.equal(refused.body.reason, 'types_store_locked');
    assert.equal(refused.body.lock, lock);
    assert.deepEqual(await calls(env), []);
    assert.equal(await fs.readFile(lock, 'utf8'), '{"pid":1,"nonce":"someone-else"}', 'a lock that is not ours is left alone');
    assert.equal(classify(env).body.status, 'preview', 'a preview does not need the lock');

    await fs.unlink(lock);
    assert.equal(classify(env, ['--apply']).exit, 0);
    await assert.rejects(fs.stat(lock), 'released after a successful run');

    // and after a run that fails
    await fs.unlink(path.join(env.gateway, 'types.json'));
    // the fake counts calls across runs, so this is its second call; with a budget of one there is no retry
    assert.equal(classify(env, ['--apply', '--max-calls', '1'], { FAKE_FAIL_CALL: '2' }).exit, 1);
    await assert.rejects(fs.stat(lock), 'released after a failed run too');
  });
});

const vaultScope = async (env: Env) => createHash('sha256').update(await fs.realpath(env.vault)).digest('hex').slice(0, 16);
const hashes = (count: number, from = 1) => Array.from({ length: count }, (_, i) => (i + from).toString(16).padStart(32, '0'));
const storeFile = (hashList: string[], source: 'model' | 'operator', vault?: string) => JSON.stringify({
  schema_version: 'theangryskills.skill-types.v1',
  entries: Object.fromEntries(hashList.map((hash) => [hash, { category: 'docs-writing', source, model: source === 'model' ? 'claude:haiku' : null, at: 1, ...(vault ? { vault } : {}) }])),
});

test('a full store of this vault\'s stale answers is pruned to make room, before and not after the paid calls', async () => {
  await withEnv(5, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    await fs.writeFile(path.join(env.gateway, 'types.json'), storeFile(hashes(4000), 'model', await vaultScope(env)), { mode: 0o600 });
    const { exit, body } = classify(env, ['--apply']);
    assert.equal(exit, 0, JSON.stringify(body));
    assert.equal(body.classified, 5);
    const store = await storeOf(env);
    assert.equal(Object.keys(store).length, 5, 'the 4000 stale answers no live skill uses were dropped');
    assert.equal((await calls(env)).length, 1);
  });
});

test('a store full of operator entries refuses the run before any call', async () => {
  await withEnv(5, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const file = path.join(env.gateway, 'types.json');
    const text = storeFile(hashes(3999), 'operator');
    await fs.writeFile(file, text, { mode: 0o600 });
    const { exit, body } = classify(env, ['--apply']);
    assert.equal(exit, 1);
    assert.equal(body.reason, 'types_store_full');
    assert.deepEqual(await calls(env), [], 'no call was paid for');
    assert.equal(await fs.readFile(file, 'utf8'), text, 'and no override was discarded');
  });
});

test('answers made for another vault, or with no vault recorded, are never pruned to make room', async () => {
  await withEnv(5, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const file = path.join(env.gateway, 'types.json');
    for (const text of [storeFile(hashes(4000), 'model', 'f'.repeat(16)), storeFile(hashes(4000), 'model')]) {
      await fs.writeFile(file, text, { mode: 0o600 });
      const result = classify(env, ['--apply']);
      assert.equal(result.body.reason, 'types_store_full');
      assert.equal(await fs.readFile(file, 'utf8'), text, 'nothing was dropped');
    }
    assert.deepEqual(await calls(env), []);
  });
});

test('a scan that could not read every skill proves nothing is gone, so nothing is pruned', async () => {
  await withEnv(5, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const file = path.join(env.gateway, 'types.json');
    const text = storeFile(hashes(4000), 'model', await vaultScope(env));
    await fs.writeFile(file, text, { mode: 0o600 });
    await fs.mkdir(path.join(env.vault, 'flaky'));
    await fs.writeFile(path.join(env.vault, 'flaky', 'SKILL.md'), '---\nname: flaky\ndescription: x\n---\nbody\n', { mode: 0o000 });
    try {
      const result = classify(env, ['--apply']);
      assert.equal(result.exit, 1);
      assert.equal(result.body.reason, 'types_store_full');
      assert.equal(await fs.readFile(file, 'utf8'), text, 'every answer is still there');
      assert.deepEqual(await calls(env), [], 'and no call was paid for');
    } finally {
      await fs.chmod(path.join(env.vault, 'flaky', 'SKILL.md'), 0o644);
    }
    // once the skill can be read the same run prunes and succeeds
    assert.equal(classify(env, ['--apply']).exit, 0);
  });
});

test('a store near the byte limit refuses the run before any call', async () => {
  await withEnv(5, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const file = path.join(env.gateway, 'types.json');
    const heavy = { category: 'security', source: 'operator', model: '\u0001'.repeat(100), at: 1 } as const;
    const build = (count: number) => serialize(new Map(Array.from({ length: count }, (_, i) => [hashes(1, i + 1)[0]!, heavy] as const)));
    // fill the file to within 300 bytes of the limit: it reads fine as it stands, but five more answers (about 190 bytes each) cannot fit
    let count = Math.floor((1024 * 1024) / (Buffer.byteLength(build(2)) - Buffer.byteLength(build(1))));
    while (Buffer.byteLength(build(count)) > 1024 * 1024 - 300) count -= 1;
    assert.ok(1024 * 1024 - Buffer.byteLength(build(count)) < 900);
    const text = build(count);
    assert.ok(Buffer.byteLength(text) < 1024 * 1024, 'valid, and readable as it stands');
    await fs.writeFile(file, text, { mode: 0o600 });
    const result = classify(env, ['--apply']);
    assert.equal(result.body.reason, 'types_store_full');
    assert.equal(await fs.readFile(file, 'utf8'), text);
    assert.deepEqual(await calls(env), []);
  });
});
