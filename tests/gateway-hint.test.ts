import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { startGateway } from '../src/gateway/server.js';
import { maxSkillNameChars } from '../src/vault/skill-name.js';
import { cli, post, rpc } from './fixtures/gateway.js';
import { fakeSystemOne, privateKey, type Answering } from './fixtures/system-one.js';

const hintMethod = 'theangryskills/hint';
const hintRecordMethod = 'theangryskills/hint_record';

type Harness = { token: string };
type Ctx = {
  port: number;
  gatewayDir: string;
  model: Awaited<ReturnType<typeof fakeSystemOne>>;
  harness: Harness;
  other: Harness;
  hint: (params: unknown, who?: Harness) => Promise<any>;
  requests: () => string[];
};

async function withHintGateway(answer: Answering & { hold?: Promise<void> }, run: (ctx: Ctx) => Promise<void>, extraSkills: Array<[folder: string, name: string, description: string]> = []) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-hint-'));
  const vault = path.join(base, 'vault');
  const gatewayDir = path.join(base, 'gateway');
  for (const [folder, name, description] of [['folder-alpha', 'alpha-design', 'Polish landing page typography and layout'], ['beta-security', 'beta-security', 'Audit authentication flows'], ...extraSkills]) {
    await fs.mkdir(path.join(vault, folder!), { recursive: true });
    await fs.writeFile(path.join(vault, folder!, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
  }
  const enroll = (host: string): Harness => {
    const enrolled = cli(['enroll', '--gateway-dir', gatewayDir, '--mode', 'owner-vault', '--host', host, '--vault-root', vault]);
    assert.equal(enrolled.exit, 0, JSON.stringify(enrolled.body));
    return { token: enrolled.body.token };
  };
  const harness = enroll('openclaw');
  const other = enroll('codex');
  const model = await fakeSystemOne(answer);
  const configured = cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', await privateKey(), '--base-url', model.url]);
  assert.equal(configured.exit, 0, JSON.stringify(configured.body));
  const gateway = await startGateway({ gatewayDir, port: 0 });
  try {
    await run({
      port: gateway.port, gatewayDir, model, harness, other,
      hint: async (params, who = harness) => (await post(gateway.port, rpc(hintMethod, params), { token: who.token })).json.result,
      requests: () => [...new Set(model.seen.map((r) => r.body.state.request as string))],
    });
  } finally {
    await gateway.close();
    await model.close();
    await fs.rm(base, { recursive: true, force: true });
  }
}

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(condition(), 'condition not reached');
};

test('a harness over its concurrent hint limit is told hint_busy and its request never reaches the paid model', async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await withHintGateway({ pick: 'alpha-design', hold }, async ({ hint, other, requests }) => {
    const asks = Array.from({ length: 5 }, (_, i) => ({ message: `make landing page ${i} nicer` }));
    const pending = asks.map((params) => hint(params).then((result) => ({ params, result })));
    const refused = await Promise.race(pending);
    assert.deepEqual(refused.result, { status: 'unavailable', reason: 'hint_busy' }, 'the fifth at once is refused while the model is still answering the others');
    await until(() => requests().length === 4);
    assert.ok(!requests().includes(refused.params.message), 'the refused request was never sent to the model');

    const otherPending = hint({ message: 'audit login 0' }, other);
    await until(() => requests().includes('audit login 0'));
    release();
    const settled = await Promise.all(pending);
    assert.deepEqual(settled.map((s) => s.result.status).sort(), ['ok', 'ok', 'ok', 'ok', 'unavailable']);
    assert.ok(!requests().includes(refused.params.message), 'and never afterwards');
    assert.equal((await otherPending).status, 'ok', 'another harness has its own slots');
    assert.equal((await hint({ message: refused.params.message })).status, 'ok', 'a finished hint frees its slot');
  });
});

test('a harness may start 60 hints a minute: the 61st is refused without a model call, and the window moves on', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  try {
    await withHintGateway({ isTask: 0.05 }, async ({ hint, model }) => {
      for (let i = 0; i < 60; i += 1) assert.equal((await hint({ message: `thanks ${i}` })).status, 'ok', `hint ${i + 1}`);
      const sent = model.seen.length;
      assert.deepEqual(await hint({ message: 'thanks 60' }), { status: 'unavailable', reason: 'hint_busy' });
      assert.equal(model.seen.length, sent, 'the refused hint cost no model call');
      mock.timers.tick(30_000);
      assert.equal((await hint({ message: 'thanks 61' })).reason, 'hint_busy', 'half a minute later it is still the same minute');
      mock.timers.tick(31_000);
      assert.equal((await hint({ message: 'thanks 62' })).status, 'ok', 'a minute after the first it may start again');
    });
  } finally { mock.timers.reset(); }
});

