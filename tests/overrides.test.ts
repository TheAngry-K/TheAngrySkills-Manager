import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { maxSkillNameChars } from '../src/vault/skill-name.js';
import { OwnerVault } from '../src/vault/skills.js';
import { overrideKey, parseStore, readStore, saveOperatorOverrides, serialize, storeCapacity, typesPath, typesSchema, writeStore, type TypeEntry, type TypeStore } from '../src/vault/type-store.js';
import { callTool, cli, startDaemon } from './fixtures/gateway.js';

const hash = (n: number) => n.toString(16).padStart(32, '0');
const operator = (category: string): TypeEntry => ({ category, source: 'operator', model: null, at: 1 });
const model = (category: string): TypeEntry => ({ category, source: 'model', model: 'claude:haiku', at: 1 });
const file = (entries: unknown) => JSON.stringify({ schema_version: typesSchema, entries });

test('a store key is a content hash, or folder:<name> for an operator override and nothing else', () => {
  const parsed = parseStore(file({ [overrideKey('gstack-thing')]: operator('security'), [hash(1)]: model('docs-writing') }));
  assert.deepEqual([...parsed.keys()].sort(), ['folder:gstack-thing', hash(1)].sort());
  assert.deepEqual([...parseStore(serialize(parsed)).entries()].sort(), [...parsed.entries()].sort(), 'and it round-trips');
  for (const key of ['folder:', 'folder:../x', 'folder:a/b', 'folder:a\\b', 'folder:.hidden', 'folder:tab\there', 'folder:nul\u0000x', `folder:${'a'.repeat(maxSkillNameChars + 1)}`, 'FOLDER:x', 'x'.repeat(32), `${hash(1)}0`]) {
    assert.throws(() => parseStore(file({ [key]: operator('security') })), /types_store_invalid/, JSON.stringify(key));
  }
  // any folder the vault can serve: spaces, accents, other scripts
  for (const folder of ['café', 'espresso bar', '技能', 'a'.repeat(maxSkillNameChars), 'x.y_z-1', 'Ünï']) assert.equal(parseStore(file({ [overrideKey(folder)]: operator('security') })).size, 1, folder);
  assert.throws(() => parseStore(file({ [overrideKey('x')]: model('security') })), /types_store_invalid/, 'only the operator names a folder');
  assert.equal(parseStore(file({ [hash(2)]: operator('security') })).size, 1, 'a hash-keyed operator entry still reads');
});

async function inDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'overrides-'));
  await fs.chmod(dir, 0o700);
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('saving overrides merges into what is on disk, clears by key, and never drops anything to make room', async () => {
  await inDir(async (dir) => {
    await writeStore(dir, new Map([[hash(1), model('docs-writing')], [overrideKey('keep'), operator('security')]]));
    const set = await saveOperatorOverrides(dir, new Map([[overrideKey('alpha'), 'frontend-design'], [overrideKey('keep'), 'planning-specs']]));
    assert.deepEqual([...set.keys()].sort(), [overrideKey('alpha'), overrideKey('keep'), hash(1)].sort());
    assert.equal(set.get(overrideKey('keep'))!.category, 'planning-specs', 'replaced');
    assert.equal(set.get(hash(1))!.source, 'model', 'a model answer next to it is untouched');
    const cleared = await saveOperatorOverrides(dir, new Map([[overrideKey('alpha'), null], [overrideKey('never-there'), null]]));
    assert.ok(!cleared.has(overrideKey('alpha')));
    assert.deepEqual([...(await readStore(dir)).keys()].sort(), [overrideKey('keep'), hash(1)].sort());
    await assert.rejects(saveOperatorOverrides(dir, new Map([[hash(9), 'security']])), /types_store_invalid/, 'a hash key is not an override');
  });
});

