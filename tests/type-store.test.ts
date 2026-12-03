import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OwnerVault } from '../src/vault/skills.js';
import { categoryIds } from '../src/vault/categories.js';
import { lockStore, makeRoom, maxStoreBytes, parseStore, readSnapshot, readStore, saveModelAnswers, serialize, storeBytes, storeCapacity, typesPath, typesSchema, worstEntryBytes, writeStore, type TypeEntry, type TypeStore } from '../src/vault/type-store.js';

const hash = (n: number) => n.toString(16).padStart(32, '0');
const entry = (category: string, source: 'model' | 'operator' = 'model'): TypeEntry => ({ category, source, model: source === 'model' ? 'claude:haiku' : null, at: 1 });
const file = (entries: unknown) => JSON.stringify({ schema_version: typesSchema, entries });

async function inDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'type-store-'));
  await fs.chmod(dir, 0o700);
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('the store round-trips, is private, and a missing file is an empty store', async () => {
  await inDir(async (dir) => {
    const gateway = path.join(dir, 'gateway');
    assert.equal((await readStore(gateway)).size, 0);
    const store: TypeStore = new Map([[hash(2), entry('security')], [hash(1), entry('docs-writing', 'operator')]]);
    await writeStore(gateway, store);
    assert.deepEqual([...(await readStore(gateway)).entries()], [[hash(1), entry('docs-writing', 'operator')], [hash(2), entry('security')]]);
    assert.equal((await fs.stat(typesPath(gateway))).mode & 0o777, 0o600);
    assert.deepEqual(await fs.readdir(gateway), ['types.json'], 'no temporary file is left behind');
    await writeStore(gateway, new Map());
    assert.equal((await readStore(gateway)).size, 0, 'a rewrite replaces the whole file');
  });
});

test('anything unexpected in the file makes the whole file invalid', () => {
  const good = { category: 'security', source: 'model', model: 'claude:haiku', at: 1 };
  assert.equal(parseStore(file({ [hash(1)]: good })).size, 1);
  assert.equal(parseStore(file({ [hash(1)]: { ...good, source: 'operator', model: null } })).size, 1);
  const bad: unknown[] = [
    JSON.stringify({ schema_version: 'v0', entries: {} }), JSON.stringify({ entries: {} }), file(null), file([]), file('x'),
    file({ nothex: good }), file({ [hash(1)]: { ...good, category: 'made-up' } }), file({ [hash(1)]: { ...good, source: 'rule' } }),
    file({ [hash(1)]: { ...good, model: 7 } }), file({ [hash(1)]: { ...good, model: 'x'.repeat(101) } }), file({ [hash(1)]: { ...good, at: 'now' } }),
    file({ [hash(1)]: null }), file({ [hash(1)]: 'security' }),
    file(Object.fromEntries(Array.from({ length: storeCapacity + 1 }, (_, i) => [hash(i), good]))),
  ];
  for (const text of bad) assert.throws(() => parseStore(text as string), /types_store_invalid/, String(text).slice(0, 80));
});

test('a store that is a symlink, readable by others, or not valid JSON is refused', async () => {
  await inDir(async (dir) => {
    const target = path.join(dir, 'elsewhere.json');
    await fs.writeFile(target, file({}), { mode: 0o600 });
    await fs.symlink(target, typesPath(dir));
    await assert.rejects(readStore(dir));
    await fs.unlink(typesPath(dir));

    await fs.writeFile(typesPath(dir), file({}), { mode: 0o644 });
    await fs.chmod(typesPath(dir), 0o644);
    await assert.rejects(readStore(dir), /types_store_untrusted/);
    await fs.chmod(typesPath(dir), 0o600);
    assert.equal((await readStore(dir)).size, 0);

    await fs.writeFile(typesPath(dir), '{nope', { mode: 0o600 });
    await assert.rejects(readStore(dir));
  });
});

async function vaultOf(skills: Record<string, string>, types: () => Promise<TypeStore>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'type-vault-'));
  for (const [name, text] of Object.entries(skills)) {
    await fs.mkdir(path.join(root, name));
    await fs.writeFile(path.join(root, name, 'SKILL.md'), text);
  }
  const vault = new OwnerVault(root, types);
  await vault.refresh(true);
  return { vault, root, done: () => fs.rm(root, { recursive: true, force: true }) };
}
const skill = (name: string, description: string, type?: string) => `---\nname: ${name}\ndescription: ${description}\n${type ? `metadata:\n  type: ${type}\n` : ''}---\nbody ${name}\n`;
const categoryOf = (vault: OwnerVault, name: string) => vault.skillsForClassification().find((s) => s.name === name)!.category;