test('a hint request with no message is refused before the model is asked', async () => {
  await withHintGateway({ pick: 'alpha-design' }, async ({ hint, model }) => {
    for (const params of [undefined, {}, { message: '' }, { message: '  \n' }, { message: 7 }, [], 'make fonts nicer']) {
      assert.deepEqual(await hint(params), { status: 'invalid_request', reason: 'message_required' }, JSON.stringify(params));
    }
    assert.equal(model.seen.length, 0, 'none of them reached the paid model');
    assert.equal((await hint({ message: 'make the landing page fonts nicer' })).skill, 'alpha-design', 'a real request is answered');
  });
});

test('a hint request names what its conversation was already hinted; junk entries and entries past the bound are ignored', async () => {
  await withHintGateway({ pick: 'alpha-design' }, async ({ hint }) => {
    const message = 'check the landing page';
    const filler = (count: number) => Array.from({ length: count }, (_, i) => `other-skill-${i}`);
    const offered = (seen: unknown) => hint({ message, seen });
    const quiet = (answer: any) => ({ status: answer.status, action: answer.action, why: answer.why });

    assert.equal((await offered(undefined)).action, 'hint', 'a conversation with nothing seen is offered the skill');
    assert.deepEqual(quiet(await offered({ hinted: ['alpha-design'] })), { status: 'ok', action: 'quiet', why: 'already_hinted' });
    assert.deepEqual(quiet(await offered({ hinted: [7, null, {}, 'alpha-design'], loaded: 'beta-security' })), { status: 'ok', action: 'quiet', why: 'already_hinted' }, 'junk beside a real name does not hide it');
    assert.equal((await offered({ hinted: [...filler(99), 'alpha-design'] })).action, 'quiet', 'the hundredth name counts');
    assert.equal((await offered({ hinted: [...filler(100), 'alpha-design'] })).action, 'hint', 'the hundred and first does not');
    for (const shape of [['alpha-design'], 'alpha-design', { hinted: 'alpha-design' }, { hinted: { 0: 'alpha-design' } }]) {
      assert.equal((await offered(shape)).action, 'hint', `${JSON.stringify(shape)} says nothing about what was hinted`);
    }
    assert.equal((await offered({ loaded: ['alpha-design'] })).why, 'already_loaded');
  });
});

for (const length of [129, maxSkillNameChars]) {
  test(`a skill named ${length} characters is hinted once and then suppressed once its conversation has seen it`, async () => {
    const name = `long-${'x'.repeat(length - 5)}`;
    assert.equal(name.length, length);
    await withHintGateway({ pick: name }, async ({ hint }) => {
      const message = 'polish the landing page typography';
      const first = await hint({ message });
      assert.deepEqual({ status: first.status, action: first.action, skill: first.skill }, { status: 'ok', action: 'hint', skill: name }, 'the long-named skill is offered');
      const again = await hint({ message, seen: { hinted: [first.skill], loaded: [] } });
      assert.deepEqual({ action: again.action, why: again.why }, { action: 'quiet', why: 'already_hinted' }, 'asked again with it seen, it is not offered again');
      assert.equal((await hint({ message, seen: { hinted: [], loaded: [first.skill] } })).why, 'already_loaded', 'and the same once it is loaded');
    }, [['folder-long', name, 'Polish landing page typography and layout in every detail']]);
  });
}

test('a hint record with an unknown action is refused and stored nowhere; a known one is stored', async () => {
  await withHintGateway({ pick: 'alpha-design' }, async ({ port, gatewayDir, harness }) => {
    const record = async (action: unknown) => (await post(port, rpc(hintRecordMethod, { action, rubric_version: 'skill-hint-test' }), { token: harness.token })).json.result;
    for (const action of [undefined, 'drop table', 7, 'Hint']) {
      assert.deepEqual(await record(action), { status: 'invalid_request', reason: 'action_required' }, JSON.stringify(action));
    }
    const stats = () => cli(['hint', '--gateway-dir', gatewayDir, '--action', 'stats']).body;
    assert.equal(stats().skipped, 0);
    assert.deepEqual(await record('skipped'), { status: 'ok' });
    await until(() => stats().skipped === 1);
    assert.equal(stats().decisions, 0, 'a skip is not a decision');
  });
});