test('a full store refuses another override rather than discard anything', async () => {
  await inDir(async (dir) => {
    const full: TypeStore = new Map(Array.from({ length: storeCapacity }, (_, i) => [hash(i + 1), model('security')] as const));
    await writeStore(dir, full);
    const before = await fs.readFile(typesPath(dir), 'utf8');
    await assert.rejects(saveOperatorOverrides(dir, new Map([[overrideKey('one-more'), 'security']])), /types_store_full/);
    assert.equal(await fs.readFile(typesPath(dir), 'utf8'), before);
    await saveOperatorOverrides(dir, new Map([[overrideKey('x'), null]])); // clearing nothing at the limit is fine
  });
});

const skill = (name: string, description: string, type?: string) => `---\nname: ${name}\ndescription: ${description}\n${type ? `metadata:\n  type: ${type}\n` : ''}---\nbody of ${name}\n`;

async function vaultOf(skills: Record<string, string>, types: () => Promise<TypeStore>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'override-vault-'));
  for (const [name, text] of Object.entries(skills)) {
    await fs.mkdir(path.join(root, name));
    await fs.writeFile(path.join(root, name, 'SKILL.md'), text);
  }
  const vault = new OwnerVault(root, types);
  await vault.refresh(true);
  return { vault, root, done: () => fs.rm(root, { recursive: true, force: true }) };
}
const categoryOf = (vault: OwnerVault, name: string) => vault.skillsForClassification().find((s) => s.name === name)!.category;

test('an override beats what the skill declares, a rule, and a model; it keeps working after the skill is updated', async () => {
  const skills = {
    'gstack-declared': skill('declared', 'Something', 'security'),
    'gstack-ruled': skill('code-review', 'Use when reviewing a branch'),
    'gstack-modelled': skill('modelled', 'Does another thing'),
    plain: skill('plain', 'Does a thing'),
  };
  const probe = await vaultOf(skills, async () => new Map());
  const hashOf = (name: string) => probe.vault.skillsForClassification().find((s) => s.name === name)!.hash;
  const store: TypeStore = new Map([
    [overrideKey('gstack-declared'), operator('docs-writing')],
    [overrideKey('gstack-ruled'), operator('planning-specs')],
    [overrideKey('gstack-modelled'), operator('unclassified')],
    [hashOf('modelled'), model('frontend-design')],
    [overrideKey('gone-from-the-vault'), operator('security')],
  ]);
  await probe.done();
  const { vault, root, done } = await vaultOf(skills, async () => store);
  try {
    assert.deepEqual(categoryOf(vault, 'declared'), { category: 'docs-writing', source: 'operator', confidence: 1 });
    assert.deepEqual(categoryOf(vault, 'code-review'), { category: 'planning-specs', source: 'operator', confidence: 1 });
    assert.deepEqual(categoryOf(vault, 'modelled'), { category: 'unclassified', source: 'operator', confidence: 1 }, 'the operator can say "unclassified" over a model answer');
    assert.equal(categoryOf(vault, 'plain').source, 'none', 'a skill with no override is as before');
    assert.equal(vault.count(), 4, 'an override for a folder that is not there does nothing');

    // the skill is updated: its text, and so its hash, changes; the override is still in force
    await fs.writeFile(path.join(root, 'gstack-ruled', 'SKILL.md'), skill('code-review', 'Use when reviewing a branch') + 'a whole new paragraph\n');
    await vault.refresh(true);
    assert.equal(categoryOf(vault, 'code-review').category, 'planning-specs');
  } finally {
    await done();
  }
});

test('an override placed on an alias folder reaches the skill, and the real folder still stands for it', async () => {
  const { vault, root, done } = await vaultOf({ 'real-skill': skill('real-skill', 'Does a thing') }, async () => new Map([[overrideKey('zz-alias'), operator('security')]]));
  try {
    await fs.symlink(path.join(root, 'real-skill'), path.join(root, 'zz-alias'));
    await fs.symlink(path.join(root, 'real-skill'), path.join(root, 'aa-alias'));
    await vault.refresh(true);
    const rows = vault.all();
    assert.equal(rows.length, 1, 'three folders, one skill');
    assert.equal(rows[0]!.folder, 'real-skill', 'the skill keeps its own folder, so its name still matches it');
    assert.deepEqual(rows[0]!.category, { category: 'security', source: 'operator', confidence: 1 });
  } finally {
    await done();
  }
});