test('the order is operator, then declared, then a sure rule, then a model, then unclassified', async () => {
  const skills = {
    declared: skill('declared', 'Something', 'security'),
    ruled: skill('code-review', 'Use when reviewing a branch'),
    vague: skill('vague', 'Does a thing'),
    modelled: skill('modelled', 'Does another thing'),
    shrug: skill('shrug', 'Yet another thing'),
  };
  // learn the hashes from a first look at the vault, then give each skill a stored answer
  const first = await vaultOf(skills, async () => new Map());
  const hashOf = (name: string) => first.vault.skillsForClassification().find((s) => s.name === name)!.hash;
  const store: TypeStore = new Map([
    [hashOf('declared'), entry('docs-writing', 'operator')], // operator beats what the skill declares
    [hashOf('code-review'), entry('frontend-design')],           // a model answer does not beat a sure rule
    [hashOf('vague'), entry('frontend-design')],             // but fills in where rules found nothing
    [hashOf('modelled'), entry('unclassified')],             // a model "no idea" changes nothing
  ]);
  await first.done();
  const { vault, done } = await vaultOf(skills, async () => store);
  try {
    assert.deepEqual(categoryOf(vault, 'declared'), { category: 'docs-writing', source: 'operator', confidence: 1 });
    assert.equal(categoryOf(vault, 'code-review').source, 'rule');
    assert.equal(categoryOf(vault, 'code-review').category, 'code-review-qa');
    assert.deepEqual(categoryOf(vault, 'vague'), { category: 'frontend-design', source: 'model', confidence: 0.5 });
    assert.equal(categoryOf(vault, 'modelled').category, 'unclassified');
    assert.equal(categoryOf(vault, 'shrug').source, 'none');
    assert.equal(vault.categoryCounts().get('frontend-design'), 1);
  } finally {
    await done();
  }
});

test('a store that cannot be read does not take the vault down', async () => {
  const { vault, done } = await vaultOf({ ruled: skill('code-review', 'Use when reviewing a branch'), vague: skill('vague', 'Does a thing') }, async () => { throw new Error('unreadable'); });
  try {
    assert.equal(vault.count(), 2);
    assert.equal(categoryOf(vault, 'code-review').category, 'code-review-qa');
    assert.equal(categoryOf(vault, 'vague').category, 'unclassified');
  } finally {
    await done();
  }
});

test('the write lock is exclusive, private, never taken over, and released only by its owner', async () => {
  await inDir(async (dir) => {
    const lockPath = path.join(dir, 'types.lock');
    const release = await lockStore(dir);
    assert.equal((await fs.stat(lockPath)).mode & 0o777, 0o600);
    await assert.rejects(lockStore(dir), (error: Error & { lock?: string }) => error.message === 'types_store_locked' && error.lock === lockPath);
    await release();
    await assert.rejects(fs.stat(lockPath), 'released');
    await (await lockStore(dir))();

    // a lock that was replaced by someone else's is not ours to delete
    const mine = await lockStore(dir);
    await fs.writeFile(lockPath, 'someone else');
    await mine();
    assert.equal(await fs.readFile(lockPath, 'utf8'), 'someone else');
  });
});


const vaultA = 'a'.repeat(16);
const vaultB = 'b'.repeat(16);
const modelEntry = (vault?: string): TypeEntry => ({ category: 'security', source: 'model', model: 'claude:haiku', at: 1, ...(vault ? { vault } : {}) });
const room = { entryBytes: worstEntryBytes('claude:haiku') };

test('saving merges into what is on disk now: an override added since is kept and never replaced by a model answer', async () => {
  await inDir(async (dir) => {
    await writeStore(dir, new Map([[hash(1), entry('security', 'operator')], [hash(9), entry('docs-writing')]]));
    const next = await saveModelAnswers(dir, new Map([[hash(1), 'frontend-design'], [hash(2), 'planning-specs']]), 'claude:haiku', vaultA, null);
    assert.equal(next.get(hash(1))!.source, 'operator');
    assert.equal(next.get(hash(1))!.category, 'security');
    assert.deepEqual(next.get(hash(2)), { category: 'planning-specs', source: 'model', model: 'claude:haiku', at: next.get(hash(2))!.at, vault: vaultA });
    assert.ok(next.has(hash(9)), 'an entry that was not part of this run is kept');
    assert.deepEqual([...(await readStore(dir)).keys()].sort(), [hash(1), hash(2), hash(9)]);

    // a second writer's result saved in between is not lost by the next save
    await writeStore(dir, new Map([...(await readStore(dir)), [hash(3), entry('security')]]));
    const after = await saveModelAnswers(dir, new Map([[hash(2), 'docs-writing']]), 'claude:haiku', vaultA, null);
    assert.ok(after.has(hash(3)));
    assert.equal(after.get(hash(2))!.category, 'docs-writing');
  });
});

