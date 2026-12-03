import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildFleet } from '../src/fleet/projection.js';
import { enrollHarness, prepareGatewayDir } from '../src/gateway/registry.js';
import { UsageStore } from '../src/gateway/usage.js';

async function withHome(run: (home: string, vault: string) => Promise<void>) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-')));
  const vault = path.join(home, '.agents', 'skills');
  await fs.mkdir(vault, { recursive: true });
  const skill = async (folder: string, extra = '') => {
    await fs.mkdir(path.join(vault, folder));
    await fs.writeFile(path.join(vault, folder, 'SKILL.md'), `---\nname: ${folder}\ndescription: ${folder} skill\n${extra}---\nbody\n`);
  };
  await skill('design-polish', 'metadata:\n  type: frontend-design\n');
  await skill('review-pr', 'metadata:\n  type: code-review-qa\n');
  await skill('mystery');
  await fs.writeFile(path.join(home, '.agents', '.skill-lock.json'), JSON.stringify({
    version: 3,
    skills: { 'design-polish': { pluginName: 'pack-a', source: 'me/repo' }, 'review-pr': { pluginName: 'pack-a', source: 'me/repo' } },
  }));
  try {
    await run(home, vault);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

test('the fleet lists every vault skill with its type and the pack the lock names', async () => {
  await withHome(async (home, vault) => {
    const fleet = await buildFleet({ vaultRoot: vault, home });
    assert.equal(fleet.vault.skills, 3);
    assert.equal(fleet.vault.lock, 'read');
    assert.deepEqual(fleet.skills.map((s) => [s.id, s.category, s.pack]), [
      ['design-polish', 'frontend-design', 'pack-a'], ['mystery', 'unclassified', null], ['review-pr', 'code-review-qa', 'pack-a'],
    ]);
    assert.deepEqual(fleet.packs, [{ id: 'pack-a', source: 'me/repo', count: 2 }]);
    assert.equal(fleet.categories.reduce((sum, row) => sum + row.count, 0), 3);
    // no harness folders, no gateway: no harness is invented
    assert.deepEqual(fleet.harnesses, []);
    assert.equal(fleet.basis.gateway, 'absent');
  });
});

test('a harness folder splits into vault links (resident) and native skills; nothing in it is changed', async () => {
  await withHome(async (home, vault) => {
    const claude = path.join(home, '.claude', 'skills');
    await fs.mkdir(claude, { recursive: true });
    await fs.symlink(path.relative(claude, path.join(vault, 'review-pr')), path.join(claude, 'review-pr'));
    await fs.mkdir(path.join(claude, 'own-thing'));
    const before = (await fs.readdir(claude)).sort();
    const fleet = await buildFleet({ vaultRoot: vault, home });
    assert.deepEqual(fleet.harnesses, [{ host: 'claude', routed: false, observed: true, resident: [{ id: 'review-pr', managed: false }], native: ['own-thing'], loads: [], installed: [], changes: [] }]);
    assert.deepEqual((await fs.readdir(claude)).sort(), before);
  });
});

test('a harness enrolled against this vault is routed even with no skills folder; one enrolled elsewhere is not', async () => {
  await withHome(async (home, vault) => {
    const gateway = path.join(home, 'gateway');
    await prepareGatewayDir(gateway);
    const other = path.join(home, 'other-vault');
    await fs.mkdir(other);
    await enrollHarness(gateway, { mode: 'owner_vault', host: 'hermes', vaultRoot: vault });
    await enrollHarness(gateway, { mode: 'owner_vault', host: 'grok', vaultRoot: other });
    const fleet = await buildFleet({ vaultRoot: vault, gatewayDir: gateway, home });
    assert.equal(fleet.basis.gateway, 'read');
    assert.deepEqual(fleet.harnesses.map((h) => [h.host, h.routed, h.observed]), [['hermes', true, false]]);
  });
});

test('an unreadable lock is reported, and no pack is guessed', async () => {
  await withHome(async (home, vault) => {
    await fs.writeFile(path.join(home, '.agents', '.skill-lock.json'), '{not json');
    const fleet = await buildFleet({ vaultRoot: vault, home });
    assert.equal(fleet.vault.lock, 'unreadable');
    assert.ok(fleet.skills.every((s) => s.pack === null));
    assert.deepEqual(fleet.packs, []);
  });
});

test('what OpenClaw installed into its agents\' workspaces shows with where it came from, and the changes its plugin reported', async () => {
  await withHome(async (home, vault) => {
    const state = path.join(home, '.openclaw');
    const write = async (file: string, value: unknown) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
    };
    await write(path.join(state, 'workspace', '.clawhub', 'lock.json'), { version: 1, skills: { 'writing-ticks': { version: '1.0.0', ownerHandle: 'theangrypit', installedAt: 5 } } });
    await write(path.join(state, 'workspace', 'skills', 'writing-ticks', 'SKILL.md'), '---\nname: writing-ticks\n---\n');
    await write(path.join(state, 'workspace', 'skills', 'writing-ticks', '.clawhub', 'origin.json'), { version: 1, registry: 'https://clawhub.ai', slug: 'writing-ticks', installedAt: 7 });
    await write(path.join(state, 'workspace-agent-alpha', 'skills', 'review-pr', 'SKILL.md'), '---\nname: review-pr\n---\n');
    await write(path.join(state, 'workspace-agent-alpha', 'skills', 'review-pr', '.openclaw', 'source-origin.json'), { version: 1, source: 'path', spec: '/somewhere', slug: 'review-pr', installedAt: 9 });
    await write(path.join(state, 'workspace-agent-alpha', 'skills', 'hand-made', 'SKILL.md'), '---\nname: hand-made\n---\n');
    await write(path.join(state, 'workspace-agent-alpha', 'skills', '.hidden', 'SKILL.md'), 'x');
    await write(path.join(state, 'not-a-workspace', 'skills', 'nope', 'SKILL.md'), 'x');

    const gateway = path.join(home, 'gateway');
    await prepareGatewayDir(gateway);
    const store = await UsageStore.openWritable(gateway);
    store.recordSkillChange({ host: 'openclaw', action: 'created', source: 'clawhub', name: 'writing-ticks', workspace: 'workspace', agents: ['agent-gamma'], version: '1.0.0', content_sha256: null }, 1_000);
    store.recordSkillChange({ host: 'openclaw', action: 'updated', source: 'clawhub', name: 'writing-ticks', workspace: 'workspace', agents: ['agent-gamma'], version: '1.0.1', content_sha256: null }, Date.now());
    store.recordSkillChange({ host: 'claude', action: 'created', source: 'plugin', name: 'elsewhere', workspace: null, agents: [], version: null, content_sha256: null }, Date.now());
    store.close();

    const fleet = await buildFleet({ vaultRoot: vault, gatewayDir: gateway, home });
    const openclaw = fleet.harnesses.find((h) => h.host === 'openclaw')!;
    assert.equal(openclaw.observed, false, 'its shared skills folder is not there; its workspaces are');
    assert.deepEqual(openclaw.installed, [
      { name: 'writing-ticks', workspace: 'workspace', origin: 'clawhub', slug: 'writing-ticks', owner: 'theangrypit', version: '1.0.0', installed_at: 7, relation: null },
      { name: 'hand-made', workspace: 'workspace-agent-alpha', origin: 'unknown', slug: null, owner: null, version: null, installed_at: null, relation: null },
      { name: 'review-pr', workspace: 'workspace-agent-alpha', origin: 'path', slug: 'review-pr', owner: null, version: null, installed_at: 9, relation: 'variant' },
    ]);
    assert.deepEqual(openclaw.changes.map((c) => [c.action, c.version]), [['updated', '1.0.1']], 'newest first, inside the usage window, this harness only');
    assert.deepEqual(fleet.harnesses.filter((h) => h.host !== 'openclaw').flatMap((h) => h.installed), []);
  });
});

