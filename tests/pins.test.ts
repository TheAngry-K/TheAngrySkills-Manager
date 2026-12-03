import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyLedger, readLedger, serializeLedger, writeLedger as saveLedger } from '../src/pins/ledger.js';
import { cli } from './fixtures/gateway.js';

type Env = { base: string; vault: string; skills: string; gateway: string; outside: string };

const names = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `skill-${i + from}`);

async function withEnv(run: (env: Env) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pins-')));
  const env: Env = { base, vault: path.join(base, 'home', '.agents', 'skills'), skills: path.join(base, 'home', '.claude', 'skills'), gateway: path.join(base, 'gateway'), outside: path.join(base, 'outside') };
  await fs.mkdir(env.vault, { recursive: true });
  await fs.mkdir(env.skills, { recursive: true });
  await fs.mkdir(env.outside);
  for (const name of [...names(30), 'native-one', 'foreign-one']) {
    await fs.mkdir(path.join(env.vault, name));
    await fs.writeFile(path.join(env.vault, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\nbody ${name}\n`);
  }
  await fs.mkdir(path.join(env.vault, 'notes')); // a vault folder that is not a skill
  // a native skill the operator keeps in the harness folder itself, a link that points somewhere else, and two links into the vault made by hand
  await fs.mkdir(path.join(env.skills, 'native-one'));
  await fs.writeFile(path.join(env.skills, 'native-one', 'SKILL.md'), 'native, not ours\n');
  await fs.symlink(path.join(env.outside, 'elsewhere'), path.join(env.skills, 'foreign-one'));
  for (const name of ['skill-0', 'skill-1']) await fs.symlink(path.relative(env.skills, path.join(env.vault, name)), path.join(env.skills, name));
  try {
    await run(env);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

const pins = (env: Env, action: string, skills: string[] = [], extra: string[] = []) => cli([
  'pins', '--action', action, '--harness', 'claude', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--skills-dir', env.skills,
  ...(skills.length ? ['--skill', skills.join(',')] : []), ...extra,
]);
const apply = (env: Env, action: string, skills: string[] = []) => pins(env, action, skills, ['--apply']);
const ledgerFile = (env: Env, harness = 'claude') => path.join(env.gateway, 'pins', `${harness}.json`);
const ledger = async (env: Env) => JSON.parse(await fs.readFile(ledgerFile(env), 'utf8'));
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
const linkTextOf = (env: Env, name: string) => path.relative(env.skills, path.join(env.vault, name));
const reasons = (body: { decisions: Array<{ name: string; change: string | null; reason: string | null }> }) => Object.fromEntries(body.decisions.map((d) => [d.name, d.change ?? d.reason]));

/** Everything in the skills folder that is not a link the app made, with its content, so "untouched" is a comparison and not a hope. */
async function snapshot(dir: string, only: string[]) {
  const out: Record<string, string> = {};
  for (const name of only) {
    const file = path.join(dir, name);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat) out[name] = 'missing';
    else if (stat.isSymbolicLink()) out[name] = `link:${await fs.readlink(file)}`;
    else if (stat.isDirectory()) out[name] = `dir:${createHash('sha256').update(JSON.stringify(await fs.readdir(file))).digest('hex')}:${stat.ino}`;
    else out[name] = `file:${stat.ino}`;
  }
  return out;
}
const natives = ['native-one', 'foreign-one'];

test('list tells pinned, linked-but-unmanaged, native and not-linked apart, and writes nothing', async () => {
  await withEnv(async (env) => {
    const { exit, body } = pins(env, 'list');
    assert.equal(exit, 0);
    assert.equal(body.reason, 'pins_listed');
    assert.deepEqual(body.pinned, []);
    assert.deepEqual(body.linked_unmanaged, ['skill-0', 'skill-1']);
    assert.deepEqual(body.native, ['foreign-one', 'native-one']);
    assert.equal(body.vault_not_pinned, 28, '30 skills, 2 linked, and the two natives are accounted for as native');
    assert.equal(body.interrupted, false);
    await assert.rejects(fs.stat(env.gateway), 'listing creates nothing, not even the gateway folder');
  });
});

test('adopt records the links already there as managed and changes nothing on disk', async () => {
  await withEnv(async (env) => {
    const before = await snapshot(env.skills, ['skill-0', 'skill-1', ...natives]);
    const preview = pins(env, 'adopt');
    assert.equal(preview.body.status, 'preview');
    assert.equal(preview.body.would_change, 2);
    await assert.rejects(fs.stat(env.gateway), 'a preview writes nothing');

    const done = apply(env, 'adopt');
    assert.equal(done.exit, 0, JSON.stringify(done.body));
    assert.equal(done.body.applied, 2);
    assert.deepEqual(await snapshot(env.skills, ['skill-0', 'skill-1', ...natives]), before, 'the folder is exactly as it was');
    assert.deepEqual(Object.keys((await ledger(env)).links).sort(), ['skill-0', 'skill-1']);
    assert.equal((await fs.stat(ledgerFile(env))).mode & 0o777, 0o600);
    assert.deepEqual(pins(env, 'list').body.pinned, ['skill-0', 'skill-1']);
    assert.equal(apply(env, 'adopt').body.reason, 'nothing_changed', 'adopting again finds nothing new');
  });
});

test('pin: a batch of ten in one call, previewed first, as relative links into the vault', async () => {
  await withEnv(async (env) => {
    const batch = names(10, 2);
    const preview = pins(env, 'pin', batch);
    assert.equal(preview.body.status, 'preview');
    assert.equal(preview.body.would_change, 10);
    for (const name of batch) assert.equal(await exists(path.join(env.skills, name)), false, 'a preview creates nothing');
    await assert.rejects(fs.stat(env.gateway));

    const done = apply(env, 'pin', batch);
    assert.equal(done.exit, 0, JSON.stringify(done.body));
    assert.equal(done.body.applied, 10);
    for (const name of batch) {
      assert.equal(await fs.readlink(path.join(env.skills, name)), linkTextOf(env, name));
      assert.ok(!path.isAbsolute(await fs.readlink(path.join(env.skills, name))));
      assert.equal(await fs.realpath(path.join(env.skills, name)), path.join(env.vault, name));
    }
    const saved = await ledger(env);
    assert.equal(saved.journal.length, 1, 'one call, one journal entry');
    assert.equal(saved.journal[0].changes.length, 10);
    assert.equal(saved.journal[0].state, 'done');
    assert.equal(pins(env, 'list').body.pinned.length, 10);
  });
});

test('pin refuses what it must, says why, and still does the rest of the batch', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-5']).exit, 0);
    const before = await snapshot(env.skills, natives);
    const { exit, body } = apply(env, 'pin', ['skill-6', 'nope', '../escape', 'a/b', '.hidden', 'native-one', 'foreign-one', 'skill-5', 'skill-0', 'notes', 'skill-6']);
    assert.equal(exit, 0, JSON.stringify(body));
    assert.equal(body.reason, 'applied_partially');
    assert.deepEqual(reasons(body), {
      'skill-6': 'create', nope: 'unknown_skill', '../escape': 'invalid_name', 'a/b': 'invalid_name', '.hidden': 'invalid_name',
      'native-one': 'name_taken_by_native', 'foreign-one': 'name_taken_by_native', 'skill-5': 'already_pinned', 'skill-0': 'adopt', notes: 'unknown_skill',
    });
    assert.equal(body.applied, 2, 'skill-6 created, skill-0 adopted; a repeated name counts once');
    assert.equal(body.refused, 8, 'every refusal is counted, and the repeated name is not one of them');
    assert.deepEqual(await snapshot(env.skills, natives), before, 'native entries are untouched');
    assert.equal(await exists(path.join(env.skills, '..', 'escape')), false);
    assert.equal((await ledger(env)).links['skill-0'].adopted, true);
  });
});

test('a vault skill that is itself a symlink is linked by its vault path, not its target', async () => {
  await withEnv(async (env) => {
    await fs.mkdir(path.join(env.outside, 'real-skill'));
    await fs.writeFile(path.join(env.outside, 'real-skill', 'SKILL.md'), '---\nname: linked-skill\ndescription: x\n---\n');
    await fs.symlink(path.join(env.outside, 'real-skill'), path.join(env.vault, 'linked-skill'));
    assert.equal(apply(env, 'pin', ['linked-skill']).exit, 0);
    assert.equal(await fs.readlink(path.join(env.skills, 'linked-skill')), linkTextOf(env, 'linked-skill'));
    assert.equal(await fs.realpath(path.join(env.skills, 'linked-skill')), path.join(env.outside, 'real-skill'));
  });
});

test('unpin removes only a link the app manages and only while it is still exactly that link', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', names(6, 2)).exit, 0);
    const before = await snapshot(env.skills, [...natives, 'skill-1']);

    // retargeted by someone else, replaced by a real folder, and gone already
    await fs.unlink(path.join(env.skills, 'skill-3'));
    await fs.symlink(path.join(env.outside, 'elsewhere'), path.join(env.skills, 'skill-3'));
    await fs.unlink(path.join(env.skills, 'skill-4'));
    await fs.mkdir(path.join(env.skills, 'skill-4'));
    await fs.writeFile(path.join(env.skills, 'skill-4', 'mine.txt'), 'precious');
    await fs.unlink(path.join(env.skills, 'skill-5'));
    // a link to the same vault folder but written differently (absolute): equivalent, but not the link that was recorded
    await fs.unlink(path.join(env.skills, 'skill-6'));
    await fs.symlink(path.join(env.vault, 'skill-6'), path.join(env.skills, 'skill-6'));

    const { exit, body } = apply(env, 'unpin', ['skill-2', 'skill-3', 'skill-4', 'skill-5', 'skill-6', 'skill-1', 'native-one', 'foreign-one', 'nope']);
    assert.equal(exit, 0, JSON.stringify(body));
    assert.deepEqual(reasons(body), {
      'skill-2': 'remove', 'skill-3': 'changed_since_pinned', 'skill-4': 'changed_since_pinned', 'skill-5': 'forget', 'skill-6': 'changed_since_pinned',
      'skill-1': 'not_managed', 'native-one': 'not_managed', 'foreign-one': 'not_managed', nope: 'not_managed',
    });
    assert.equal(await exists(path.join(env.skills, 'skill-2')), false, 'the managed link is gone');
    assert.equal(await fs.readlink(path.join(env.skills, 'skill-3')), path.join(env.outside, 'elsewhere'), 'the retargeted link is left alone');
    assert.equal(await fs.readFile(path.join(env.skills, 'skill-4', 'mine.txt'), 'utf8'), 'precious', 'a real folder is never removed');
    assert.equal(await fs.readlink(path.join(env.skills, 'skill-6')), path.join(env.vault, 'skill-6'), 'a link that is not the recorded one is not removed');
    assert.deepEqual(await snapshot(env.skills, [...natives, 'skill-1']), before, 'natives and an unmanaged link are untouched');
    const links = (await ledger(env)).links;
    assert.equal(links['skill-2'], undefined);
    assert.equal(links['skill-5'], undefined, 'a link that was already gone is dropped from the ledger');
    assert.ok(links['skill-3'] && links['skill-4'], 'refused ones stay recorded');
  });
});

test('undo reverses the last change exactly, and repeating it keeps going further back', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', names(4, 2)).exit, 0);              // 1: pin skill-2..5
    assert.equal(apply(env, 'unpin', ['skill-2', 'skill-3']).exit, 0); // 2: unpin two
    assert.equal(await exists(path.join(env.skills, 'skill-2')), false);

    const preview = pins(env, 'undo');
    assert.equal(preview.body.status, 'preview');
    assert.equal(preview.body.would_change, 2);
    assert.equal(await exists(path.join(env.skills, 'skill-2')), false, 'a preview does nothing');

    const first = apply(env, 'undo'); // undoes 2
    assert.equal(first.exit, 0, JSON.stringify(first.body));
    assert.equal(await fs.readlink(path.join(env.skills, 'skill-2')), linkTextOf(env, 'skill-2'), 'the unpinned link is back, as it was');
    assert.equal(await fs.readlink(path.join(env.skills, 'skill-3')), linkTextOf(env, 'skill-3'));

    const second = apply(env, 'undo'); // goes back to 1, it does not redo 2
    assert.equal(second.body.applied, 4);
    for (const name of names(4, 2)) assert.equal(await exists(path.join(env.skills, name)), false);

    assert.equal(apply(env, 'undo').body.reason, 'nothing_to_undo');
  });
});

test('undo of a pin removes exactly the links that pin made, and leaves everything else', async () => {
  await withEnv(async (env) => {
    const before = await snapshot(env.skills, ['skill-0', 'skill-1', ...natives]);
    assert.equal(apply(env, 'pin', names(5, 2)).exit, 0);
    const done = apply(env, 'undo');
    assert.equal(done.exit, 0, JSON.stringify(done.body));
    assert.equal(done.body.applied, 5);
    for (const name of names(5, 2)) assert.equal(await exists(path.join(env.skills, name)), false);
    assert.deepEqual(await snapshot(env.skills, ['skill-0', 'skill-1', ...natives]), before);
    assert.equal(apply(env, 'undo').body.reason, 'nothing_to_undo', 'nothing is left to undo');
    assert.deepEqual((await ledger(env)).journal.map((e: { action: string; state: string }) => `${e.action}:${e.state}`), ['pin:undone', 'undo:done']);
  });
});

test('undo of adopt only forgets: the links stay where they are', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'adopt').exit, 0);
    const done = apply(env, 'undo');
    assert.equal(done.body.applied, 2);
    assert.equal(await fs.readlink(path.join(env.skills, 'skill-0')), linkTextOf(env, 'skill-0'), 'the link itself was never ours to remove');
    assert.deepEqual(pins(env, 'list').body.linked_unmanaged, ['skill-0', 'skill-1']);
  });
});

test('undo refuses what has drifted since, undoes the rest, and keeps what it could not do for another try', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', names(3, 2)).exit, 0);
    await fs.unlink(path.join(env.skills, 'skill-3'));
    await fs.mkdir(path.join(env.skills, 'skill-3'));
    await fs.writeFile(path.join(env.skills, 'skill-3', 'new.txt'), 'created later');
    const done = apply(env, 'undo');
    assert.equal(done.body.reason, 'applied_partially');
    assert.equal(done.body.applied, 2);
    assert.equal(reasons(done.body)['skill-3'], 'changed_since_pinned');
    assert.equal(await fs.readFile(path.join(env.skills, 'skill-3', 'new.txt'), 'utf8'), 'created later');
    const entry = (await ledger(env)).journal.find((e: { action: string; state: string }) => e.action === 'pin');
    assert.equal(entry.state, 'done', 'not fully undone');
    assert.deepEqual(entry.changes.map((c: { name: string }) => c.name), ['skill-3']);
  });
});

test('the folders are checked before anything: symlinked, missing, relative, overlapping, unknown harness', async () => {
  await withEnv(async (env) => {
    const link = path.join(env.base, 'skills-link');
    await fs.symlink(env.skills, link);
    const flags = (skills: string, vault = env.vault) => ['pins', '--action', 'list', '--harness', 'claude', '--gateway-dir', env.gateway, '--vault-root', vault, '--skills-dir', skills];
    assert.equal(cli(flags(link)).body.reason, 'skills_dir_untrusted');
    assert.equal(cli(flags(path.join(env.base, 'missing'))).body.reason, 'skills_dir_missing');
    assert.equal(cli(flags('relative/skills')).body.reason, 'skills_dir_invalid');
    assert.equal(cli(flags(env.vault)).body.reason, 'folders_overlap', 'the harness folder is the vault');
    assert.equal(cli(flags(env.skills, path.join(env.skills, '..'))).body.reason, 'folders_overlap', 'the vault contains the harness folder');
    assert.equal(cli(flags(env.skills, path.join(env.base, 'nope'))).body.reason, 'vault_root_not_a_directory');
    const unknown = cli(['pins', '--action', 'list', '--harness', 'mystery', '--gateway-dir', env.gateway, '--vault-root', env.vault]);
    assert.equal(unknown.body.reason, 'skills_dir_required');
    assert.ok(unknown.body.known_harnesses.includes('claude'));
    assert.equal(cli(['pins', '--action', 'list', '--harness', 'Bad Name', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--skills-dir', env.skills]).body.reason, 'harness_invalid');
    assert.equal(pins(env, 'frobnicate').body.reason, 'unknown_action');
    assert.equal(pins(env, 'pin').body.reason, 'skill_names_required');
    assert.equal(pins(env, 'adopt', ['skill-3']).body.reason, 'skill_names_not_used');
    assert.equal(pins(env, 'pin', names(501)).body.reason, 'too_many_names');
    await assert.rejects(fs.stat(env.gateway), 'none of that touched anything');
  });
});

test('a ledger made for other folders is not used', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    const other = path.join(env.base, 'other-vault');
    await fs.mkdir(path.join(other, 'skill-9'), { recursive: true });
    await fs.writeFile(path.join(other, 'skill-9', 'SKILL.md'), 'x');
    const result = cli(['pins', '--action', 'pin', '--harness', 'claude', '--gateway-dir', env.gateway, '--vault-root', other, '--skills-dir', env.skills, '--skill', 'skill-9', '--apply']);
    assert.equal(result.body.reason, 'ledger_mismatch');
    assert.equal(await exists(path.join(env.skills, 'skill-9')), false);
  });
});

test('one writer per harness: a held lock refuses before any change, is released afterwards, and does not block another harness', async () => {
  await withEnv(async (env) => {
    await fs.mkdir(env.gateway, { mode: 0o700 });
    const lock = path.join(env.gateway, 'pins-claude.lock');
    await fs.writeFile(lock, '{"pid":1,"nonce":"someone-else"}', { mode: 0o600 });
    const refused = apply(env, 'pin', ['skill-2']);
    assert.equal(refused.exit, 1);
    assert.equal(refused.body.reason, 'pins_locked');
    assert.equal(refused.body.lock, lock);
    assert.equal(await exists(path.join(env.skills, 'skill-2')), false);
    assert.equal(await fs.readFile(lock, 'utf8'), '{"pid":1,"nonce":"someone-else"}');
    assert.equal(pins(env, 'pin', ['skill-2']).body.status, 'preview', 'a preview needs no lock');
    assert.equal(pins(env, 'list').exit, 0);

    const codex = path.join(env.base, 'home', '.codex', 'skills');
    await fs.mkdir(codex, { recursive: true });
    const other = cli(['pins', '--action', 'pin', '--harness', 'codex', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--skills-dir', codex, '--skill', 'skill-2', '--apply']);
    assert.equal(other.exit, 0, JSON.stringify(other.body));
    assert.equal(await fs.readlink(path.join(codex, 'skill-2')), path.relative(codex, path.join(env.vault, 'skill-2')));

    await fs.unlink(lock);
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    await assert.rejects(fs.stat(lock), 'released after a good run');
    assert.equal(apply(env, 'pin', ['nope']).exit, 1);
    await assert.rejects(fs.stat(lock), 'and after a refused one');
  });
});

test('an interrupted run is settled from what the folder really shows, before the next one', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    const saved = await ledger(env);
    // a run that wrote its intent for three creations, a removal and an adoption, and died part-way:
    // skill-3 was created, skill-4 was not, skill-2 was removed, skill-0 was never recorded
    saved.journal.push({
      id: 'crashed', at: 1, action: 'pin', state: 'applying',
      changes: [
        { name: 'skill-3', op: 'create', link: linkTextOf(env, 'skill-3') },
        { name: 'skill-4', op: 'create', link: linkTextOf(env, 'skill-4') },
        { name: 'skill-2', op: 'remove', link: linkTextOf(env, 'skill-2') },
        { name: 'skill-0', op: 'adopt', link: linkTextOf(env, 'skill-0'), adopted: true },
      ],
    });
    await fs.writeFile(ledgerFile(env), JSON.stringify(saved), { mode: 0o600 });
    await fs.symlink(linkTextOf(env, 'skill-3'), path.join(env.skills, 'skill-3'));
    await fs.unlink(path.join(env.skills, 'skill-2'));
    assert.equal(pins(env, 'list').body.interrupted, true);

    const next = apply(env, 'pin', ['skill-7']);
    assert.equal(next.exit, 0, JSON.stringify(next.body));
    assert.equal(next.body.recovered_interrupted_runs, 1);
    const links = (await ledger(env)).links;
    assert.ok(links['skill-3'], 'the link that was created is recorded');
    assert.equal(links['skill-4'], undefined, 'the one that never happened is not');
    assert.equal(links['skill-2'], undefined, 'the removal that happened is recorded');
    assert.ok(links['skill-0'] && links['skill-0'].adopted, 'the adoption is applied');
    assert.equal(await exists(path.join(env.skills, 'skill-4')), false, 'nothing is redone');
    assert.equal(pins(env, 'list').body.interrupted, false);
  });
});

test('a ledger that cannot be trusted is never overwritten', async () => {
  await withEnv(async (env) => {
    await fs.mkdir(path.join(env.gateway, 'pins'), { recursive: true, mode: 0o700 });
    const file = ledgerFile(env);
    const valid = JSON.stringify({ schema_version: 'theangryskills.pins.v1', harness: 'claude', skills_dir: env.skills, vault_root: env.vault, links: {}, journal: [] });
    for (const [text, mode] of [['{broken', 0o600], ['{"schema_version":"x"}', 0o600], [valid, 0o644], [JSON.stringify({ ...JSON.parse(valid), links: { '../x': { link: 'a', adopted: true, at: 1 } } }), 0o600]] as const) {
      await fs.writeFile(file, text, { mode });
      await fs.chmod(file, mode);
      const result = apply(env, 'pin', ['skill-2']);
      assert.equal(result.body.reason, 'pins_ledger_unreadable', text.slice(0, 40));
      assert.equal(await fs.readFile(file, 'utf8'), text);
      assert.equal(await exists(path.join(env.skills, 'skill-2')), false);
    }
  });
});

test('the journal keeps the last fifty changes and drops the oldest', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    const saved = await ledger(env);
    saved.journal = Array.from({ length: 50 }, (_, i) => ({ id: `old-${i}`, at: i, action: 'pin', state: 'undone', changes: [{ name: 'skill-9', op: 'create', link: linkTextOf(env, 'skill-9') }] }));
    await fs.writeFile(ledgerFile(env), JSON.stringify(saved), { mode: 0o600 });
    assert.equal(apply(env, 'pin', ['skill-8']).exit, 0);
    const journal = (await ledger(env)).journal;
    assert.equal(journal.length, 50);
    assert.equal(journal[0].id, 'old-1');
    assert.equal(journal.at(-1).changes[0].name, 'skill-8');
  });
});

test('three hundred skills pin in one call', async () => {
  await withEnv(async (env) => {
    const many = names(300, 100);
    for (const name of many) {
      await fs.mkdir(path.join(env.vault, name));
      await fs.writeFile(path.join(env.vault, name, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\n`);
    }
    const done = apply(env, 'pin', many);
    assert.equal(done.exit, 0, JSON.stringify(done.body).slice(0, 300));
    assert.equal(done.body.applied, 300);
    assert.equal((await fs.readdir(env.skills)).filter((name) => /^skill-\d{3}$/.test(name)).length, 300);
    assert.equal(apply(env, 'undo').body.applied, 300);
  });
});