test('a write publishes only if the file is still the one that was read', async () => {
  await inDir(async (dir) => {
    // no file when read, and still none: published
    assert.equal(await writeStore(dir, new Map([[hash(1), entry('security')]]), null), true);
    // a file appeared since an absent read: not published, and what is there is untouched
    const before = await fs.readFile(typesPath(dir), 'utf8');
    assert.equal(await writeStore(dir, new Map(), null), false);
    assert.equal(await fs.readFile(typesPath(dir), 'utf8'), before);

    const snapshot = await readSnapshot(dir);
    assert.ok(snapshot.identity);
    // unchanged since the read: published
    assert.equal(await writeStore(dir, new Map([[hash(1), entry('security')], [hash(2), entry('docs-writing')]]), snapshot.identity), true);
    // the file was replaced after the read, with different content (a new inode) and with the same size: both refused
    const stale = (await readSnapshot(dir)).identity;
    await fs.writeFile(`${typesPath(dir)}.next`, serialize(new Map([[hash(1), entry('security', 'operator')], [hash(2), entry('docs-writing')]])), { mode: 0o600 });
    await fs.rename(`${typesPath(dir)}.next`, typesPath(dir));
    const operatorFile = await fs.readFile(typesPath(dir), 'utf8');
    assert.equal(await writeStore(dir, new Map([[hash(1), entry('security')]]), stale), false, 'an override written since is not overwritten');
    assert.equal(await fs.readFile(typesPath(dir), 'utf8'), operatorFile);
    // a replacement file with the same size and the same modification time and the same content length: a different file
    const sameLooking = (await readSnapshot(dir)).identity!;
    const swappedFrom = await fs.stat(typesPath(dir));
    const current = await fs.readFile(typesPath(dir), 'utf8');
    await fs.writeFile(`${typesPath(dir)}.next`, current.replace('"at":1', '"at":2'), { mode: 0o600 });
    await fs.utimes(`${typesPath(dir)}.next`, swappedFrom.atimeMs / 1000, swappedFrom.mtimeMs / 1000);
    await fs.rename(`${typesPath(dir)}.next`, typesPath(dir));
    const swappedTo = await fs.stat(typesPath(dir));
    assert.equal(swappedTo.size, swappedFrom.size);
    assert.equal(swappedTo.mtimeMs, swappedFrom.mtimeMs);
    assert.notEqual(swappedTo.ino, swappedFrom.ino);
    assert.equal(await writeStore(dir, new Map(), sameLooking), false, 'a swapped file with the same size and time is still a different file');
    // an edit IN PLACE: same inode, same size, modification time put back (or inside one timestamp tick): only the content tells
    const inPlaceSnapshot = (await readSnapshot(dir)).identity!;
    const stat = await fs.stat(typesPath(dir));
    const text = await fs.readFile(typesPath(dir), 'utf8');
    const handle = await fs.open(typesPath(dir), 'r+');
    await handle.write(text.replace('"at":2', '"at":3'), 0);
    await handle.close();
    await fs.utimes(typesPath(dir), stat.atimeMs / 1000, stat.mtimeMs / 1000);
    const edited = await fs.stat(typesPath(dir));
    assert.equal(edited.ino, stat.ino);
    assert.equal(edited.size, stat.size);
    assert.equal(edited.mtimeMs, stat.mtimeMs);
    const operatorText = await fs.readFile(typesPath(dir), 'utf8');
    assert.notEqual(operatorText, text);
    assert.equal(await writeStore(dir, new Map([[hash(1), entry('security')]]), inPlaceSnapshot), false, 'an in-place edit that kept the size and the timestamp is still caught');
    assert.equal(await fs.readFile(typesPath(dir), 'utf8'), operatorText, 'and what the editor wrote is untouched');
    // the same inode edited in place
    const inPlace = (await readSnapshot(dir)).identity;
    await fs.appendFile(typesPath(dir), ' ');
    assert.equal(await writeStore(dir, new Map(), inPlace), false);
    assert.deepEqual((await fs.readdir(dir)).filter((name) => name.endsWith('.tmp') || name.endsWith('.next')), [], 'no temporary file is left behind');
  });
});

