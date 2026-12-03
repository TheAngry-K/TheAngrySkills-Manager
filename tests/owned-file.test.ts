import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claim, claimSymlink, createIfAbsent, discard, readOwned, removeIfSame, restore, wasClaimed } from '../src/gateway/owned-file.js';

async function inDir(run: (dir: string, file: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'owned-file-'));
  try {
    await run(dir, path.join(dir, 'agent.plist'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
const leftovers = async (dir: string, keep: string[]) => (await fs.readdir(dir)).filter((name) => !keep.includes(name));
const ours = (text: string) => text.includes('OURS');

test('createIfAbsent never replaces what is there, and leaves no temporary file either way', async () => {
  await inDir(async (dir, file) => {
    const made = await createIfAbsent(file, 'OURS 1');
    assert.ok(made);
    const stat = await fs.lstat(file);
    assert.deepEqual([made.dev, made.ino], [stat.dev, stat.ino]);
    assert.equal(await fs.readFile(file, 'utf8'), 'OURS 1');

    assert.equal(await createIfAbsent(file, 'OURS 2'), null, 'refused');
    assert.equal(await fs.readFile(file, 'utf8'), 'OURS 1', 'and untouched');

    await fs.unlink(file);
    await fs.writeFile(file, 'foreign');
    assert.equal(await createIfAbsent(file, 'OURS 3'), null);
    assert.equal(await fs.readFile(file, 'utf8'), 'foreign');
    assert.deepEqual(await leftovers(dir, ['agent.plist']), []);
  });
});

test('the identity is the file that was written, so a replacement is never mistaken for it', async () => {
  await inDir(async (_dir, file) => {
    const made = (await createIfAbsent(file, 'OURS'))!;
    // Someone swaps a different file in after publication: removing "ours" must not delete it.
    await fs.unlink(file);
    await fs.writeFile(file, 'foreign replacement');
    await removeIfSame(file, made);
    assert.equal(await fs.readFile(file, 'utf8'), 'foreign replacement');

    await fs.unlink(file);
    const again = (await createIfAbsent(file, 'OURS'))!;
    await removeIfSame(file, again);
    await assert.rejects(fs.stat(file), 'the file that really is ours does go');
  });
});

test('claim moves a file of ours aside and reports what it read', async () => {
  await inDir(async (dir, file) => {
    await fs.writeFile(file, 'OURS original');
    const claimed = await claim(file, ours);
    assert.ok(wasClaimed(claimed));
    assert.equal(claimed.text, 'OURS original');
    await assert.rejects(fs.stat(file), 'the original name is free');
    assert.equal(await fs.readFile(claimed.held, 'utf8'), 'OURS original');
    assert.equal((await leftovers(dir, [path.basename(claimed.held)])).length, 0);
  });
});

test('claim puts a foreign file back exactly as it was', async () => {
  await inDir(async (dir, file) => {
    await fs.writeFile(file, 'foreign');
    const result = await claim(file, ours);
    assert.ok(!wasClaimed(result));
    assert.deepEqual(result, { claimed: false, leftAt: null });
    assert.equal(await fs.readFile(file, 'utf8'), 'foreign');
    assert.deepEqual(await leftovers(dir, ['agent.plist']), []);
  });
});

test('claim puts a swapped-in directory back and does not swallow the failure to link it', async () => {
  await inDir(async (dir, file) => {
    await fs.mkdir(file);
    await fs.writeFile(path.join(file, 'unrelated.txt'), 'precious');
    const result = await claim(file, ours);
    assert.ok(!wasClaimed(result));
    assert.equal(result.leftAt, null);
    assert.equal(await fs.readFile(path.join(file, 'unrelated.txt'), 'utf8'), 'precious', 'the directory is back under its own name');
    assert.deepEqual(await leftovers(dir, ['agent.plist']), []);
  });
});

test('claim does not follow a symlink and puts it back', async () => {
  await inDir(async (dir, file) => {
    const target = path.join(dir, 'target.txt');
    await fs.writeFile(target, 'OURS but not at this name');
    await fs.symlink(target, file);
    const result = await claim(file, ours);
    assert.ok(!wasClaimed(result));
    assert.equal((await fs.lstat(file)).isSymbolicLink(), true);
    assert.equal(await fs.readFile(target, 'utf8'), 'OURS but not at this name');
  });
});

test('a held symlink is restored without overwriting a file that appeared in the gap', async () => {
  await inDir(async (dir, file) => {
    const target = path.join(dir, 'target.txt');
    await fs.writeFile(target, 'T');
    await fs.symlink(target, file);
    const held = `${file}.held`;
    await fs.rename(file, held);
    await fs.writeFile(file, 'foreign appeared');
    assert.equal(await restore(held, file), false);
    assert.equal(await fs.readFile(file, 'utf8'), 'foreign appeared', 'the newcomer survives');
    assert.equal((await fs.lstat(held)).isSymbolicLink(), true, 'and the symlink is still held');

    await fs.unlink(file);
    assert.equal(await restore(held, file), true);
    assert.equal(await fs.readlink(file), target);
    await assert.rejects(fs.lstat(held));
  });
});

test('a held directory is not renamed over a file', async () => {
  await inDir(async (_dir, file) => {
    const held = `${file}.held`;
    await fs.mkdir(held);
    await fs.writeFile(path.join(held, 'inside.txt'), 'precious');
    await fs.writeFile(file, 'foreign');
    assert.equal(await restore(held, file), false);
    assert.equal(await fs.readFile(file, 'utf8'), 'foreign');
    assert.equal(await fs.readFile(path.join(held, 'inside.txt'), 'utf8'), 'precious');

    // rename() would happily replace an empty directory, so that case is refused explicitly.
    await fs.unlink(file);
    await fs.mkdir(file);
    assert.equal(await restore(held, file), false);
    assert.deepEqual(await fs.readdir(file), [], 'the empty directory that appeared is still there');
    assert.equal(await fs.readFile(path.join(held, 'inside.txt'), 'utf8'), 'precious');
  });
});

test('discard says where a copy is still sitting when it cannot be deleted', async () => {
  await inDir(async (dir, file) => {
    assert.equal(await discard(path.join(dir, 'gone')), null, 'already gone is fine');
    await fs.writeFile(file, 'x');
    assert.equal(await discard(file), null);
    await assert.rejects(fs.stat(file));
    const stuck = path.join(dir, 'stuck');
    await fs.mkdir(stuck);
    await fs.writeFile(path.join(stuck, 'inside'), 'x');
    assert.equal(await discard(stuck), stuck, 'a directory cannot be unlinked, so it is reported, not swallowed');
    assert.equal(await fs.readFile(path.join(stuck, 'inside'), 'utf8'), 'x');
  });
});

test('claim of a file that is gone is "not claimed", not a crash', async () => {
  await inDir(async (_dir, file) => {
    assert.deepEqual(await claim(file, ours), { claimed: false, leftAt: null });
  });
});

test('restore never goes over something that appeared meanwhile, and keeps the held copy', async () => {
  await inDir(async (_dir, file) => {
    await fs.writeFile(file, 'OURS original');
    const claimed = await claim(file, ours);
    assert.ok(wasClaimed(claimed));
    await fs.writeFile(file, 'foreign newcomer');
    assert.equal(await restore(claimed.held, file), false);
    assert.equal(await fs.readFile(file, 'utf8'), 'foreign newcomer', 'the newcomer is untouched');
    assert.equal(await fs.readFile(claimed.held, 'utf8'), 'OURS original', 'and the original was not deleted');

    await fs.unlink(file);
    assert.equal(await restore(claimed.held, file), true);
    assert.equal(await fs.readFile(file, 'utf8'), 'OURS original');
    await assert.rejects(fs.stat(claimed.held));
  });
});

test('readOwned refuses a symlink and a directory, and says nothing for a missing file', async () => {
  await inDir(async (dir, file) => {
    assert.equal(await readOwned(file), null);
    await fs.symlink(path.join(dir, 'x'), file);
    await assert.rejects(readOwned(file));
    await fs.unlink(file);
    await fs.mkdir(file);
    await assert.rejects(readOwned(file));
  });
});

test('claimSymlink takes only the recorded symlink; a file, folder or other link that took its place is put back untouched', async () => {
  await inDir(async (dir, file) => {
    const target = path.join(dir, 'target');
    await fs.mkdir(target);
    assert.deepEqual(await claimSymlink(file, 'anything'), { kind: 'absent' });

    await fs.symlink('recorded', file);
    const taken = await claimSymlink(file, 'recorded');
    assert.equal(taken.kind, 'claimed');
    assert.ok(taken.kind === 'claimed' && (await fs.lstat(taken.held)).isSymbolicLink());
    await assert.rejects(fs.lstat(file), 'the name is free while it is held');
    await fs.unlink((taken as { held: string }).held);

    // what replaced the link after it was looked at must come back exactly as it was
    await fs.writeFile(file, 'a native file');
    assert.deepEqual(await claimSymlink(file, 'recorded'), { kind: 'changed', leftAt: null });
    assert.equal(await fs.readFile(file, 'utf8'), 'a native file');
    await fs.unlink(file);

    await fs.mkdir(file);
    await fs.writeFile(path.join(file, 'inside.txt'), 'precious');
    assert.deepEqual(await claimSymlink(file, 'recorded'), { kind: 'changed', leftAt: null });
    assert.equal(await fs.readFile(path.join(file, 'inside.txt'), 'utf8'), 'precious');
    await fs.rm(file, { recursive: true });

    await fs.symlink('some-other-link', file);
    assert.deepEqual(await claimSymlink(file, 'recorded'), { kind: 'changed', leftAt: null });
    assert.equal(await fs.readlink(file), 'some-other-link');
    assert.deepEqual((await fs.readdir(dir)).filter((name) => name.includes('.claim-')), [], 'nothing is left held');
  });
});