async function withEnv(unclassified: number, run: (env: { base: string; vault: string; gateway: string }) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'types-cmd-')));
  const env = { base, vault: path.join(base, 'vault'), gateway: path.join(base, 'gateway') };
  await fs.mkdir(env.vault);
  const add = async (folder: string, name: string, description = 'Does a thing') => {
    await fs.mkdir(path.join(env.vault, folder));
    await fs.writeFile(path.join(env.vault, folder, 'SKILL.md'), skill(name, `${description} ${name}`));
  };
  for (let i = 0; i < unclassified; i += 1) await add(`mystery-${i}`, `mystery-${i}`);
  await add('gstack-render-thing', 'render-thing');
  await add('twin-a', 'twin');
  await add('twin-b', 'twin');
  try {
    await run(env);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}
const types = (env: { vault: string; gateway: string }, action: string, skills: string[] = [], extra: string[] = []) =>
  cli(['types', '--action', action, '--gateway-dir', env.gateway, '--vault-root', env.vault, ...(skills.length ? ['--skill', skills.join(',')] : []), ...extra]);
const reasons = (body: { decisions: Array<{ name: string; change: string | null; reason: string | null }> }) => Object.fromEntries(body.decisions.map((d) => [d.name, d.change ?? d.reason]));
const storeOf = async (env: { gateway: string }) => JSON.parse(await fs.readFile(path.join(env.gateway, 'types.json'), 'utf8')).entries as Record<string, { category: string; source: string; model: string | null; at: number }>;

test('set: many skills in one call, previewed first, by folder or by the skill\'s own name', async () => {
  await withEnv(5, async (env) => {
    const preview = types(env, 'set', ['mystery-0', 'mystery-1', 'render-thing'], ['--category', 'security']);
    assert.equal(preview.exit, 0);
    assert.equal(preview.body.status, 'preview');
    assert.equal(preview.body.would_change, 3);
    await assert.rejects(fs.stat(env.gateway), 'a preview writes nothing, not even the gateway folder');

    const done = types(env, 'set', ['mystery-0', 'mystery-1', 'render-thing'], ['--category', 'security', '--apply']);
    assert.equal(done.exit, 0, JSON.stringify(done.body));
    assert.equal(done.body.applied, 3);
    assert.deepEqual((await storeOf(env)), {
      'folder:mystery-0': { category: 'security', source: 'operator', model: null, at: (await storeOf(env))['folder:mystery-0']!.at },
      'folder:mystery-1': { category: 'security', source: 'operator', model: null, at: (await storeOf(env))['folder:mystery-1']!.at },
      'folder:gstack-render-thing': { category: 'security', source: 'operator', model: null, at: (await storeOf(env))['folder:gstack-render-thing']!.at },
    });
    assert.equal(done.body.decisions.find((d: { requested?: string }) => d.requested === 'render-thing').name, 'gstack-render-thing', 'it says which folder it meant');
    assert.equal((await fs.stat(path.join(env.gateway, 'types.json'))).mode & 0o777, 0o600);
  });
});

test('set refuses what it must, says why, and still does the rest', async () => {
  await withEnv(3, async (env) => {
    assert.equal(types(env, 'set', ['mystery-0'], ['--category', 'security', '--apply']).exit, 0);
    const { exit, body } = types(env, 'set', ['mystery-0', 'mystery-1', 'nope', 'twin', '../escape', '.hidden'], ['--category', 'security', '--apply']);
    assert.equal(exit, 0, JSON.stringify(body));
    assert.equal(body.reason, 'applied_partially');
    assert.deepEqual(reasons(body), { 'mystery-0': 'already_set', 'mystery-1': 'set', nope: 'unknown_skill', twin: 'ambiguous_name', '../escape': 'invalid_name', '.hidden': 'invalid_name' });
    assert.equal(body.applied, 1);
    assert.equal(body.refused, 4, 'already_set is not a refusal');
    assert.deepEqual(Object.keys(await storeOf(env)).sort(), ['folder:mystery-0', 'folder:mystery-1']);

    const replace = types(env, 'set', ['mystery-0'], ['--category', 'docs-writing', '--apply']);
    assert.equal(replace.body.decisions[0].reason, 'replaces_override');
    assert.equal((await storeOf(env))['folder:mystery-0']!.category, 'docs-writing');
    // the operator may also say "unclassified"
    assert.equal(types(env, 'set', ['mystery-2'], ['--category', 'unclassified', '--apply']).body.applied, 1);
  });
});