test('the file is one entry per line, round-trips, and old entries without a vault still read', () => {
  const store: TypeStore = new Map([[hash(2), modelEntry(vaultA)], [hash(1), entry('security', 'operator')]]);
  const text = serialize(store);
  assert.equal(text.split('\n').length, 5, 'header line, two entries, closer, trailing newline');
  assert.deepEqual([...parseStore(text).entries()], [[hash(1), entry('security', 'operator')], [hash(2), modelEntry(vaultA)]]);
  assert.equal(serialize(new Map()), `{"schema_version":"${typesSchema}","entries":{}}\n`);
  assert.equal(parseStore(serialize(new Map([[hash(3), modelEntry()]]))).get(hash(3))!.vault, undefined);
  assert.throws(() => parseStore(file({ [hash(1)]: { ...modelEntry(), vault: 'short' } })), /types_store_invalid/);
  assert.throws(() => parseStore(file({ [hash(1)]: { ...modelEntry(), vault: 7 } })), /types_store_invalid/);
});

test('makeRoom drops only a model answer that droppable vouches for, and refuses rather than drop an override', () => {
  const many = (count: number, make: () => TypeEntry, from = 1): TypeStore => new Map(Array.from({ length: count }, (_, i) => [hash(i + from), make()] as const));
  const small = many(10, () => modelEntry(vaultA));
  assert.equal(makeRoom(small, 5, room), small, 'under both limits nothing is touched');

  const full = new Map([...many(storeCapacity - 10, () => modelEntry(vaultA)), ...many(10, () => entry('security', 'operator'), 10000)]);
  const ours = new Set([hash(1), hash(2)]);
  const made = makeRoom(full, 20, { ...room, droppable: (h, e) => e.vault === vaultA && !ours.has(h) });
  assert.equal(made.size, 12, 'two kept answers and ten overrides');
  assert.ok(made.has(hash(1)) && made.has(hash(10000)) && !made.has(hash(3)));

  // answers made for another vault, and old ones with no vault, are not this vault's to drop
  const mixed = new Map([...many(storeCapacity - 2, () => modelEntry(vaultB)), ...many(2, () => modelEntry(), 20000)]);
  assert.throws(() => makeRoom(mixed, 5, { ...room, droppable: (_h, e) => e.vault === vaultA }), /types_store_full/);
  // no proof of absence at all (an incomplete scan): nothing may be dropped
  assert.throws(() => makeRoom(full, 20, room), /types_store_full/);
  assert.throws(() => makeRoom(many(storeCapacity - 3, () => entry('security', 'operator')), 5, { ...room, droppable: () => true }), /types_store_full/);
});

test('the byte limit holds as well as the entry count: a store the reader would refuse is never published', async () => {
  // 100-character model ids made of control characters escape to 600 bytes each in JSON
  const heavy: TypeEntry = { category: 'security', source: 'operator', model: '\u0001'.repeat(100), at: 1 };
  const per = storeBytes(new Map([[hash(1), heavy]])) - storeBytes(new Map());
  const count = Math.ceil(maxStoreBytes / per) + 5;
  const store: TypeStore = new Map(Array.from({ length: count }, (_, i) => [hash(i + 1), heavy] as const));
  assert.ok(count < storeCapacity);
  assert.ok(storeBytes(store) > maxStoreBytes, 'over the byte limit though far under the entry limit');
  await inDir(async (dir) => {
    await assert.rejects(writeStore(dir, store), /types_store_full/);
    await assert.rejects(fs.stat(typesPath(dir)), 'nothing was written');
  });
  // a store just under the limit is accepted and read back, and then room is refused by bytes, not count
  let fit = Math.floor((maxStoreBytes - 500) / per);
  while (storeBytes(new Map(Array.from({ length: fit }, (_, i) => [hash(i + 1), heavy] as const))) > maxStoreBytes - 500) fit -= 1;
  const under: TypeStore = new Map(Array.from({ length: fit }, (_, i) => [hash(i + 1), heavy] as const));
  assert.ok(storeBytes(under) <= maxStoreBytes - 500 && maxStoreBytes - storeBytes(under) < 2 * per);
  await inDir(async (dir) => {
    assert.equal(await writeStore(dir, under), true);
    assert.equal((await readStore(dir)).size, fit);
    await assert.rejects(saveModelAnswers(dir, new Map(Array.from({ length: 20 }, (_, i) => [hash(i + 5000), 'security'] as const)), 'claude:haiku', vaultA, null), /types_store_full/);
    assert.equal((await readStore(dir)).size, fit, 'and the file is as it was');
  });
});