test('a workspace copy of a vault skill says whether it is the same text, an older one, or a variant', async () => {
  await withHome(async (home, vault) => {
    const skills = path.join(home, '.openclaw', 'workspace', 'skills');
    const copy = async (name: string, text: string | null, writtenSecondsAgo: number) => {
      const dir = path.join(skills, name);
      await fs.mkdir(dir, { recursive: true });
      if (text === null) return;
      await fs.writeFile(path.join(dir, 'SKILL.md'), text);
      const when = new Date(Date.now() - writtenSecondsAgo * 1000);
      await fs.utimes(path.join(dir, 'SKILL.md'), when, when);
    };
    const held = (folder: string) => fs.readFile(path.join(vault, folder, 'SKILL.md'), 'utf8');
    const vaultWritten = new Date(Date.now() - 3600 * 1000);
    for (const folder of ['design-polish', 'review-pr', 'mystery']) await fs.utimes(path.join(vault, folder, 'SKILL.md'), vaultWritten, vaultWritten);

    await copy('design-polish', await held('design-polish'), 7200);
    await copy('review-pr', 'an older review-pr\n', 7200);
    await copy('mystery', 'mystery, edited since\n', 60);
    await fs.mkdir(path.join(home, '.openclaw', 'workspace-agent-alpha', 'skills'), { recursive: true });
    await fs.cp(path.join(skills, 'review-pr'), path.join(home, '.openclaw', 'workspace-agent-alpha', 'skills', 'review-pr'), { recursive: true });
    await fs.mkdir(path.join(home, '.openclaw', 'workspace-agent-alpha', 'skills', 'review-pr', '.clawhub'));
    await fs.writeFile(path.join(home, '.openclaw', 'workspace-agent-alpha', 'skills', 'review-pr', '.clawhub', 'origin.json'), JSON.stringify({ slug: 'review-pr' }));
    await fs.utimes(path.join(home, '.openclaw', 'workspace-agent-alpha', 'skills', 'review-pr', 'SKILL.md'), new Date(0), new Date(0));
    await fs.mkdir(path.join(home, '.openclaw', 'workspace-agent-beta', 'skills', 'mystery'), { recursive: true });

    const fleet = await buildFleet({ vaultRoot: vault, home });
    assert.deepEqual(fleet.harnesses.find((h) => h.host === 'openclaw')!.installed.map((row) => [row.workspace, row.name, row.relation]), [
      ['workspace', 'design-polish', 'same'],
      ['workspace', 'mystery', 'variant'],
      ['workspace', 'review-pr', 'stale'],
      ['workspace-agent-alpha', 'review-pr', 'variant'],
      ['workspace-agent-beta', 'mystery', 'unknown'],
    ], 'a ClawHub install keeps its own versions, so an older one is still a variant; a folder without SKILL.md cannot be judged');
  });
});