test('the arguments are checked before anything is read or written', async () => {
  await withEnv(1, async (env) => {
    assert.equal(types(env, 'set', ['mystery-0']).body.reason, 'category_required');
    assert.equal(types(env, 'set', ['mystery-0'], ['--category', 'made-up']).body.reason, 'unknown_category');
    assert.ok(types(env, 'set', ['mystery-0'], ['--category', 'made-up']).body.categories.includes('security'));
    assert.equal(types(env, 'set', [], ['--category', 'security']).body.reason, 'skill_names_required');
    assert.equal(types(env, 'clear', ['mystery-0'], ['--category', 'security']).body.reason, 'clear_takes_no_category');
    assert.equal(types(env, 'list', ['mystery-0']).body.reason, 'list_takes_no_names_or_category');
    assert.equal(types(env, 'frobnicate').body.reason, 'unknown_action');
    assert.equal(types(env, 'set', Array.from({ length: 501 }, (_, i) => `s${i}`), ['--category', 'security']).body.reason, 'too_many_names');
    const missing = cli(['types', '--action', 'list', '--gateway-dir', env.gateway, '--vault-root', path.join(env.base, 'nope')]);
    assert.equal(missing.body.reason, 'vault_root_not_a_directory');
    await assert.rejects(fs.stat(env.gateway), 'none of that touched anything');
  });
});

test('clear removes only operator overrides, including one for a skill that has left the vault, and list shows them', async () => {
  await withEnv(3, async (env) => {
    assert.equal(types(env, 'set', ['mystery-0', 'mystery-1', 'mystery-2'], ['--category', 'security', '--apply']).exit, 0);
    const listed = types(env, 'list').body;
    assert.deepEqual(listed.overrides.map((o: { folder: string; category: string; in_vault: boolean }) => [o.folder, o.category, o.in_vault]),
      [['mystery-0', 'security', true], ['mystery-1', 'security', true], ['mystery-2', 'security', true]]);
    await fs.rm(path.join(env.vault, 'mystery-2'), { recursive: true });
    assert.equal(types(env, 'list').body.overrides.find((o: { folder: string }) => o.folder === 'mystery-2').in_vault, false);
    assert.equal(types(env, 'set', ['mystery-2'], ['--category', 'docs-writing']).body.decisions[0].reason, 'unknown_skill', 'setting needs the skill to exist; only clearing may name one that has left');

    const cleared = types(env, 'clear', ['mystery-0', 'mystery-2', 'gstack-render-thing', 'nope'], ['--apply']);
    assert.equal(cleared.exit, 0, JSON.stringify(cleared.body));
    assert.deepEqual(reasons(cleared.body), { 'mystery-0': 'clear', 'mystery-2': 'clear', 'gstack-render-thing': 'no_override', nope: 'unknown_skill' });
    assert.deepEqual(Object.keys(await storeOf(env)), ['folder:mystery-1']);
    assert.equal(types(env, 'clear', ['mystery-1', 'gstack-render-thing'], ['--apply']).body.reason, 'applied');
    assert.equal(types(env, 'clear', ['mystery-1'], ['--apply']).body.reason, 'nothing_changed', 'clearing what is not there is not an error');
  });
});