test('worstEntryBytes is never less than a real entry takes', () => {
  for (const category of [...categoryIds, 'unclassified']) {
    const one: TypeStore = new Map([['f'.repeat(32), { category, source: 'model', model: 'claude:haiku', at: Date.now(), vault: 'f'.repeat(16) }]]);
    assert.ok(worstEntryBytes('claude:haiku') >= storeBytes(one) - storeBytes(new Map()), category);
  }
});

test('a scan only claims to be complete when every entry was accounted for', async () => {
  const skills = { ok: skill('ok', 'Does a thing') };
  const { vault, root, done } = await vaultOf(skills, async () => new Map());
  try {
    assert.equal(vault.scanComplete(), true);
    // plainly not skills: a file, a folder with no SKILL.md, a dot folder
    await fs.writeFile(path.join(root, 'README.md'), 'hi');
    await fs.mkdir(path.join(root, 'just-notes'));
    await fs.mkdir(path.join(root, '.git'));
    await vault.refresh(true);
    assert.equal(vault.scanComplete(), true, 'things that are plainly not skills do not make the scan incomplete');
    assert.equal(vault.count(), 1);

    // a SKILL.md that is there but cannot be read
    await fs.mkdir(path.join(root, 'locked'));
    await fs.writeFile(path.join(root, 'locked', 'SKILL.md'), skill('locked', 'x'));
    await fs.chmod(path.join(root, 'locked', 'SKILL.md'), 0o000);
    await vault.refresh(true);
    assert.equal(vault.scanComplete(), false, 'an unreadable skill: the scan proves nothing about what is absent');
    await fs.chmod(path.join(root, 'locked', 'SKILL.md'), 0o644);
    await vault.refresh(true);
    assert.equal(vault.scanComplete(), true, 'and it recovers once the skill can be read');

    // a skill too large to be served
    await fs.mkdir(path.join(root, 'huge'));
    await fs.writeFile(path.join(root, 'huge', 'SKILL.md'), `---\nname: huge\ndescription: x\n---\n${'x'.repeat(1024 * 1024 + 10)}`);
    await vault.refresh(true);
    assert.equal(vault.scanComplete(), false);
    await fs.rm(path.join(root, 'huge'), { recursive: true });

    // a dangling symlink, whose target cannot be told apart from a failed read
    await fs.symlink(path.join(root, 'nowhere'), path.join(root, 'dangling'));
    await vault.refresh(true);
    assert.equal(vault.scanComplete(), false);
  } finally {
    await done();
  }
  const missing = new OwnerVault(path.join(os.tmpdir(), 'no-such-vault-folder-xyz'));
  await missing.refresh(true);
  assert.equal(missing.scanComplete(), false, 'a vault that cannot be listed is not an empty vault');
});

test('saving drops stale answers only for the vault they were made for, and only when the caller can prove they are gone', async () => {
  await inDir(async (dir) => {
    const stale = (vault: string | undefined, from: number) => Array.from({ length: storeCapacity - 4 }, (_, i) => [hash(i + from), modelEntry(vault)] as const);
    const answers = new Map(Array.from({ length: 10 }, (_, i) => [hash(i + 9000), 'security'] as const));
    const gone = { vault: vaultA, absent: () => true };

    for (const vault of [vaultB, undefined]) {
      await writeStore(dir, new Map(stale(vault, 1)));
      const before = await fs.readFile(typesPath(dir), 'utf8');
      await assert.rejects(saveModelAnswers(dir, answers, 'claude:haiku', vaultA, gone), /types_store_full/, `answers for ${vault ?? 'no recorded vault'} are not this vault's`);
      assert.equal(await fs.readFile(typesPath(dir), 'utf8'), before);
    }

    await writeStore(dir, new Map(stale(vaultA, 1)));
    await assert.rejects(saveModelAnswers(dir, answers, 'claude:haiku', vaultA, null), /types_store_full/, 'no proof of absence: nothing dropped');
    const kept = hash(1);
    const next = await saveModelAnswers(dir, answers, 'claude:haiku', vaultA, { vault: vaultA, absent: (h) => h !== kept });
    assert.equal(next.size, 11, 'the one answer still in use and the ten new ones');
    assert.ok(next.has(kept));
  });
});