test('the intent is recorded before the folder is touched: if it cannot be, nothing changes', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    const before = await snapshot(env.skills, ['skill-2', 'skill-3', 'skill-0', ...natives]);
    await fs.chmod(path.join(env.gateway, 'pins'), 0o500); // the ledger can no longer be written
    try {
      const result = apply(env, 'pin', ['skill-3']);
      assert.equal(result.exit, 1);
      assert.equal(result.body.reason, 'pins_failed');
      assert.equal(await exists(path.join(env.skills, 'skill-3')), false, 'the link was not made without a record of it');
      assert.deepEqual(await snapshot(env.skills, ['skill-2', 'skill-3', 'skill-0', ...natives]), before);
    } finally {
      await fs.chmod(path.join(env.gateway, 'pins'), 0o700);
    }
    await assert.rejects(fs.stat(path.join(env.gateway, 'pins-claude.lock')), 'and the lock was released');
    assert.equal(apply(env, 'pin', ['skill-3']).exit, 0, 'it works once the ledger can be written');
  });
});

async function addSkill(env: Env, folder: string, name: string) {
  await fs.mkdir(path.join(env.vault, folder), { recursive: true });
  await fs.writeFile(path.join(env.vault, folder, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\nbody\n`);
}

test('a skill can be named by its own name as well as by its folder, and the decision says which folder it meant', async () => {
  await withEnv(async (env) => {
    await addSkill(env, 'gstack-render-thing', 'render-thing');
    await addSkill(env, 'tc-folder', 'zoom: team chat');
    const preview = pins(env, 'pin', ['render-thing', 'zoom: team chat']);
    assert.equal(preview.body.would_change, 2);
    assert.deepEqual(preview.body.decisions.map((d: { name: string; requested?: string; change: string }) => [d.name, d.requested, d.change]),
      [['gstack-render-thing', 'render-thing', 'create'], ['tc-folder', 'zoom: team chat', 'create']]);
    const done = apply(env, 'pin', ['render-thing', 'zoom: team chat']);
    assert.equal(done.body.applied, 2);
    assert.equal(await fs.readlink(path.join(env.skills, 'gstack-render-thing')), linkTextOf(env, 'gstack-render-thing'), 'the link is named for the folder');
    assert.deepEqual(Object.keys((await ledger(env)).links).sort(), ['gstack-render-thing', 'tc-folder']);

    // and unpin takes the skill's own name too
    const gone = apply(env, 'unpin', ['render-thing']);
    assert.equal(gone.body.applied, 1);
    assert.equal(gone.body.decisions[0].requested, 'render-thing');
    assert.equal(await exists(path.join(env.skills, 'gstack-render-thing')), false);
    assert.equal(apply(env, 'unpin', ['zoom: team chat']).body.applied, 1);
  });
});

test('an ambiguous skill name is refused, a folder name beats a skill name, and two names for one folder are one request', async () => {
  await withEnv(async (env) => {
    await addSkill(env, 'dup-a', 'twin');
    await addSkill(env, 'dup-b', 'twin');
    await addSkill(env, 'lone-folder', 'alias-of-lone');
    await addSkill(env, 'skill-20x', 'skill-3'); // its own name is another folder's name
    const result = apply(env, 'pin', ['twin', 'skill-3']);
    assert.equal(result.exit, 0, JSON.stringify(result.body));
    assert.deepEqual(reasons(result.body), { twin: 'ambiguous_name', 'skill-3': 'create' });
    assert.equal(await exists(path.join(env.skills, 'dup-a')), false);
    assert.equal(await exists(path.join(env.skills, 'dup-b')), false);
    assert.equal(await exists(path.join(env.skills, 'skill-3')), true, 'the folder called skill-3, not the one whose name is');
    assert.equal(await exists(path.join(env.skills, 'skill-20x')), false);

    const same = apply(env, 'pin', ['lone-folder', 'alias-of-lone']);
    assert.equal(same.body.applied, 1);
    assert.equal(same.body.decisions.length, 1, 'both names meant the same folder');
    // ambiguity is refused on the way out too
    assert.equal(apply(env, 'unpin', ['twin']).body.decisions[0].reason, 'not_managed');
  });
});

const writeLedger = (env: Env, edit: (ledger: any) => void) => ledger(env).then((saved) => { edit(saved); return fs.writeFile(ledgerFile(env), JSON.stringify(saved), { mode: 0o600 }); });

test('a ledger that points a link anywhere but at its own vault entry is refused, so undo cannot be made to link outside', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    assert.equal(apply(env, 'unpin', ['skill-2']).exit, 0);
    const good = await ledger(env);
    const crafted: Array<(l: any) => void> = [
      (l) => { l.journal.at(-1).changes[0].link = path.join(env.outside, 'outside-vault'); },                 // a remove whose undo would create an outside link
      (l) => { l.journal.at(-1).changes[0].link = path.relative(env.skills, path.join(env.vault, 'skill-3')); }, // another skill's entry
      (l) => { l.journal.at(-1).changes[0].link = `${linkTextOf(env, 'skill-2')}/..`; },                       // a path that merely starts right
      (l) => { l.journal.at(-1).changes[0].link = `${linkTextOf(env, 'skill-2')}/nested`; },                   // inside the entry, not the entry
      (l) => { l.journal.at(-1).changes[0].link = `${linkTextOf(env, 'skill-2')}-evil`; },                     // a sibling whose name starts the same
      (l) => { l.links['skill-9'] = { link: path.join(env.outside, 'x'), adopted: true, at: 1 }; },
    ];
    for (const edit of crafted) {
      await fs.writeFile(ledgerFile(env), JSON.stringify(good), { mode: 0o600 });
      await writeLedger(env, edit);
      const before = await fs.readFile(ledgerFile(env), 'utf8');
      for (const result of [apply(env, 'undo'), pins(env, 'list')]) assert.equal(result.body.reason, 'pins_ledger_unreadable');
      assert.equal(await exists(path.join(env.skills, 'skill-2')), false, 'nothing was created');
      assert.equal(await exists(path.join(env.outside, 'outside-vault')), false);
      assert.equal(await fs.readFile(ledgerFile(env), 'utf8'), before, 'and the ledger was left as it was');
    }
    // an adopted absolute link that does lead to its own entry is fine
    await fs.writeFile(ledgerFile(env), JSON.stringify(good), { mode: 0o600 });
    await writeLedger(env, (l) => { l.links['skill-9'] = { link: path.join(env.vault, 'skill-9'), adopted: true, at: 1 }; });
    assert.equal(pins(env, 'list').exit, 0);
  });
});

test('an undo that died after recreating a link is settled against the entry it was reversing', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);   // entry 1
    assert.equal(apply(env, 'unpin', ['skill-2']).exit, 0); // entry 2
    const saved = await ledger(env);
    const unpinEntry = saved.journal.at(-1);
    saved.journal.push({ id: 'dead-undo', at: 1, action: 'undo', state: 'applying', target: unpinEntry.id, changes: [{ name: 'skill-2', op: 'create', link: linkTextOf(env, 'skill-2') }] });
    await fs.writeFile(ledgerFile(env), JSON.stringify(saved), { mode: 0o600 });
    await fs.symlink(linkTextOf(env, 'skill-2'), path.join(env.skills, 'skill-2')); // the link had been recreated when it died

    const next = apply(env, 'undo'); // recovers first, then goes back one more: the original pin
    assert.equal(next.exit, 0, JSON.stringify(next.body));
    assert.equal(next.body.recovered_interrupted_runs, 1);
    assert.equal(next.body.applied, 1, 'it removed the pinned link instead of refusing on the entry that was already undone');
    assert.equal(await exists(path.join(env.skills, 'skill-2')), false);
    const states = (await ledger(env)).journal.map((e: { action: string; state: string }) => `${e.action}:${e.state}`);
    assert.deepEqual(states, ['pin:undone', 'unpin:undone', 'undo:done', 'undo:done']);
  });
});

test('a folder with the exact name wins on the way out too, even if only another skill goes by that name', async () => {
  await withEnv(async (env) => {
    await addSkill(env, 'actual', 'alias');
    await addSkill(env, 'alias', 'something-else');
    assert.equal(apply(env, 'pin', ['actual']).exit, 0);
    const result = apply(env, 'unpin', ['alias']);
    assert.deepEqual(reasons(result.body), { alias: 'not_managed' }, 'it meant the folder called alias, which is not pinned');
    assert.equal(result.body.decisions[0].name, 'alias');
    assert.equal(await fs.readlink(path.join(env.skills, 'actual')), linkTextOf(env, 'actual'), 'actual is still pinned');
    // by its own name it is still reachable when no folder has that name
    await fs.rm(path.join(env.vault, 'alias'), { recursive: true });
    assert.equal(apply(env, 'unpin', ['alias']).body.applied, 1);
  });
});

test('the ledger limits are checked before the folder is touched, so a change is never made that could not be recorded', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    await writeLedger(env, (l) => {
      l.links = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`l-${i}`, { link: path.relative(env.skills, path.join(env.vault, `l-${i}`)), adopted: true, at: 1 }]));
    });
    assert.equal(pins(env, 'list').exit, 0, 'a ledger with 2000 links reads fine');
    const before = await fs.readFile(ledgerFile(env), 'utf8');
    const result = apply(env, 'pin', ['skill-3']);
    assert.equal(result.exit, 1);
    assert.equal(result.body.reason, 'pins_ledger_full');
    assert.equal(await exists(path.join(env.skills, 'skill-3')), false, 'the link was not made');
    assert.equal(await fs.readFile(ledgerFile(env), 'utf8'), before);
    assert.equal(pins(env, 'list').exit, 0, 'and the ledger still reads');
    // removing makes room again
    assert.equal(apply(env, 'unpin', ['l-0']).body.applied, 1, 'a forget is allowed at the limit');
    assert.equal(apply(env, 'pin', ['skill-3']).exit, 0);
  });
});

test('a FIFO where a SKILL.md should be cannot make alias resolution wait', async () => {
  await withEnv(async (env) => {
    await addSkill(env, 'gstack-thing', 'thing');
    assert.equal(apply(env, 'pin', ['gstack-thing']).exit, 0);
    const skillFile = path.join(env.vault, 'gstack-thing', 'SKILL.md');
    await fs.unlink(skillFile);
    assert.equal(spawnSync('mkfifo', [skillFile]).status, 0);
    const child = spawnSync(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', 'pins', '--action', 'unpin', '--harness', 'claude', '--gateway-dir', env.gateway,
      '--vault-root', env.vault, '--skills-dir', env.skills, '--skill', 'thing', '--apply', '--json'], { encoding: 'utf8', timeout: 15000 });
    assert.equal(child.error, undefined, 'it returned instead of waiting on the FIFO');
    assert.equal(JSON.parse(child.stdout).decisions[0].reason, 'not_managed');
    await assert.rejects(fs.stat(path.join(env.gateway, 'pins-claude.lock')), 'and did not leave its lock behind');
    assert.equal(await fs.readlink(path.join(env.skills, 'gstack-thing')), linkTextOf(env, 'gstack-thing'));
  });
});

test('removal leaves no half-moved entry behind', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', names(8, 2)).exit, 0);
    assert.equal(apply(env, 'unpin', names(8, 2)).body.applied, 8);
    assert.deepEqual((await fs.readdir(env.skills)).filter((name) => name.includes('.claim-')), []);
    assert.equal(apply(env, 'undo').body.applied, 8);
    assert.deepEqual((await fs.readdir(env.skills)).filter((name) => name.includes('.claim-')), []);
  });
});

test('the ledger is never published in a form the reader would refuse', async () => {
  await withEnv(async (env) => {
    const big = emptyLedger('claude', env.skills, env.vault);
    for (let i = 0; i < 2001; i += 1) big.links.set(`l-${i}`, { link: path.relative(env.skills, path.join(env.vault, `l-${i}`)), adopted: true, at: 1 });
    await assert.rejects(saveLedger(env.gateway, big), /pins_ledger_full/);
    assert.equal(await readLedger(env.gateway, 'claude'), null, 'nothing was written');
    big.links.delete('l-0');
    await saveLedger(env.gateway, big);
    assert.equal((await readLedger(env.gateway, 'claude'))!.links.size, 2000);
  });
});

test('only the link forms the app writes count as vault links: one that merely resolves there lexically is native', async () => {
  await withEnv(async (env) => {
    const rel = (name: string) => path.relative(env.skills, path.join(env.vault, name));
    await fs.mkdir(path.join(env.outside, 'sub', 'foo'), { recursive: true });
    await fs.writeFile(path.join(env.outside, 'sub', 'foo', 'SKILL.md'), '---\nname: foo\ndescription: outside\n---\n');
    await fs.symlink(path.join(env.outside, 'sub'), path.join(env.vault, 'portal'));
    await addSkill(env, 'foo', 'foo');
    const odd: Record<string, string> = {
      'skill-4': `${rel('skill-4')}/`,                                    // trailing slash
      'skill-5': path.join(path.dirname(rel('skill-5')), '.', 'skill-5'), // a dot segment (path.join would normalise it away)
      foo: `${path.dirname(rel('portal'))}/portal/../foo`,               // through a symlink inside the vault: resolves lexically to vault/foo, really to outside/foo
    };
    odd['skill-5'] = `${path.dirname(rel('skill-5'))}/./skill-5`;
    for (const [name, text] of Object.entries(odd)) await fs.symlink(text, path.join(env.skills, name));
    await fs.symlink(path.join(env.vault, 'skill-6'), path.join(env.skills, 'skill-6')); // the absolute form is one the app writes

    const listed = pins(env, 'list').body;
    for (const name of Object.keys(odd)) assert.ok(listed.native.includes(name), `${name} is native`);
    assert.ok(listed.linked_unmanaged.includes('skill-6'));
    assert.equal(pins(env, 'adopt').body.would_change, 3, 'skill-0, skill-1 and the absolute skill-6; none of the odd ones');
    const before = await snapshot(env.skills, Object.keys(odd));
    assert.equal(apply(env, 'adopt').body.applied, 3);
    const pinned = apply(env, 'pin', ['skill-4', 'foo']);
    assert.deepEqual(reasons(pinned.body), { 'skill-4': 'name_taken_by_native', foo: 'name_taken_by_native' });
    assert.deepEqual(reasons(apply(env, 'unpin', ['skill-4', 'foo', 'skill-5']).body), { 'skill-4': 'not_managed', foo: 'not_managed', 'skill-5': 'not_managed' });
    assert.deepEqual(await snapshot(env.skills, Object.keys(odd)), before, 'none of them was touched');
    await assert.rejects(fs.stat(path.join(env.outside, 'sub', 'foo', 'created-by-us')));
  });
});

test('a ledger link that resolves into the vault only lexically is refused', async () => {
  await withEnv(async (env) => {
    await fs.mkdir(path.join(env.outside, 'sub'), { recursive: true });
    await fs.symlink(path.join(env.outside, 'sub'), path.join(env.vault, 'portal'));
    await addSkill(env, 'foo', 'foo');
    assert.equal(apply(env, 'pin', ['foo']).exit, 0);
    assert.equal(apply(env, 'unpin', ['foo']).exit, 0);
    const traversal = `${path.dirname(linkTextOf(env, 'portal'))}/portal/../foo`;
    assert.equal(path.resolve(env.skills, traversal), path.join(env.vault, 'foo'), 'path.resolve is fooled by it, which is the point');
    await writeLedger(env, (l) => { l.journal.at(-1).changes[0].link = traversal; });
    const result = apply(env, 'undo');
    assert.equal(result.body.reason, 'pins_ledger_unreadable');
    assert.equal(await exists(path.join(env.skills, 'foo')), false, 'no link was created');
  });
});

/** What a claim names the entry it moves aside: <name>.claim-<pid>-<24 hex>. */
const claimName = (name: string, digit: string) => `${name}.claim-4242-${digit.repeat(24)}`;

test('an entry a dead run had moved aside is put back, or finished off, before the next run', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2', 'skill-3']).exit, 0);
    const saved = await ledger(env);
    saved.journal.push({ id: 'dead', at: 1, action: 'unpin', state: 'applying', changes: [
      { name: 'skill-2', op: 'remove', link: linkTextOf(env, 'skill-2') },
      { name: 'skill-3', op: 'remove', link: linkTextOf(env, 'skill-3') },
    ] });
    await fs.writeFile(ledgerFile(env), JSON.stringify(saved), { mode: 0o600 });
    // skill-2: a native file had replaced the link and the run died with it moved aside, before it could put it back
    await fs.unlink(path.join(env.skills, 'skill-2'));
    await fs.writeFile(path.join(env.skills, claimName('skill-2', 'a')), 'a native file that must not be lost');
    // skill-3: the recorded link itself had been moved aside and verified when the run died
    await fs.rename(path.join(env.skills, 'skill-3'), path.join(env.skills, claimName('skill-3', 'b')));

    const listed = pins(env, 'list').body;
    assert.deepEqual(listed.displaced, [claimName('skill-2', 'a'), claimName('skill-3', 'b')]);
    assert.ok(!listed.native.some((name: string) => name.includes('.claim-')), 'a displaced entry is not mistaken for a native skill');

    const next = apply(env, 'pin', ['skill-9']);
    assert.equal(next.exit, 0, JSON.stringify(next.body));
    assert.equal(next.body.recovered_interrupted_runs, 1);
    assert.equal(await fs.readFile(path.join(env.skills, 'skill-2'), 'utf8'), 'a native file that must not be lost', 'the native file is back at its name');
    assert.equal(await exists(path.join(env.skills, 'skill-3')), false, 'the removal that was under way was finished');
    assert.deepEqual((await fs.readdir(env.skills)).filter((name) => name.includes('.claim-')), []);
    const links = (await ledger(env)).links;
    assert.equal(links['skill-3'], undefined, 'recorded as removed');
    assert.ok(links['skill-2'], 'skill-2 was never removed: it stays recorded, and now reads as changed since');
    assert.equal(pins(env, 'list').body.displaced.length, 0);
  });
});

test('the ledger as it will stand AFTER the change must fit, not only the one that holds the intent', async () => {
  await withEnv(async (env) => {
    const many = names(500, 100);
    for (const name of many) await addSkill(env, name, name);
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    // A valid history (49 finished entries) sized so that the ledger WITH THE INTENT of pinning 500 more still fits under the
    // limit, but the finished one, which also records 500 more links, does not.
    const change = (i: number) => ({ name: `h-${i}`, op: 'create' as const, link: linkTextOf(env, `h-${i}`) });
    const history = (perEntry: number) => Array.from({ length: 49 }, (_, e) => ({
      id: `bulk-${e}`, at: 1, action: 'pin' as const, state: 'undone' as const, changes: Array.from({ length: perEntry }, (_, i) => change(e * perEntry + i)),
    }));
    const intent = { id: 'intent', at: 1, action: 'pin' as const, state: 'applying' as const, changes: many.map((name) => ({ name, op: 'create' as const, link: linkTextOf(env, name) })) };
    const base = emptyLedger('claude', env.skills, env.vault);
    const withLinks = (n: number) => { for (let i = 0; i < n; i += 1) base.links.set(`done-${i}`, { link: linkTextOf(env, `done-${i}`), adopted: false, at: 1 }); };
    withLinks(1);
    const limit = 1024 * 1024;
    let perEntry = 1;
    while (Buffer.byteLength(serializeLedger({ ...base, journal: [...history(perEntry + 1), intent] })) <= limit - 3000 && perEntry < 2000) perEntry += 1;
    const journal = history(perEntry);
    const stored = { ...base, links: new Map([['skill-2', (await ledger(env)).links['skill-2']]]), journal };
    const finalLinks = new Map(stored.links);
    for (const name of many) finalLinks.set(name, { link: linkTextOf(env, name), adopted: false, at: 1 });
    const intentSize = Buffer.byteLength(serializeLedger({ ...stored, journal: [...journal, intent] }));
    const finalSize = Buffer.byteLength(serializeLedger({ ...stored, links: finalLinks, journal: [...journal, { ...intent, state: 'done' as const }] }));
    assert.ok(intentSize <= limit, `the intent alone fits: ${intentSize}`);
    assert.ok(finalSize > limit, `but the finished ledger does not: ${finalSize}`);
    await saveLedger(env.gateway, stored);
    assert.equal(pins(env, 'list').exit, 0, 'the history itself reads fine');

    const before = await fs.readFile(ledgerFile(env), 'utf8');
    const result = apply(env, 'pin', many);
    assert.equal(result.exit, 1);
    assert.equal(result.body.reason, 'pins_ledger_full');
    assert.equal((await fs.readdir(env.skills)).filter((name) => /^skill-\d{3}$/.test(name)).length, 0, 'no link was made');
    assert.equal(await fs.readFile(ledgerFile(env), 'utf8'), before);
    assert.equal(pins(env, 'list').exit, 0, 'and the ledger still reads');
  });
});

test('claim and temporary names are not guessable', async () => {
  const { unique } = await import('../src/gateway/owned-file.js');
  const seen = new Set(Array.from({ length: 5000 }, () => unique()));
  assert.equal(seen.size, 5000);
  for (const name of seen) assert.match(name, /^\d+-[0-9a-f]{24}$/, 'a pid and 96 random bits');
});

test('a native skill that merely has "claim" in its name is not a displaced entry', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    const saved = await ledger(env);
    saved.journal.push({ id: 'dead', at: 1, action: 'unpin', state: 'applying', changes: [{ name: 'skill-2', op: 'remove', link: linkTextOf(env, 'skill-2') }] });
    await fs.writeFile(ledgerFile(env), JSON.stringify(saved), { mode: 0o600 });
    await fs.unlink(path.join(env.skills, 'skill-2'));
    for (const lookalike of ['skill-2.claim-guide', 'skill-2.claim-4242-short', `skill-2.claim-4242-${'g'.repeat(24)}`, `skill-2.claim-${'a'.repeat(24)}`]) {
      await fs.mkdir(path.join(env.skills, lookalike));
      await fs.writeFile(path.join(env.skills, lookalike, 'SKILL.md'), 'a native skill');
    }
    const listed = pins(env, 'list').body;
    assert.deepEqual(listed.displaced, []);
    assert.equal(listed.native.filter((name: string) => name.startsWith('skill-2.claim-')).length, 4, 'they are ordinary native skills');
    const next = apply(env, 'pin', ['skill-9']);
    assert.equal(next.exit, 0, JSON.stringify(next.body));
    assert.equal(await exists(path.join(env.skills, 'skill-2')), false, 'none of them was renamed to skill-2');
    assert.equal(await fs.readFile(path.join(env.skills, 'skill-2.claim-guide', 'SKILL.md'), 'utf8'), 'a native skill');
    assert.equal((await ledger(env)).links['skill-2'], undefined, 'the removal that happened is recorded');
  });
});

test('displaced entries that cannot all be put back keep the interrupted run on the books until they can', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env, 'pin', ['skill-2']).exit, 0);
    const saved = await ledger(env);
    saved.journal.push({ id: 'dead', at: 1, action: 'unpin', state: 'applying', changes: [{ name: 'skill-2', op: 'remove', link: linkTextOf(env, 'skill-2') }] });
    await fs.writeFile(ledgerFile(env), JSON.stringify(saved), { mode: 0o600 });
    await fs.unlink(path.join(env.skills, 'skill-2'));
    const first = path.join(env.skills, claimName('skill-2', 'a'));
    const second = path.join(env.skills, claimName('skill-2', 'b'));
    await fs.writeFile(first, 'first native file');
    await fs.writeFile(second, 'second native file');

    const run = apply(env, 'pin', ['skill-9']);
    assert.equal(run.exit, 0, JSON.stringify(run.body));
    assert.equal(run.body.recovered_interrupted_runs, 0, 'not settled: one of them could not go back');
    assert.equal(await fs.readFile(path.join(env.skills, 'skill-2'), 'utf8'), 'first native file', 'one went back to its name');
    assert.equal(await fs.readFile(second, 'utf8'), 'second native file', 'the other is untouched, never lost');
    const listed = pins(env, 'list').body;
    assert.equal(listed.interrupted, true, 'and the interrupted run is still reported');
    assert.deepEqual(listed.displaced, [claimName('skill-2', 'b')]);
    assert.ok((await ledger(env)).links['skill-2'], 'its link is not forgotten on the strength of a half-finished recovery');

    // once the name is free again the next run finishes the job
    await fs.rename(path.join(env.skills, 'skill-2'), path.join(env.base, 'moved-away-by-the-operator'));
    const again = apply(env, 'pin', ['skill-8']);
    assert.equal(again.body.recovered_interrupted_runs, 1);
    assert.equal(await fs.readFile(path.join(env.skills, 'skill-2'), 'utf8'), 'second native file');
    assert.equal(pins(env, 'list').body.interrupted, false);
    assert.deepEqual(pins(env, 'list').body.displaced, []);
  });
});

test('an undo whose pending state and settled final state both fit is not refused because of a state it never reaches', async () => {
  await withEnv(async (env) => {
    const many = names(500, 100);
    for (const name of many) await addSkill(env, name, name);
    const limit = 1024 * 1024;
    const remove = (name: string) => ({ name, op: 'remove' as const, link: linkTextOf(env, name) });
    const filler = (count: number, each: number) => Array.from({ length: count }, (_, e) => ({
      id: `fill-${e}`, at: 1, action: 'pin' as const, state: 'undone' as const, changes: Array.from({ length: each }, (_, i) => ({ name: `f-${e}-${i}`, op: 'create' as const, link: linkTextOf(env, `f-${e}-${i}`) })),
    }));
    const target = { id: 'unpinned', at: 1, action: 'unpin' as const, state: 'done' as const, changes: many.map(remove) };
    const undoIntent = { id: 'u', at: 1, action: 'undo' as const, state: 'applying' as const, target: 'unpinned', changes: many.map((name) => ({ name, op: 'create' as const, link: linkTextOf(env, name) })) };
    const sizeOf = (ledgerValue: Parameters<typeof serializeLedger>[0]) => Buffer.byteLength(serializeLedger(ledgerValue));
    const mk = (each: number) => ({ ...emptyLedger('claude', env.skills, env.vault), journal: [...filler(40, each), target] });
    const settledFinal = (base: ReturnType<typeof mk>) => {
      const links = new Map(many.map((name) => [name, { link: linkTextOf(env, name), adopted: false, at: 1 }] as const));
      return { ...base, links, journal: [...base.journal.slice(0, -1), { ...target, state: 'undone' as const, changes: [] }, { ...undoIntent, state: 'done' as const }] };
    };
    const unsettled = (base: ReturnType<typeof mk>) => {
      const links = new Map(many.map((name) => [name, { link: linkTextOf(env, name), adopted: false, at: 1 }] as const));
      return { ...base, links, journal: [...base.journal, { ...undoIntent, state: 'done' as const }] };
    };
    // the largest history for which the pending ledger fits, then check the other two states sit on the right sides of the limit
    let each = 1;
    while (each < 2000 && sizeOf({ ...mk(each + 1), journal: [...mk(each + 1).journal, undoIntent] }) <= limit - 200) each += 1;
    const base = mk(each);
    const pending = sizeOf({ ...base, journal: [...base.journal, undoIntent] });
    assert.ok(pending <= limit, `pending fits: ${pending}`);
    assert.ok(sizeOf(settledFinal(base)) <= limit, `the settled final state fits: ${sizeOf(settledFinal(base))}`);
    assert.ok(sizeOf(unsettled(base)) > limit, `the unsettled projection would not: ${sizeOf(unsettled(base))}`);
    await saveLedger(env.gateway, base);

    const result = apply(env, 'undo');
    assert.equal(result.exit, 0, JSON.stringify(result.body).slice(0, 300));
    assert.equal(result.body.applied, 500);
    assert.equal((await fs.readdir(env.skills)).filter((name) => /^skill-\d{3}$/.test(name)).length, 500);
    assert.equal(pins(env, 'list').exit, 0, 'and the ledger it left reads');
  });
});
