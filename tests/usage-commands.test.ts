import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UsageStore, usagePath, type Use } from '../src/gateway/usage.js';
import { cli } from './fixtures/gateway.js';

const DAY = 86_400_000;
const hash = (n: number) => n.toString(16).padStart(32, '0');
const use = (folder: string, op: Use['op'] = 'load', host = 'claude'): Use => ({ host, folder, hash: hash(1), op });

type Env = { base: string; gateway: string; vault: string; skills: string };
async function withEnv(run: (env: Env) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'usage-cmd-')));
  const env: Env = { base, gateway: path.join(base, 'gateway'), vault: path.join(base, 'home', '.agents', 'skills'), skills: path.join(base, 'home', '.claude', 'skills') };
  await fs.mkdir(env.vault, { recursive: true });
  await fs.mkdir(env.skills, { recursive: true });
  for (const name of ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']) {
    await fs.mkdir(path.join(env.vault, name));
    await fs.writeFile(path.join(env.vault, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  }
  try {
    await run(env);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

async function seed(env: Env, rows: Array<[Use, number]>) {
  const store = await UsageStore.openWritable(env.gateway);
  const now = Date.now();
  for (const [entry, daysAgo] of rows) store.record(entry, now - daysAgo * DAY);
  store.close();
}
const usage = (env: Env, action: string, extra: string[] = []) => cli(['usage', '--action', action, '--gateway-dir', env.gateway, ...extra]);
const suggest = (env: Env, extra: string[] = []) => cli(['pins', '--action', 'suggest', '--harness', 'claude', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--skills-dir', env.skills, ...extra]);

test('usage summary lists what was loaded, most first, filtered by window and host, and creates nothing', async () => {
  await withEnv(async (env) => {
    const none = usage(env, 'summary');
    assert.equal(none.exit, 0);
    assert.equal(none.body.reason, 'no_usage_yet');
    assert.deepEqual(none.body.rows, []);
    await assert.rejects(fs.stat(env.gateway), 'reading made nothing, not even the gateway folder');

    await seed(env, [[use('alpha'), 1], [use('alpha'), 2], [use('alpha', 'describe'), 2], [use('beta'), 3], [use('gamma', 'load', 'codex'), 1], [use('delta'), 45]]);
    const all = usage(env, 'summary');
    assert.deepEqual(all.body.rows.map((r: { folder: string; loads: number; describes: number }) => [r.folder, r.loads, r.describes]), [['alpha', 2, 1], ['gamma', 1, 0], ['beta', 1, 0]]); // equal loads: the one used more recently first
    assert.match(all.body.rows[0].last_used, /^\d{4}-\d\d-\d\dT/);
    assert.match(all.body.note, /not counted/);
    assert.deepEqual(usage(env, 'summary', ['--host', 'codex']).body.rows.map((r: { folder: string }) => r.folder), ['gamma']);
    assert.deepEqual(usage(env, 'summary', ['--days', '60']).body.rows.map((r: { folder: string }) => r.folder), ['alpha', 'gamma', 'beta', 'delta']);
    assert.equal(usage(env, 'summary', ['--limit', '1']).body.rows.length, 1);
  });
});

test('usage arguments are checked', async () => {
  await withEnv(async (env) => {
    for (const bad of [['--days', '0'], ['--days', '181'], ['--days', '1.5'], ['--days', 'x'], ['--limit', '0'], ['--limit', '501']]) assert.equal(usage(env, 'summary', bad).body.reason, 'invalid_window', bad.join(' '));
    assert.equal(usage(env, 'summary', ['--host', 'Bad Host']).body.reason, 'invalid_host');
    assert.equal(usage(env, 'frobnicate').body.reason, 'unknown_action');
    assert.equal(usage(env, 'clear', ['--days', '5']).body.reason, 'clear_takes_no_filters');
    await assert.rejects(fs.stat(env.gateway));
  });
});

test('usage clear forgets everything, previewed first', async () => {
  await withEnv(async (env) => {
    assert.equal(usage(env, 'clear').body.reason, 'nothing_changed');
    assert.equal(usage(env, 'clear', ['--apply']).body.reason, 'nothing_to_clear');
    await assert.rejects(fs.stat(usagePath(env.gateway)), 'and clearing made no store just to empty it');
    await seed(env, [[use('alpha'), 1], [use('beta'), 1], [use('gamma'), 1]]);
    const preview = usage(env, 'clear');
    assert.equal(preview.body.status, 'preview');
    assert.equal(preview.body.would_forget, 3);
    assert.equal(usage(env, 'summary').body.rows.length, 3, 'a preview forgets nothing');
    const done = usage(env, 'clear', ['--apply']);
    assert.equal(done.body.forgotten, 3);
    assert.deepEqual(usage(env, 'summary').body.rows, []);
  });
});

test('a usage store that cannot be trusted is reported, not read or overwritten', async () => {
  await withEnv(async (env) => {
    await seed(env, [[use('alpha'), 1]]);
    await fs.chmod(usagePath(env.gateway), 0o644);
    for (const result of [usage(env, 'summary'), usage(env, 'clear', ['--apply'])]) assert.equal(result.body.reason, 'usage_store_unreadable');
    assert.equal((await fs.stat(usagePath(env.gateway))).mode & 0o777, 0o644, 'left as it was');
  });
});

test('pin suggestions: what is loaded through the gateway often and the harness does not list, nothing else', async () => {
  await withEnv(async (env) => {
    // alpha is pinned, beta is a native skill of the harness, gamma/delta/epsilon are not in the harness at all
    await fs.symlink(path.relative(env.skills, path.join(env.vault, 'alpha')), path.join(env.skills, 'alpha'));
    await fs.mkdir(path.join(env.skills, 'beta'));
    await seed(env, [
      [use('alpha'), 1], [use('alpha'), 1], [use('beta'), 1],
      [use('gamma'), 1], [use('gamma'), 2], [use('gamma'), 3], [use('delta'), 1], [use('delta'), 2],
      [use('epsilon', 'describe'), 1],                 // only described: not a load
      [use('zeta'), 60],                               // outside the window
      [use('gone-from-vault'), 1],                     // not a skill of this vault
      [use('gamma', 'load', 'codex'), 1], [use('gamma', 'load', 'codex'), 1], [use('gamma', 'load', 'codex'), 1], [use('gamma', 'load', 'codex'), 1], // another harness's use does not count here
    ]);
    const { exit, body } = suggest(env);
    assert.equal(exit, 0, JSON.stringify(body));
    assert.equal(body.reason, 'pin_suggestions');
    assert.deepEqual(body.suggest_pin.map((s: { name: string; loads: number }) => [s.name, s.loads]), [['gamma', 3], ['delta', 2]]);
    assert.equal(body.already_in_harness, 2, 'alpha and beta were used but need no suggestion');
    assert.match(body.note, /what to add, not what to drop/);
    assert.deepEqual(suggest(env, ['--limit', '1']).body.suggest_pin.map((s: { name: string }) => s.name), ['gamma']);
    assert.deepEqual(suggest(env, ['--days', '90']).body.suggest_pin.map((s: { name: string }) => s.name), ['gamma', 'delta', 'zeta']);
    // suggesting writes nothing: no ledger, no new store
    assert.deepEqual((await fs.readdir(env.gateway)).filter((n) => !n.startsWith('usage.sqlite')), []);
  });
});

test('pin suggestions with no usage yet are empty, and the window only belongs to suggest', async () => {
  await withEnv(async (env) => {
    const none = suggest(env);
    assert.deepEqual(none.body.suggest_pin, []);
    await assert.rejects(fs.stat(env.gateway), 'and nothing was created');
    const list = cli(['pins', '--action', 'list', '--harness', 'claude', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--skills-dir', env.skills, '--days', '5']);
    assert.equal(list.body.reason, 'window_only_for_suggest');
    assert.equal(suggest(env, ['--days', '0']).body.reason, 'invalid_window');
    assert.equal(suggest(env, ['--limit', '501']).body.reason, 'invalid_window');
  });
});

test('suggestions come from every used skill: many ineligible ones ahead cannot hide an eligible one', async () => {
  await withEnv(async (env) => {
    const store = await UsageStore.openWritable(env.gateway);
    const now = Date.now();
    // 600 skills used far more than the one that matters, but none can be suggested: gone from the vault, or already in the harness
    for (let i = 0; i < 600; i += 1) for (let n = 0; n < 5; n += 1) store.record({ host: 'claude', folder: `missing-${i}`, hash: hash(1), op: 'load' }, now - n);
    store.record(use('gamma'), now);
    store.close();
    assert.deepEqual(suggest(env).body.suggest_pin.map((s: { name: string }) => s.name), ['gamma']);
  });
});

test('usage summary through a symlinked gateway folder is refused', async () => {
  await withEnv(async (env) => {
    await seed(env, [[use('alpha'), 1]]);
    const link = path.join(env.base, 'gateway-link');
    await fs.symlink(env.gateway, link);
    const result = cli(['usage', '--action', 'summary', '--gateway-dir', link]);
    assert.equal(result.body.reason, 'usage_store_unreadable');
  });
});