test('a model answer that sits next to an override is left alone by set and clear', async () => {
  await withEnv(2, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const modelEntry = { category: 'docs-writing', source: 'model', model: 'claude:haiku', at: 1 };
    await fs.writeFile(path.join(env.gateway, 'types.json'), JSON.stringify({ schema_version: typesSchema, entries: { [hash(7)]: modelEntry } }), { mode: 0o600 });
    assert.equal(types(env, 'set', ['mystery-0'], ['--category', 'security', '--apply']).exit, 0);
    assert.equal(types(env, 'clear', ['mystery-0'], ['--apply']).exit, 0);
    assert.deepEqual(await storeOf(env), { [hash(7)]: modelEntry });
  });
});

test('one writer at a time: a held lock refuses before any change, a preview needs none, and it is released afterwards', async () => {
  await withEnv(2, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const lock = path.join(env.gateway, 'types.lock');
    await fs.writeFile(lock, '{"pid":1,"nonce":"classify-is-running"}', { mode: 0o600 });
    const refused = types(env, 'set', ['mystery-0'], ['--category', 'security', '--apply']);
    assert.equal(refused.exit, 1);
    assert.equal(refused.body.reason, 'types_store_locked');
    assert.equal(refused.body.lock, lock);
    await assert.rejects(fs.stat(path.join(env.gateway, 'types.json')));
    assert.equal(types(env, 'set', ['mystery-0'], ['--category', 'security']).body.status, 'preview');
    assert.equal(types(env, 'list').exit, 0);
    assert.equal(await fs.readFile(lock, 'utf8'), '{"pid":1,"nonce":"classify-is-running"}');
    await fs.unlink(lock);
    assert.equal(types(env, 'set', ['mystery-0'], ['--category', 'security', '--apply']).exit, 0);
    await assert.rejects(fs.stat(lock), 'released');
    assert.equal(types(env, 'set', ['nope'], ['--category', 'security', '--apply']).exit, 1);
    await assert.rejects(fs.stat(lock), 'and released after a refused one');
  });
});

test('a store that cannot be read is never overwritten', async () => {
  await withEnv(1, async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const target = path.join(env.gateway, 'types.json');
    for (const [text, mode] of [['{broken', 0o600], ['{"schema_version":"x"}', 0o600], [file({}), 0o644]] as const) {
      await fs.writeFile(target, text, { mode });
      await fs.chmod(target, mode);
      for (const result of [types(env, 'set', ['mystery-0'], ['--category', 'security', '--apply']), types(env, 'list')]) assert.equal(result.body.reason, 'types_store_unreadable', text);
      assert.equal(await fs.readFile(target, 'utf8'), text);
    }
  });
});

test('the classifier never asks the model about a skill the operator has already placed', async () => {
  await withEnv(4, async (env) => {
    const log = path.join(env.base, 'calls.jsonl');
    const bin = path.join(env.base, 'claude');
    await fs.writeFile(bin, `#!${process.execPath}
let input = '';
process.stdin.on('data', (c) => { input += c; }).on('end', () => {
  require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ input }) + '\\n');
  const reply = { c1: 'git-ci-release', c2: 'mobile-native' };
  for (const m of input.matchAll(/"id":"(s\\d+)"/g)) reply[m[1]] = 'docs-writing';
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(reply) }));
});
`, { mode: 0o755 });
    assert.equal(types(env, 'set', ['mystery-0', 'mystery-1'], ['--category', 'security', '--apply']).exit, 0);
    const child = spawnSync(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', 'classify', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--provider-bin', bin, '--apply', '--json'], { encoding: 'utf8' });
    const body = JSON.parse(child.stdout);
    assert.equal(child.status, 0, child.stdout);
    const sent = (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line).input as string).join('\n');
    for (const placed of ['mystery-0', 'mystery-1']) assert.ok(!sent.includes(`"name":"${placed}"`), `${placed} was not sent`);
    for (const open of ['mystery-2', 'mystery-3']) assert.ok(sent.includes(`"name":"${open}"`), `${open} was`);
    const asked = sent.split('\n').filter((line) => line.startsWith('{"id":"s')).length;
    assert.equal(body.to_classify, asked, 'what the plan said it would ask is what it asked');
    assert.ok(asked >= 2 && asked < 4 + 3, 'only the unplaced ones');
    const store = await storeOf(env);
    assert.equal(store['folder:mystery-0']!.source, 'operator', 'and the classifier did not touch the overrides');
  });
});

