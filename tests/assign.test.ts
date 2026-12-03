import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assignCommand, type AssignOptions } from '../src/gateway/assign-command.js';
import { fakeOpenclawSource } from './fixtures/fake-openclaw.js';

type Env = { gateway: string; state: string; run: (action: string, extra?: Partial<AssignOptions>) => ReturnType<typeof assignCommand> };

const catalog = [
  { name: 'canvas', description: 'Draw on a canvas.' },
  { name: 'clawhub', description: 'Install skills from ClawHub.' },
  { name: 'notes', description: 'Keep notes.' },
];

async function withEnv(run: (env: Env) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'assign-')));
  const vault = path.join(base, 'vault');
  await fs.mkdir(path.join(vault, 'review-pr'), { recursive: true });
  await fs.writeFile(path.join(vault, 'review-pr', 'SKILL.md'), '---\nname: review-pr\ndescription: Review a PR\n---\nbody\n');
  const state = path.join(base, 'state');
  await fs.mkdir(state);
  await fs.writeFile(path.join(state, 'openclaw.json'), JSON.stringify({ agents: { entries: { main: {}, 'agent-alpha': { skills: ['canvas'] }, 'agent-gamma': { name: 'Agent Gamma' } } } }));
  const bin = path.join(base, 'openclaw');
  await fs.writeFile(bin, fakeOpenclawSource(process.execPath), { mode: 0o755 });
  const gateway = path.join(base, 'gateway');
  process.env.FAKE_OPENCLAW_SKILLS = JSON.stringify(catalog);
  try {
    await run({
      gateway, state,
      run: (action, extra = {}) => assignCommand({ gatewayDir: gateway, harness: 'openclaw', action, agent: null, names: [], vaultRoot: vault, openclawState: state, openclawBin: bin, apply: false, ...extra }),
    });
  } finally {
    delete process.env.FAKE_OPENCLAW_SKILLS;
    delete process.env.FAKE_OPENCLAW_FAIL;
    await fs.rm(base, { recursive: true, force: true });
  }
}

const ownList = async (state: string, agent: string) => {
  const config = JSON.parse(await fs.readFile(path.join(state, 'openclaw.json'), 'utf8'));
  return config.agents.entries[agent].skills ?? null;
};

test('show lists every agent, where its skills come from, and what they cost in its prompt', async () => {
  await withEnv(async ({ run }) => {
    const shown = await run('show');
    assert.equal(shown.status, 'ok');
    const all = catalog.reduce((n, s) => n + s.description.length, 0);
    assert.deepEqual(shown.agents, [
      { agent: 'agent-alpha', list: 'own', own_list: 1, visible: 1, prompt_chars: 'Draw on a canvas.'.length, vault_visible: 0 },
      { agent: 'agent-gamma', list: 'all', visible: 4, prompt_chars: all, vault_visible: 1 },
      { agent: 'main', list: 'all', visible: 4, prompt_chars: all, vault_visible: 1 },
    ]);
    const one = await run('show', { agent: 'agent-alpha' });
    assert.deepEqual((one.agents as Array<{ skills: string[]; vault_hidden: string[] }>)[0]!.skills, ['canvas']);
    assert.deepEqual((one.agents as Array<{ skills: string[]; vault_hidden: string[] }>)[0]!.vault_hidden, ['review-pr']);
    assert.equal((await run('show', { agent: 'ghost' })).reason, 'unknown_agent');
  });
});

test('taking a skill from an agent with no list writes the whole set it sees, vault skills included, less that skill; nothing changes without --apply', async () => {
  await withEnv(async ({ run, state }) => {
    const preview = await run('take', { agent: 'agent-gamma', names: ['clawhub'] });
    assert.equal(preview.status, 'preview');
    assert.deepEqual([preview.added, preview.removed], [[], ['clawhub']]);
    assert.deepEqual(preview.after, { list: 'own', own_list: 3, visible: 3, prompt_chars: 'Draw on a canvas.'.length + 'Keep notes.'.length });
    assert.equal(await ownList(state, 'agent-gamma'), null, 'a preview changes nothing');

    const applied = await run('take', { agent: 'agent-gamma', names: ['clawhub'], apply: true });
    assert.equal(applied.reason, 'applied');
    assert.deepEqual(await ownList(state, 'agent-gamma'), ['canvas', 'notes', 'review-pr'], 'the vault skill it saw stays');
    assert.equal(((await run('show', { agent: 'agent-gamma' })).agents as Array<{ vault_visible: number }>)[0]!.vault_visible, 1);
    assert.equal((await run('take', { agent: 'agent-gamma', names: ['clawhub'], apply: true })).reason, 'nothing_to_change', 'running it again changes nothing');
  });
});

test('a give or take that would not change what an agent sees writes nothing, and take refuses names nobody has', async () => {
  await withEnv(async ({ run, state }) => {
    assert.equal((await run('give', { agent: 'main', names: ['notes'], apply: true })).reason, 'nothing_to_change');
    assert.equal((await run('take', { agent: 'agent-alpha', names: ['notes'], apply: true })).reason, 'nothing_to_change');
    assert.equal((await run('take', { agent: 'main', names: ['typo'], apply: true })).reason, 'unknown_skill');
    assert.equal(await ownList(state, 'main'), null, 'main still follows the default');
  });
});

