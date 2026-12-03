import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UsageStore, usagePath, usageRecorder, type SkillChangeReport, type Use } from '../src/gateway/usage.js';
import { maxSkillNameChars } from '../src/vault/skill-name.js';
import { callTool, cli, startDaemon } from './fixtures/gateway.js';

const hash = (n: number) => n.toString(16).padStart(32, '0');
const use = (folder: string, op: Use['op'] = 'load', host = 'claude', n = 1): Use => ({ host, folder, hash: hash(n), op });
const DAY = 86_400_000;

async function inGateway(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-'));
  await fs.chmod(dir, 0o700);
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('the store is created private, with its schema, and opening it again changes nothing', async () => {
  await inGateway(async (dir) => {
    const first = await UsageStore.openWritable(dir);
    first.record(use('alpha'));
    first.close();
    assert.equal((await fs.stat(usagePath(dir))).mode & 0o777, 0o600);
    const again = await UsageStore.openWritable(dir);
    assert.equal(again.count(), 1, 'reopening keeps what was recorded');
    again.record(use('alpha'));
    // SQLite's own side files take the permissions of the database file
    for (const side of (await fs.readdir(dir)).filter((name) => name.startsWith('usage.sqlite-'))) assert.equal((await fs.stat(path.join(dir, side))).mode & 0o077, 0, side);
    again.close();
    const raw = new DatabaseSync(usagePath(dir), { readOnly: true });
    assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
    assert.equal((raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    raw.close();
  });
});

test('summary ranks by loads, counts each operation, and honours the window, the host and the limit', async () => {
  await inGateway(async (dir) => {
    const store = await UsageStore.openWritable(dir);
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) store.record(use('often'), now - i * 1000);
    for (let i = 0; i < 2; i += 1) store.record(use('sometimes'), now - 10_000 - i);
    store.record(use('sometimes', 'describe'), now - 9_000);
    store.record(use('sometimes', 'read_resource'), now - 8_000);
    store.record(use('only-described', 'describe'), now);
    store.record(use('other-host', 'load', 'codex'), now);
    store.record(use('old', 'load'), now - 40 * DAY);
    const rows = store.summary({ sinceMs: now - 30 * DAY, limit: 50 });
    assert.deepEqual(rows.map((r) => [r.folder, r.loads, r.describes, r.reads]), [['often', 5, 0, 0], ['sometimes', 2, 1, 1], ['other-host', 1, 0, 0], ['only-described', 0, 1, 0]]);
    assert.deepEqual(store.summary({ sinceMs: now - 30 * DAY, host: 'claude', limit: 50 }).map((r) => r.folder), ['often', 'sometimes', 'only-described']);
    assert.deepEqual(store.summary({ sinceMs: now - 60 * DAY, host: 'claude', limit: 50 }).map((r) => r.folder), ['often', 'sometimes', 'old', 'only-described']);
    assert.equal(store.summary({ sinceMs: now - 30 * DAY, limit: 2 }).length, 2);
    assert.equal(store.summary({ sinceMs: now - 30 * DAY, host: 'claude', limit: 50 })[0]!.last_at, now);
    store.close();
  });
});

test('anything that is not exactly a use is ignored and never stored', async () => {
  await inGateway(async (dir) => {
    const store = await UsageStore.openWritable(dir);
    const bad: Use[] = [
      { ...use('a'), host: 'Claude' }, { ...use('a'), host: '' }, { ...use('a'), host: 'x'.repeat(33) },
      use('../escape'), use('a/b'), use('a\\b'), use('.hidden'), use(''), use('x'.repeat(maxSkillNameChars + 1)), use('tab\there'), use('nul\u0000x'),
      { ...use('a'), hash: 'short' }, { ...use('a'), hash: 'G'.repeat(32) },
      { ...use('a'), op: 'search' as Use['op'] }, { ...use('a'), op: 'load; x' as Use['op'] },
    ];
    for (const entry of bad) store.record(entry);
    assert.equal(store.count(), 0);
    store.record(use('fine'));
    assert.equal(store.count(), 1, 'and the table is intact');
    // a folder named like an attack is a legal name (any folder the vault serves is): it is data, never SQL
    const hostile = "a'; DROP TABLE skill_use; --";
    store.record(use(hostile));
    store.record(use('café'));
    assert.deepEqual(store.summary({ sinceMs: 0, limit: 10 }).map((row) => row.folder).sort(), [hostile, 'café', 'fine'].sort());
    store.close();
  });
});

const bulk = (db: DatabaseSync, count: number, at: (i: string) => string, folder = 'bulk') =>
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
    INSERT INTO skill_use (at, host, folder, hash, op) SELECT ${at('i')}, 'claude', '${folder}', '${hash(9)}', 'load' FROM n`);

test('housekeeping works in bounded steps: expired rows first, then the oldest beyond the cap, and clear forgets everything', async () => {
  await inGateway(async (dir) => {
    const store = await UsageStore.openWritable(dir);
    const now = Date.now();
    store.record(use('recent'), now - 179 * DAY);
    store.record(use('ancient'), now - 181 * DAY);
    assert.equal(store.count(), 2, 'opening and recording prune nothing by themselves');
    assert.deepEqual(store.maintain({ now, batch: 10 }), { deleted: 1, more: false });
    assert.deepEqual(store.summary({ sinceMs: 0, limit: 10 }).map((r) => r.folder), ['recent'], 'the 181 day old row is gone, the 179 day old one is not');

    const raw = new DatabaseSync(usagePath(dir));
    bulk(raw, 10, (i) => `${now - 200 * DAY} + ${i}`, 'expired');
    const steps: Array<{ deleted: number; more: boolean }> = [];
    for (let step = store.maintain({ now, batch: 3 }); ; step = store.maintain({ now, batch: 3 })) {
      steps.push(step);
      if (!step.more) break;
    }
    assert.deepEqual(steps.map((s) => s.deleted), [3, 3, 3, 1], 'never more than the batch in one step');
    assert.deepEqual(store.summary({ sinceMs: 0, limit: 10 }).map((r) => r.folder), ['recent']);

    // beyond the row cap the OLDEST rows go
    bulk(raw, 1_000_030, (i) => `${now} + ${i}`, 'bulk');
    raw.close();
    let guard = 0;
    while (store.maintain({ now, batch: 2000 }).more && guard++ < 100) { /* keep stepping */ }
    assert.equal(store.count(), 1_000_000);
    const check = new DatabaseSync(usagePath(dir), { readOnly: true });
    const min = (folder: string) => (check.prepare('SELECT MIN(at) AS m FROM skill_use WHERE folder = ?').get(folder) as { m: number | null }).m;
    assert.equal(min('recent'), null, 'the oldest row of all went first');
    assert.equal(min('bulk'), now + 31, 'then the 30 oldest of the rest, so the newest rows are the ones kept');
    check.close();
    assert.equal(store.clear() > 0, true);
    assert.equal(store.count(), 0);
    store.close();
  });
});

/** The longest a 5 ms timer was late while `during` ran: what the rest of the daemon would have felt. */
async function worstDelay(during: () => Promise<void>): Promise<number> {
  let worst = 0;
  let last = Date.now();
  const timer = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last - 5); last = now; }, 5);
  try {
    await during();
  } finally {
    clearInterval(timer);
  }
  return worst;
}

test('a big table of expired rows does not freeze the event loop: opening is instant and the cleanup runs in small steps', async () => {
  await inGateway(async (dir) => {
    (await UsageStore.openWritable(dir)).close();
    const raw = new DatabaseSync(usagePath(dir));
    bulk(raw, 300_000, (i) => `${Date.now() - 200 * DAY} + ${i}`, 'expired');
    raw.close();
    const recorder = usageRecorder(dir, 100, { stepDelayMs: 1, everyMs: 60_000, batch: 2000 });
    const worst = await worstDelay(async () => {
      recorder.record(use('first'));
      const reader = new DatabaseSync(usagePath(dir), { readOnly: true });
      const count = () => (reader.prepare('SELECT COUNT(*) AS n FROM skill_use').get() as { n: number }).n;
      for (let i = 0; i < 600 && count() > 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(count() <= 5, `${count()} rows left`);
      reader.close();
    });
    await recorder.close();
    assert.ok(worst < 250, `the event loop was blocked for ${worst} ms`);
    const store = (await UsageStore.openReadOnly(dir))!;
    assert.deepEqual(store.summary({ sinceMs: 0, limit: 10 }).map((r) => r.folder), ['first'], 'the new use survived the cleanup and the expired rows did not');
    store.close();
  });
});

test('retention and the row cap hold in a store that stays open, not only when it is opened', async () => {
  await inGateway(async (dir) => {
    const recorder = usageRecorder(dir, 100, { stepDelayMs: 1, everyMs: 80, batch: 2000 });
    recorder.record(use('alive'));
    await settle();
    const raw = new DatabaseSync(usagePath(dir));
    bulk(raw, 20, (i) => `${Date.now() - 200 * DAY} + ${i}`, 'expired-later'); // rows that were already old appear while it is running
    const count = () => (raw.prepare('SELECT COUNT(*) AS n FROM skill_use').get() as { n: number }).n;
    for (let i = 0; i < 100 && count() > 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(count(), 1, 'the open store noticed and removed them');

    bulk(raw, 1_020_000, (i) => `${Date.now()} + ${i}`, 'bulk');
    for (let i = 0; i < 400 && count() > 1_000_000; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(count() <= 1_000_000, `${count()} rows`);
    raw.close();
    await recorder.close();
  });
});

test('a store that is not ours to trust is refused: a symlink, a directory, readable by others, or another version', async () => {
  await inGateway(async (dir) => {
    assert.equal(await UsageStore.openReadOnly(dir), null, 'no file is no usage, and nothing is created');
    await assert.rejects(fs.stat(usagePath(dir)));

    await fs.writeFile(path.join(dir, 'elsewhere'), '');
    await fs.symlink(path.join(dir, 'elsewhere'), usagePath(dir));
    await assert.rejects(UsageStore.openWritable(dir), /usage_store_untrusted/);
    await assert.rejects(UsageStore.openReadOnly(dir), /usage_store_untrusted/);
    await fs.unlink(usagePath(dir));

    await fs.mkdir(usagePath(dir));
    await assert.rejects(UsageStore.openWritable(dir), /usage_store_untrusted/);
    await fs.rmdir(usagePath(dir));

    (await UsageStore.openWritable(dir)).close();
    await fs.chmod(usagePath(dir), 0o644);
    await assert.rejects(UsageStore.openWritable(dir), /usage_store_untrusted/);
    await assert.rejects(UsageStore.openReadOnly(dir), /usage_store_untrusted/);
    await fs.chmod(usagePath(dir), 0o600);

    const raw = new DatabaseSync(usagePath(dir));
    raw.exec('PRAGMA user_version = 7');
    raw.close();
    await assert.rejects(UsageStore.openWritable(dir), /usage_store_version/);
    await assert.rejects(UsageStore.openReadOnly(dir), /usage_store_version/);
  });
});

test('the read path demands the same trust of the gateway folder as the write path', async () => {
  await inGateway(async (dir) => {
    (await UsageStore.openWritable(path.join(dir, 'gateway'))).close();
    const link = path.join(dir, 'link');
    await fs.symlink(path.join(dir, 'gateway'), link);
    await assert.rejects(UsageStore.openWritable(link), /gateway_dir_untrusted/);
    await assert.rejects(UsageStore.openReadOnly(link), /gateway_dir_untrusted/, 'reading through a symlinked folder is refused too');
    assert.equal(await UsageStore.openReadOnly(path.join(dir, 'no-such-folder')), null, 'and a folder that is not there is simply no usage');
    await fs.chmod(path.join(dir, 'gateway'), 0o755);
    await assert.rejects(UsageStore.openReadOnly(path.join(dir, 'gateway')), /gateway_dir_untrusted/, 'a folder others can enter is not private');
  });
});

test('a read-only handle reads what the writer wrote and cannot write', async () => {
  await inGateway(async (dir) => {
    const writer = await UsageStore.openWritable(dir);
    writer.record(use('shared'));
    const reader = (await UsageStore.openReadOnly(dir))!;
    assert.equal(reader.summary({ sinceMs: 0, limit: 5 })[0]!.folder, 'shared', 'seen while the writer still has it open');
    assert.throws(() => reader.record(use('nope')));
    writer.record(use('shared'));
    assert.equal(reader.summary({ sinceMs: 0, limit: 5 })[0]!.loads, 2);
    reader.close();
    writer.close();
  });
});

test('the recorder swallows every failure, and tries again later instead of hammering', async () => {
  await inGateway(async (dir) => {
    await fs.mkdir(usagePath(dir)); // the store cannot be opened
    const recorder = usageRecorder(dir, 100);
    recorder.record(use('a'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    recorder.record(use('a')); // does not throw
    await fs.rmdir(usagePath(dir));
    recorder.record(use('a'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    recorder.record(use('a')); // the retry window has passed: it opens now
    await new Promise((resolve) => setTimeout(resolve, 150));
    recorder.record(use('b'));
    recorder.close();
    const store = (await UsageStore.openReadOnly(dir))!;
    assert.ok(store.summary({ sinceMs: 0, limit: 5 }).some((row) => row.folder === 'b'), 'it recovered');
    store.close();
  });
});

async function withDaemon(run: (env: { vault: string; gateway: string; port: number; token: string; codex: string; body: string }) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'usage-daemon-')));
  const vault = path.join(base, 'vault');
  const gateway = path.join(base, 'gateway');
  const body = '---\nname: render-thing\ndescription: Renders the thing\n---\nSKILLBODYCANARY\n';
  await fs.mkdir(path.join(vault, 'gstack-render-thing', 'refs'), { recursive: true });
  await fs.writeFile(path.join(vault, 'gstack-render-thing', 'SKILL.md'), body);
  await fs.writeFile(path.join(vault, 'gstack-render-thing', 'refs', 'guide.md'), 'guide');
  await fs.mkdir(path.join(vault, 'other'));
  await fs.writeFile(path.join(vault, 'other', 'SKILL.md'), '---\nname: other\ndescription: Another thing\n---\nbody\n');
  const claude = cli(['enroll', '--gateway-dir', gateway, '--mode', 'owner-vault', '--host', 'claude', '--vault-root', vault]);
  const codex = cli(['enroll', '--gateway-dir', gateway, '--mode', 'owner-vault', '--host', 'codex', '--vault-root', vault]);
  const daemon = await startDaemon(gateway);
  try {
    await run({ vault, gateway, port: daemon.port, token: claude.body.token, codex: codex.body.token, body });
  } finally {
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
    await fs.rm(base, { recursive: true, force: true });
  }
}
const structured = (reply: { json: any }) => reply.json.result.structuredContent;
const rowsOf = async (gateway: string, host?: string) => {
  const store = (await UsageStore.openReadOnly(gateway))!;
  try { return store.summary({ sinceMs: 0, host, limit: 50 }); } finally { store.close(); }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 400)); // the recorder opens its store on the first use

test('the daemon counts loads, describes and resource reads by host, and nothing else', async () => {
  await withDaemon(async ({ port, token, codex, gateway, body }) => {
    const found = structured(await callTool(port, token, 'search', { query: 'zzcanaryquery render thing' }));
    const handle = found.candidates[0].handle;
    assert.equal(structured(await callTool(port, token, 'describe', { handle })).status, 'ok');
    const loaded = structured(await callTool(port, token, 'load', { handle }));
    assert.equal(loaded.status, 'ok');
    await callTool(port, token, 'load', { handle });
    const resource = structured(await callTool(port, token, 'describe', { handle })).candidate.resources[0].handle;
    assert.equal(structured(await callTool(port, token, 'read_resource', { handle: resource })).status, 'ok');
    await callTool(port, codex, 'load', { handle });
    // none of these is a use
    await callTool(port, token, 'load', { handle: 'v:' + '0'.repeat(24) });
    await callTool(port, token, 'describe', { handle: 'not-a-handle' });
    await callTool(port, token, 'explain', { decision_ref: 'x' });
    await callTool(port, token, 'catalog', {});
    await callTool(port, 'f'.repeat(64), 'load', { handle });
    await settle();
    await callTool(port, token, 'load', { handle }); // the store is open by now, so this one certainly lands
    await settle();

    const claudeRows = await rowsOf(gateway, 'claude');
    assert.equal(claudeRows.length, 1);
    assert.equal(claudeRows[0]!.folder, 'gstack-render-thing', 'the vault folder, not the skill name');
    assert.deepEqual([claudeRows[0]!.loads, claudeRows[0]!.describes, claudeRows[0]!.reads], [3, 2, 1], 'including the very first use after the daemon started');
    assert.deepEqual((await rowsOf(gateway, 'codex')).map((r) => [r.folder, r.loads]), [['gstack-render-thing', 1]]);

    const db = new DatabaseSync(usagePath(gateway), { readOnly: true });
    const stored = db.prepare('SELECT DISTINCT hash, host FROM skill_use ORDER BY host').all() as Array<{ hash: string; host: string }>;
    const harnesses = db.prepare('SELECT DISTINCT host, harness FROM skill_use ORDER BY host').all() as Array<{ host: string; harness: string | null }>;
    db.close();
    // each use names the enrolled harness that asked, by its registry id, never its token
    assert.deepEqual(harnesses.map((r) => r.host), ['claude', 'codex']);
    for (const row of harnesses) assert.match(row.harness ?? '', new RegExp(`^${row.host}-[0-9a-f]{16}$`));
    assert.deepEqual(stored.map((r) => r.host), ['claude', 'codex']);
    assert.equal(stored[0]!.hash, createHash('sha256').update(body.replace(/^/, '')).digest('hex').slice(0, 32), 'the content hash the vault and the type store use');

    // privacy: no search query, no skill content, no token anywhere in the file or its write-ahead log
    const bytes = Buffer.concat(await Promise.all((await fs.readdir(gateway)).filter((name) => name.startsWith('usage.sqlite')).map((name) => fs.readFile(path.join(gateway, name)))));
    for (const secret of ['zzcanaryquery', 'SKILLBODYCANARY', token, codex, 'guide']) assert.equal(bytes.includes(Buffer.from(secret)), false, `${secret} is not in the usage file`);
  });
});

test('a usage store that cannot be written never stops a skill from loading', async () => {
  await withDaemon(async ({ port, token, gateway }) => {
    await fs.mkdir(usagePath(gateway)); // a directory where the file should be
    const handle = structured(await callTool(port, token, 'search', { query: 'render' })).candidates[0].handle;
    for (let i = 0; i < 3; i += 1) {
      const loaded = structured(await callTool(port, token, 'load', { handle }));
      assert.equal(loaded.status, 'ok');
      assert.match(loaded.body, /SKILLBODYCANARY/);
    }
    assert.equal((await fs.stat(usagePath(gateway))).isDirectory(), true, 'and the daemon did not touch what it could not trust');
  });
});

test('a locked usage file costs a request a few milliseconds, never its answer, and the recorder recovers', async () => {
  await inGateway(async (dir) => {
    const recorder = usageRecorder(dir, 100);
    recorder.record(use('first'));
    await settle();
    recorder.record(use('second'));

    const raw = new DatabaseSync(usagePath(dir));
    raw.exec('BEGIN IMMEDIATE'); // another process holds the write lock
    const started = Date.now();
    assert.doesNotThrow(() => recorder.record(use('blocked')));
    assert.ok(Date.now() - started < 1000, `a locked file delayed the call by ${Date.now() - started} ms`);
    raw.exec('ROLLBACK');
    raw.close();

    await new Promise((resolve) => setTimeout(resolve, 150)); // past the retry window
    recorder.record(use('later'));
    await settle();
    recorder.record(use('later'));
    await recorder.close();
    const store = (await UsageStore.openReadOnly(dir))!;
    const folders = store.summary({ sinceMs: 0, limit: 10 }).map((row) => row.folder).sort();
    store.close();
    assert.ok(folders.includes('first') && folders.includes('second') && folders.includes('later'), folders.join(','));
    assert.ok(!folders.includes('blocked'), 'the one that could not be written was dropped, not retried forever');
  });
});

test('closing the recorder while it is still opening writes what was queued before it closes', async () => {
  await inGateway(async (dir) => {
    const recorder = usageRecorder(dir);
    recorder.record(use('queued-1'));
    recorder.record(use('queued-2'));
    await recorder.close();
    const store = (await UsageStore.openReadOnly(dir))!;
    assert.deepEqual(store.summary({ sinceMs: 0, limit: 10 }).map((row) => row.folder).sort(), ['queued-1', 'queued-2']);
    store.close();
  });
});

test('a counting hook that throws cannot change what a load answers', async () => {
  const { handleVaultMcp } = await import('../src/vault/mcp.js');
  const { OwnerVault } = await import('../src/vault/skills.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-hook-'));
  try {
    await fs.mkdir(path.join(root, 'a-skill'));
    await fs.writeFile(path.join(root, 'a-skill', 'SKILL.md'), '---\nname: a-skill\ndescription: renders a widget\n---\nTHEBODY\n');
    const vault = new OwnerVault(root);
    const call = (name: string, args: Record<string, unknown>, onUse?: (u: any) => void) =>
      handleVaultMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, vault, onUse) as Promise<{ result: { structuredContent: any } }>;
    const handle = (await call('search', { query: 'widget' })).result.structuredContent.candidates[0].handle;
    const seen: any[] = [];
    const counted = await call('load', { handle }, (u) => seen.push(u));
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0].op, seen[0].folder], ['load', 'a-skill']);
    assert.match(seen[0].hash, /^[0-9a-f]{32}$/);
    const hostile = await call('load', { handle }, () => { throw new Error('the counter exploded'); });
    assert.equal(hostile.result.structuredContent.status, 'ok');
    assert.equal(hostile.result.structuredContent.body, counted.result.structuredContent.body);
    // a search, a catalog, a miss and a refusal are not uses
    seen.length = 0;
    await call('search', { query: 'widget' }, (u) => seen.push(u));
    await call('catalog', {}, (u) => seen.push(u));
    await call('load', { handle: 'v:' + '0'.repeat(24) }, (u) => seen.push(u));
    assert.deepEqual(seen, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});


test('a schema-1 store is migrated in place: old rows keep their counts and belong to no harness; new rows name theirs', async () => {
  await inGateway(async (dir) => {
    const raw = new DatabaseSync(usagePath(dir));
    raw.exec(`CREATE TABLE skill_use (at INTEGER NOT NULL, host TEXT NOT NULL, folder TEXT NOT NULL, hash TEXT NOT NULL, op TEXT NOT NULL);
      CREATE INDEX skill_use_at ON skill_use (at); CREATE INDEX skill_use_folder ON skill_use (folder, at); PRAGMA user_version = 1;`);
    raw.prepare('INSERT INTO skill_use (at, host, folder, hash, op) VALUES (?, ?, ?, ?, ?)').run(Date.now(), 'claude', 'alpha', hash(1), 'load');
    raw.close();
    await fs.chmod(usagePath(dir), 0o600);

    const reader = await UsageStore.openReadOnly(dir);
    assert.equal(reader!.version, 1, 'a reader opens schema 1 as it is; it cannot migrate');
    assert.deepEqual(reader!.summary({ sinceMs: 0, harness: 'claude-0123456789abcdef', limit: 10 }), [], 'schema 1 knows no harness');
    reader!.close();

    const store = await UsageStore.openWritable(dir);
    store.record({ ...use('beta'), harness: 'claude-0123456789abcdef' });
    store.record({ ...use('gamma'), harness: 'not a harness id' }); // stored, but attributed to no one
    assert.equal(store.count(), 3);
    assert.deepEqual(store.summary({ sinceMs: 0, host: 'claude', limit: 10 }).map((r) => r.folder).sort(), ['alpha', 'beta', 'gamma']);
    assert.deepEqual(store.summary({ sinceMs: 0, harness: 'claude-0123456789abcdef', limit: 10 }).map((r) => r.folder), ['beta']);
    store.close();
    const check = new DatabaseSync(usagePath(dir), { readOnly: true });
    assert.equal((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
    check.close();
  });
});

const hintHarness = 'openclaw-0123456789abcdef';
async function withDecisions(run: (store: UsageStore, decide: (action: 'hint' | 'search' | 'quiet' | 'skipped', at: number, extra?: Record<string, unknown>) => void, t0: number, dir: string) => void) {
  await inGateway(async (dir) => {
    const store = await UsageStore.openWritable(dir);
    const decide = (action: 'hint' | 'search' | 'quiet' | 'skipped', at: number, extra: Record<string, unknown> = {}) =>
      store.recordHint({ host: 'openclaw', harness: hintHarness, rubric: 'skill-hint-4', model: 'jev-1.14.0', action, why: 'strong_fit', signals: { candidates: [{ name: 'alpha', p: 0.9 }] }, ...extra }, at);
    try { run(store, decide, Date.now() - DAY, dir); } finally { store.close(); }
  });
}
const loadBy = (folder: string, harness = hintHarness, op: Use['op'] = 'load') => ({ ...use(folder, op), harness });

test('only a load settles a decision, and only one from the same harness', async () => {
  await withDecisions((store, decide, t0) => {
    decide('hint', t0, { folder: 'alpha' });
    store.record(loadBy('beta', 'claude-0123456789abcdef'), t0 + 1_000);
    store.record(loadBy('alpha', hintHarness, 'describe'), t0 + 2_000);
    assert.deepEqual(store.hintStats(0).outcomes, { none: 1 });
  });
});

test('a decision takes only its first load as its outcome', async () => {
  await withDecisions((store, decide, t0) => {
    decide('hint', t0, { folder: 'alpha' });
    store.record(loadBy('alpha'), t0 + 1_000);
    store.record(loadBy('gamma'), t0 + 2_000);
    assert.deepEqual(store.hintStats(0).outcomes, { followed: 1 });
  });
});

test('outcomes say whether the load was a lead, another skill, or came after a quiet hint', async () => {
  await withDecisions((store, decide, t0) => {
    decide('search', t0, { leads: ['beta', 'gamma'] });
    store.record(loadBy('gamma'), t0 + 1_000);
    decide('hint', t0 + 10_000, { folder: 'alpha' });
    store.record(loadBy('delta'), t0 + 11_000);
    decide('quiet', t0 + 20_000);
    store.record(loadBy('alpha'), t0 + 21_000);
    assert.deepEqual(store.hintStats(0).outcomes, { picked_lead: 1, other: 1, loaded_after_quiet: 1 });
    assert.deepEqual(store.hintStats(0).actions, { hint: 1, search: 1, quiet: 1 });
    assert.equal(store.hintStats(t0 + 15_000).decisions, 1, 'since a time');
  });
});

test('a hint shown with its close rival records which of the two the agent loaded', async () => {
  await withDecisions((store, decide, t0) => {
    decide('hint', t0, { folder: 'alpha', leads: ['beta'] });
    store.record(loadBy('beta'), t0 + 1_000);
    decide('hint', t0 + 10_000, { folder: 'alpha', leads: ['beta'] });
    store.record(loadBy('alpha'), t0 + 11_000);
    assert.deepEqual(store.hintStats(0).outcomes, { picked_rival: 1, followed: 1 });
  });
});

test('a load credits the decision that named the skill, not a later turn that did not', async () => {
  await withDecisions((store, decide, t0) => {
    decide('hint', t0, { folder: 'alpha' });
    decide('quiet', t0 + 5_000);
    decide('search', t0 + 8_000, { leads: ['beta', 'gamma'] });
    store.record(loadBy('alpha'), t0 + 10_000);
    store.record(loadBy('gamma'), t0 + 11_000);
    store.record(loadBy('delta'), t0 + 12_000);
    assert.deepEqual(store.hintStats(0).outcomes, { followed: 1, picked_lead: 1, loaded_after_quiet: 1 });
  });
});

test('a load no open decision named settles the latest one, not an older hint for another skill', async () => {
  await withDecisions((store, decide, t0) => {
    decide('hint', t0, { folder: 'alpha' });
    decide('quiet', t0 + 5_000);
    store.record(loadBy('delta'), t0 + 10_000);
    assert.deepEqual(store.hintStats(0).outcomes, { none: 1, loaded_after_quiet: 1 });
  });
});

test('a skipped turn is stored, but a load never settles it and the stats do not count it as a decision', async () => {
  await withDecisions((store, decide, t0, dir) => {
    decide('skipped', t0, { why: 'model: unavailable: transport' });
    store.record(loadBy('alpha'), t0 + 1_000);
    const raw = new DatabaseSync(usagePath(dir), { readOnly: true });
    const skipped = raw.prepare("SELECT action, why, harness, rubric, outcome, loaded_at FROM hint_decision WHERE action = 'skipped'").get() as Record<string, unknown>;
    raw.close();
    assert.deepEqual({ ...skipped }, { action: 'skipped', why: 'model: unavailable: transport', harness: hintHarness, rubric: 'skill-hint-4', outcome: null, loaded_at: null }, 'stored like any row, never settled');
    assert.deepEqual(store.hintStats(0), { decisions: 0, skipped: 1, actions: {}, outcomes: {}, why: {}, triggers: {} });
  });
});

test('the gate can count one host: Claude Code hints joining mid-window do not move the OpenClaw number', async () => {
  await inGateway(async (dir) => {
    const store = await UsageStore.openWritable(dir);
    const at = Date.now() - 60_000;
    try {
      const decide = (host: string, action: 'hint' | 'quiet', trigger: string) =>
        store.recordHint({ host, harness: `${host}-0123456789abcdef`, rubric: 'skill-hint-4', model: null, action, why: 'strong_fit', trigger }, at);
      decide('openclaw', 'hint', 'user');
      decide('openclaw', 'quiet', 'cron');
      decide('claude', 'quiet', 'user');
      decide('claude', 'quiet', 'user');
    } finally { store.close(); }

    const openclaw = cli(['hint', '--gateway-dir', dir, '--action', 'stats', '--days', '3', '--trigger', 'user', '--host', 'openclaw']);
    assert.equal(openclaw.exit, 0, JSON.stringify(openclaw.body));
    assert.equal(openclaw.body.host, 'openclaw');
    assert.equal(openclaw.body.decisions, 1, 'only the OpenClaw turn a person started');
    assert.deepEqual(openclaw.body.actions, { hint: 1 });

    const claude = cli(['hint', '--gateway-dir', dir, '--action', 'stats', '--days', '3', '--host', 'claude']);
    assert.deepEqual(claude.body.actions, { quiet: 2 });
    assert.equal(cli(['hint', '--gateway-dir', dir, '--action', 'stats', '--days', '3']).body.decisions, 4, 'no host counts every host');
    assert.equal(cli(['hint', '--gateway-dir', dir, '--action', 'stats', '--host', "x' OR 1=1"]).body.reason, 'invalid_arguments', 'a malformed host is refused, not matched');
  });
});

test('a load settles the real decision, never a skip made after it, and a skip between does not take the credit', async () => {
  await withDecisions((store, decide, t0) => {
    decide('hint', t0, { folder: 'alpha' });
    decide('skipped', t0 + 5_000);
    decide('skipped', t0 + 6_000);
    store.record(loadBy('delta'), t0 + 10_000);
    assert.deepEqual(store.hintStats(0), { decisions: 1, skipped: 2, actions: { hint: 1 }, outcomes: { other: 1 }, why: { strong_fit: 1 }, triggers: { none: 1 } });
    assert.equal(store.hintStats(t0 + 4_000).decisions, 0, 'since a time');
    assert.equal(store.hintStats(t0 + 4_000).skipped, 2);
  });
});

test('a load past the follow window leaves the decision unsettled', async () => {
  await withDecisions((store, decide, t0) => {
    decide('hint', t0, { folder: 'alpha' });
    store.record(loadBy('alpha'), t0 + 16 * 60_000);
    assert.deepEqual(store.hintStats(0).outcomes, { none: 1 });
  });
});

test('a decision is stored without a folder or lead that is not a folder name', async () => {
  await withDecisions((_store, decide, t0, dir) => {
    decide('hint', t0, { folder: '../escape', leads: ['../x'] });
    const raw = new DatabaseSync(usagePath(dir), { readOnly: true });
    const row = raw.prepare('SELECT folder, leads FROM hint_decision').get() as { folder: string | null; leads: string | null };
    raw.close();
    assert.deepEqual({ ...row }, { folder: null, leads: null });
  });
});

test('a schema-2 store gains the decision table in place and keeps its rows', async () => {
  await inGateway(async (dir) => {
    const raw = new DatabaseSync(usagePath(dir));
    raw.exec(`CREATE TABLE skill_use (at INTEGER NOT NULL, host TEXT NOT NULL, folder TEXT NOT NULL, hash TEXT NOT NULL, op TEXT NOT NULL, harness TEXT);
      PRAGMA user_version = 2;`);
    raw.prepare('INSERT INTO skill_use VALUES (?, ?, ?, ?, ?, ?)').run(Date.now(), 'claude', 'alpha', hash(1), 'load', null);
    raw.close();
    await fs.chmod(usagePath(dir), 0o600);
    const reader = await UsageStore.openReadOnly(dir);
    assert.deepEqual(reader!.hintStats(0), { decisions: 0, skipped: 0, actions: {}, outcomes: {}, why: {}, triggers: {} }, 'a reader of schema 2 knows no decisions');
    reader!.close();
    const store = await UsageStore.openWritable(dir);
    assert.equal(store.count(), 1);
    store.recordHint({ host: 'claude', rubric: 'skill-hint-4', model: null, action: 'quiet' });
    assert.equal(store.hintStats(0).decisions, 1);
    store.close();
  });
});

test('a schema-3 store gains the skill change table in place; a change that is not exactly a change keeps none of its odd parts', async () => {
  await inGateway(async (dir) => {
    const raw = new DatabaseSync(usagePath(dir));
    raw.exec(`CREATE TABLE skill_use (at INTEGER NOT NULL, host TEXT NOT NULL, folder TEXT NOT NULL, hash TEXT NOT NULL, op TEXT NOT NULL, harness TEXT);
      PRAGMA user_version = 3;`);
    raw.prepare('INSERT INTO skill_use VALUES (?, ?, ?, ?, ?, ?)').run(Date.now(), 'claude', 'alpha', hash(1), 'load', null);
    raw.close();
    await fs.chmod(usagePath(dir), 0o600);
    const reader = await UsageStore.openReadOnly(dir);
    assert.deepEqual(reader!.skillChanges({ sinceMs: 0, host: 'openclaw', limit: 10 }), [], 'a reader of schema 3 knows no changes');
    reader!.close();
    const store = await UsageStore.openWritable(dir);
    assert.equal(store.count(), 1);
    const base: SkillChangeReport = { host: 'openclaw', action: 'created', source: 'clawhub', name: 'writing-ticks', workspace: 'workspace', agents: ['agent-gamma'], version: '1.0.0', content_sha256: null };
    store.recordSkillChange({ ...base, action: 'renamed' as any });
    store.recordSkillChange({ ...base, name: '../escape' });
    store.recordSkillChange({ ...base, workspace: '/abs/path', agents: ['agent-gamma', 'bad agent', 'x'.repeat(65)], version: 'v'.repeat(65), content_sha256: 'not-a-hash' }, 5);
    assert.deepEqual(store.skillChanges({ sinceMs: 0, host: 'openclaw', limit: 10 }), [
      { at: 5, action: 'created', source: 'clawhub', name: 'writing-ticks', workspace: null, agents: ['agent-gamma'], version: null, content_sha256: null },
    ]);
    assert.equal(store.clear(), 1);
    assert.deepEqual(store.skillChanges({ sinceMs: 0, host: 'openclaw', limit: 10 }), []);
    store.close();
  });
});

test('agents of one harness settle their own hints: one agent loading a skill does not settle another agent’s hint', async () => {
  await withDecisions((store, decide, t0) => {
    decide('hint', t0, { folder: 'alpha', agent: 'agent-gamma' });
    decide('hint', t0 + 1_000, { folder: 'beta', agent: 'agent-beta' });
    store.record({ ...loadBy('alpha'), agent: 'agent-gamma' }, t0 + 2_000);
    store.record({ ...loadBy('beta'), agent: 'agent-beta' }, t0 + 3_000);
    assert.deepEqual(store.hintStats(0).outcomes, { followed: 2 });
  });
});

test('a schema-4 store gains the agent columns in place and keeps its rows', async () => {
  await inGateway(async (dir) => {
    const raw = new DatabaseSync(usagePath(dir));
    raw.exec(`CREATE TABLE skill_use (at INTEGER NOT NULL, host TEXT NOT NULL, folder TEXT NOT NULL, hash TEXT NOT NULL, op TEXT NOT NULL, harness TEXT);
      CREATE TABLE hint_decision (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, host TEXT NOT NULL, harness TEXT,
        rubric TEXT NOT NULL, model TEXT, predict_model TEXT, action TEXT NOT NULL, folder TEXT, leads TEXT, why TEXT, signals TEXT, calls INTEGER,
        ms INTEGER, loaded_folder TEXT, loaded_at INTEGER, outcome TEXT);
      CREATE TABLE skill_change (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, host TEXT NOT NULL, harness TEXT,
        action TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL, workspace TEXT, agents TEXT, version TEXT, content_sha256 TEXT);
      PRAGMA user_version = 4;`);
    raw.prepare('INSERT INTO skill_use VALUES (?, ?, ?, ?, ?, ?)').run(Date.now(), 'openclaw', 'alpha', hash(1), 'load', hintHarness);
    raw.close();
    await fs.chmod(usagePath(dir), 0o600);
    const store = await UsageStore.openWritable(dir);
    assert.equal(store.count(), 1);
    const t0 = Date.now() - DAY;
    store.recordHint({ host: 'openclaw', harness: hintHarness, agent: 'agent-gamma', rubric: 'skill-hint-4', model: null, action: 'hint', folder: 'alpha' }, t0);
    store.record({ ...loadBy('alpha'), agent: 'agent-gamma' }, t0 + 1_000);
    assert.deepEqual(store.hintStats(0).outcomes, { followed: 1 });
    store.close();
  });
});

test('a schema-5 store, as live stores are, gains the trigger column; its old rows are of unknown origin and never counted as a person\'s', async () => {
  await inGateway(async (dir) => {
    const raw = new DatabaseSync(usagePath(dir));
    raw.exec(`CREATE TABLE skill_use (at INTEGER NOT NULL, host TEXT NOT NULL, folder TEXT NOT NULL, hash TEXT NOT NULL, op TEXT NOT NULL, harness TEXT, agent TEXT);
      CREATE TABLE hint_decision (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, host TEXT NOT NULL, harness TEXT,
        rubric TEXT NOT NULL, model TEXT, predict_model TEXT, action TEXT NOT NULL, folder TEXT, leads TEXT, why TEXT, signals TEXT, calls INTEGER,
        ms INTEGER, loaded_folder TEXT, loaded_at INTEGER, outcome TEXT, agent TEXT);
      CREATE TABLE skill_change (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, host TEXT NOT NULL, harness TEXT,
        action TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL, workspace TEXT, agents TEXT, version TEXT, content_sha256 TEXT);
      PRAGMA user_version = 5;`);
    raw.prepare("INSERT INTO hint_decision (at, host, harness, rubric, action, why, agent) VALUES (?, 'openclaw', ?, 'skill-hint-8', 'quiet', 'no_candidate_fits', 'agent-gamma')").run(Date.now(), hintHarness);
    raw.close();
    await fs.chmod(usagePath(dir), 0o600);

    const reader = await UsageStore.openReadOnly(dir);
    assert.deepEqual(reader!.hintStats(0, { trigger: 'user' }).decisions, 0, 'a reader of the old file counts no row as a person\'s');
    assert.equal(reader!.hintStats(0).decisions, 1);
    reader!.close();

    const store = await UsageStore.openWritable(dir);
    store.recordHint({ host: 'openclaw', harness: hintHarness, agent: 'agent-gamma', rubric: 'skill-hint-8', model: null, action: 'quiet', trigger: 'cron' });
    store.recordHint({ host: 'openclaw', harness: hintHarness, agent: 'agent-gamma', rubric: 'skill-hint-8', model: null, action: 'hint', folder: 'alpha', trigger: 'user' });
    store.recordHint({ host: 'openclaw', harness: hintHarness, agent: 'agent-gamma', rubric: 'skill-hint-8', model: null, action: 'quiet', trigger: 'not a trigger' });
    assert.deepEqual(store.hintStats(0).triggers, { none: 2, cron: 1, user: 1 }, 'the old row and the unrecognised trigger are both unknown');
    assert.deepEqual(store.hintStats(0, { trigger: 'user' }).actions, { hint: 1 });
    store.close();
  });
});