test('the gateway serves the operator\'s category for a skill, and again after it is cleared', async () => {
  await withEnv(2, async (env) => {
    assert.equal(types(env, 'set', ['mystery-0', 'render-thing'], ['--category', 'security', '--apply']).exit, 0);
    const enrolled = cli(['enroll', '--gateway-dir', env.gateway, '--mode', 'owner-vault', '--host', 'claude', '--vault-root', env.vault]);
    const daemon = await startDaemon(env.gateway);
    try {
      const catalog = async (category: string) => (await callTool(daemon.port, enrolled.body.token, 'catalog', { category })).json.result.structuredContent;
      const security = await catalog('security');
      assert.deepEqual(security.skills.map((s: { name: string; source: string }) => [s.name, s.source]).sort(), [['mystery-0', 'operator'], ['render-thing', 'operator']]);
      assert.equal(types(env, 'clear', ['mystery-0'], ['--apply']).exit, 0);
      await new Promise((resolve) => setTimeout(resolve, 1100)); // the vault rescans at most once a second
      assert.deepEqual((await catalog('security')).skills.map((s: { name: string }) => s.name), ['render-thing']);
    } finally {
      daemon.child.kill('SIGTERM');
      await new Promise((resolve) => daemon.child.once('exit', resolve));
    }
  });
});

test('folders with accents, spaces or other scripts can be named, by the folder or by the skill\'s own name, however the accent is encoded', async () => {
  await withEnv(0, async (env) => {
    const add = async (folder: string, name: string) => {
      await fs.mkdir(path.join(env.vault, folder));
      await fs.writeFile(path.join(env.vault, folder, 'SKILL.md'), skill(name, `Does a thing ${name}`));
    };
    const nfc = 'caf\u00e9';
    const nfd = 'cafe\u0301';
    assert.notEqual(nfc, nfd);
    await add(nfc, 'cafe');
    await add('espresso bar', 'espresso');
    await add('技能', 'jineng');
    await add('brew-folder', 'caf\u00e9 au lait'); // the skill's own name has an accent too

    for (const typed of [nfc, nfd, 'cafe', 'espresso bar', '技能', 'espresso', 'jineng', 'caf\u00e9 au lait', 'cafe\u0301 au lait']) {
      const preview = types(env, 'set', [typed], ['--category', 'security']);
      assert.equal(preview.body.decisions[0].change, 'set', `${JSON.stringify(typed)}: ${JSON.stringify(preview.body.decisions)}`);
    }
    const done = types(env, 'set', [nfd, 'espresso', '技能'], ['--category', 'security', '--apply']);
    assert.equal(done.exit, 0, JSON.stringify(done.body));
    assert.equal(done.body.applied, 3);
    assert.deepEqual(Object.keys(await storeOf(env)).sort(), [`folder:${nfc}`, 'folder:espresso bar', 'folder:技能'].sort(), 'keyed by the folder as it is on disk');
    assert.deepEqual(types(env, 'list').body.overrides.map((o: { folder: string; in_vault: boolean }) => [o.folder, o.in_vault]).sort(), [[nfc, true], ['espresso bar', true], ['技能', true]].sort());
    const byAlias = types(env, 'set', ['cafe\u0301 au lait'], ['--category', 'security', '--apply']);
    assert.equal(byAlias.body.decisions[0].name, 'brew-folder', 'a skill\'s own name matches however its accent is encoded');
    assert.equal(types(env, 'clear', ['brew-folder'], ['--apply']).body.applied, 1);

    const vault = new OwnerVault(env.vault, () => readStore(env.gateway));
    await vault.refresh(true);
    for (const name of ['cafe', 'espresso', 'jineng']) assert.deepEqual(categoryOf(vault, name), { category: 'security', source: 'operator', confidence: 1 }, name);
    assert.equal(types(env, 'clear', [nfd], ['--apply']).body.applied, 1);

  });
});