test('give adds to an own list, takes vault skills OpenClaw does not list, and refuses names nobody has', async () => {
  await withEnv(async ({ run, state }) => {
    assert.equal((await run('give', { agent: 'agent-alpha', names: ['review-pr', 'notes'], apply: true })).reason, 'applied');
    assert.deepEqual(await ownList(state, 'agent-alpha'), ['canvas', 'notes', 'review-pr']);
    const unknown = await run('give', { agent: 'agent-alpha', names: ['no-such-skill'] });
    assert.deepEqual([unknown.status, unknown.reason, unknown.names], ['blocked', 'unknown_skill', ['no-such-skill']]);
    assert.equal((await run('give', { agent: 'a.b', names: ['notes'] })).reason, 'agent_id_unsupported');
    assert.equal((await run('give', { names: ['notes'] })).reason, 'agent_required');
  });
});

test('undo puts the previous list back, one change at a time, and refuses when the list was changed since', async () => {
  await withEnv(async ({ run, state }) => {
    await run('give', { agent: 'agent-alpha', names: ['notes'], apply: true });
    await run('inherit', { agent: 'agent-alpha', apply: true });
    assert.equal(await ownList(state, 'agent-alpha'), null);

    assert.equal((await run('undo')).status, 'preview');
    assert.equal((await run('undo', { apply: true })).reason, 'undone');
    assert.deepEqual(await ownList(state, 'agent-alpha'), ['canvas', 'notes']);
    assert.equal((await run('undo', { apply: true })).reason, 'undone');
    assert.deepEqual(await ownList(state, 'agent-alpha'), ['canvas']);
    assert.equal((await run('undo', { apply: true })).reason, 'nothing_to_undo');

    await run('take', { agent: 'agent-alpha', names: ['canvas'], apply: true });
    const config = JSON.parse(await fs.readFile(path.join(state, 'openclaw.json'), 'utf8'));
    config.agents.entries['agent-alpha'].skills = ['clawhub'];
    await fs.writeFile(path.join(state, 'openclaw.json'), JSON.stringify(config));
    assert.equal((await run('undo', { apply: true })).reason, 'changed_since');
  });
});

test('undo does not bring back an agent that was removed since', async () => {
  await withEnv(async ({ run, state }) => {
    await run('inherit', { agent: 'agent-alpha', apply: true });
    const config = JSON.parse(await fs.readFile(path.join(state, 'openclaw.json'), 'utf8'));
    delete config.agents.entries['agent-alpha'];
    await fs.writeFile(path.join(state, 'openclaw.json'), JSON.stringify(config));
    assert.equal((await run('undo', { apply: true })).reason, 'agent_removed');
    assert.equal(JSON.parse(await fs.readFile(path.join(state, 'openclaw.json'), 'utf8')).agents.entries['agent-alpha'], undefined);
  });
});

test('a journal line cut short by a crash is skipped, and the next change starts on a line of its own', async () => {
  await withEnv(async ({ run, state, gateway }) => {
    await run('give', { agent: 'agent-alpha', names: ['notes'], apply: true });
    await fs.appendFile(path.join(gateway, 'assignments', 'openclaw.jsonl'), '{"id":"cut-sh');
    await run('give', { agent: 'agent-alpha', names: ['review-pr'], apply: true });
    const undone = await run('undo', { apply: true });
    assert.deepEqual([undone.reason, undone.journal_lines_skipped], ['undone', 1]);
    assert.equal((await run('undo', { apply: true })).reason, 'undone');
    assert.deepEqual(await ownList(state, 'agent-alpha'), ['canvas']);
  });
});

test('a write OpenClaw refuses is reported with its words, and undo skips the change that never happened', async () => {
  await withEnv(async ({ run, state }) => {
    process.env.FAKE_OPENCLAW_FAIL = 'config-write-rejected';
    const refused = await run('inherit', { agent: 'agent-alpha', apply: true });
    delete process.env.FAKE_OPENCLAW_FAIL;
    assert.deepEqual([refused.status, refused.reason], ['blocked', 'openclaw_rejected_write']);
    assert.match(String(refused.openclaw), /^Config write rejected: .*size-drop/);
    assert.deepEqual(await ownList(state, 'agent-alpha'), ['canvas']);
    assert.equal((await run('undo', { apply: true })).reason, 'nothing_to_undo');
  });
});

test('only OpenClaw for now, and show takes no --apply', async () => {
  await withEnv(async ({ run }) => {
    assert.equal((await run('show', { harness: 'codex' })).reason, 'harness_not_supported');
    assert.equal((await run('show', { apply: true })).reason, 'nothing_to_apply');
    assert.equal((await run('give', { agent: 'agent-gamma' })).reason, 'skill_names_required');
  });
});