test('pins work on the same folders', async () => {
  await withEnv(0, async (env) => {
    const skills = path.join(env.base, 'home', '.claude', 'skills');
    await fs.mkdir(skills, { recursive: true });
    for (const folder of ['caf\u00e9', 'espresso bar']) {
      await fs.mkdir(path.join(env.vault, folder));
      await fs.writeFile(path.join(env.vault, folder, 'SKILL.md'), skill(folder, 'x'));
    }
    const pin = (action: string, names: string[]) => cli(['pins', '--action', action, '--harness', 'claude', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--skills-dir', skills, ...(names.length ? ['--skill', names.join(',')] : []), '--apply']);
    const pinned = pin('pin', ['cafe\u0301', 'espresso bar']);
    assert.equal(pinned.exit, 0, JSON.stringify(pinned.body));
    assert.equal(pinned.body.applied, 2);
    assert.deepEqual((await fs.readdir(skills)).sort(), ['caf\u00e9', 'espresso bar'].sort());
    assert.equal(pin('unpin', ['caf\u00e9', 'espresso bar']).body.applied, 2);
    assert.equal(pin('undo', []).body.applied, 2, 'and the undo of that unpin puts them back');
    assert.deepEqual((await fs.readdir(skills)).sort(), ['caf\u00e9', 'espresso bar'].sort());
  });
});

test('two folders that lead to one skill do not let the alias discard the operator\'s choice', async () => {
  await withEnv(0, async (env) => {
    const add = async (folder: string) => {
      await fs.mkdir(path.join(env.vault, folder));
      await fs.writeFile(path.join(env.vault, folder, 'SKILL.md'), skill(folder, 'Does a thing'));
    };
    const baseline = cli(['classify', '--gateway-dir', env.gateway, '--vault-root', env.vault]).body.to_classify; // the helper's own skills
    await add('alpha');
    await fs.symlink('alpha', path.join(env.vault, 'zulu'));        // an alias that sorts AFTER the real folder
    await add('target-real');
    await fs.symlink('target-real', path.join(env.vault, 'aaa-alias')); // an alias that sorts BEFORE it
    const served = async (name: string) => {
      const vault = new OwnerVault(env.vault, () => readStore(env.gateway).catch(() => new Map()));
      await vault.refresh(true);
      return { count: vault.count(), category: categoryOf(vault, name) };
    };
    const preview = () => cli(['classify', '--gateway-dir', env.gateway, '--vault-root', env.vault]).body.to_classify;
    assert.equal(preview(), baseline + 2, 'two skills, each reachable by two names, none placed yet');

    assert.equal(types(env, 'set', ['alpha', 'target-real'], ['--category', 'security', '--apply']).exit, 0);
    assert.deepEqual(await served('alpha'), { count: 3 + 2, category: { category: 'security', source: 'operator', confidence: 1 } }, 'the alias after it did not discard the override');
    assert.deepEqual((await served('target-real')).category.source, 'operator', 'and an alias before it did not either');
    assert.equal(preview(), baseline, 'so the classifier has nothing more to ask about than before they existed');

    // an override made for the alias folder places the skill too
    assert.equal(types(env, 'clear', ['alpha', 'target-real'], ['--apply']).exit, 0);
    assert.equal(types(env, 'set', ['zulu'], ['--category', 'docs-writing', '--apply']).exit, 0);
    assert.equal((await served('alpha')).category.category, 'docs-writing');
    // two different overrides: the first folder by name keeps the skill
    assert.equal(types(env, 'set', ['alpha'], ['--category', 'planning-specs', '--apply']).exit, 0);
    assert.equal((await served('alpha')).category.category, 'planning-specs');
  });
});
