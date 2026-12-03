import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { cli, startDaemon } from './fixtures/gateway.js';
import { UsageStore } from '../src/gateway/usage.js';
import { answerAll, fakeSystemOne, privateKey, type Answering } from './fixtures/system-one.js';

type Tool = { name: string; execute: (callId: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; details: any }> };
type Use = { skillFile: string; skillName: string; skillSource: string };
type Decide = (input: any, options: any) => Promise<any>;
type Hook = (event: any, ctx: any) => Promise<any>;
type Ctx = { tools: Record<string, Tool>; uses: Use[]; vault: string; tokenFile: string; registration: { names: string[]; promptGuidance: string }; stopGateway: () => Promise<void>; failRecording: () => void; pluginConfig: Record<string, unknown>; hooks: Record<string, { handler: Hook; options: any }>; decide: { set: (fn: Decide | null) => void; calls: Array<{ input: any; options: any }> }; port: number; gatewayDir: string; memory: Map<string, { useCount: number; lastUsedAtMs: number }>; untracked: () => void; runtimeSkills: any; toolsFor: (agentId: string, extra?: Record<string, unknown>) => Record<string, Tool>; setConfig: (config: unknown) => void };

const pluginUrl = pathToFileURL(path.resolve('integrations/openclaw/index.js')).href;
const manifestPath = path.resolve('integrations/openclaw/openclaw.plugin.json');

/** A real gateway over a temp vault, and the plugin registered against a fake OpenClaw api that records `recordUsed`. */
async function withPlugin(run: (ctx: Ctx) => Promise<void>) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'openclaw-plugin-'));
  const vault = path.join(base, 'vault');
  const dir = path.join(base, 'gateway');
  const tokenFile = path.join(base, 'harness.token');
  const write = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  // The folder name differs from the skill name: the recorded path must follow the folder.
  await write(path.join(vault, 'folder-alpha', 'SKILL.md'), '---\nname: alpha-design\ndescription: Polish landing page typography and layout\n---\n# Alpha\nalphabodycanary\n');
  await write(path.join(vault, 'folder-alpha', 'refs', 'guide.md'), 'guide text');
  await write(path.join(vault, 'beta-security', 'SKILL.md'), '---\nname: beta-security\ndescription: Audit authentication flows\n---\nbetabodycanary\n');

  const enrolled = cli(['enroll', '--gateway-dir', dir, '--mode', 'owner-vault', '--host', 'openclaw', '--vault-root', vault]);
  assert.equal(enrolled.exit, 0, JSON.stringify(enrolled.body));
  await fs.writeFile(tokenFile, `${enrolled.body.token}\n`, { mode: 0o600 });
  const daemon = await startDaemon(dir);
  let stopped = false;
  const stopGateway = async () => {
    if (stopped) return;
    stopped = true;
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
  };

  const uses: Use[] = [];
  let recordingFails = false;
  let factory: ((ctx: { agentId: string; sessionId?: unknown }) => Tool[]) | undefined;
  let registration: Ctx['registration'] | undefined;
  const hooks: Ctx['hooks'] = {};
  let decideFn: Decide | null = null;
  const decideCalls: Ctx['decide']['calls'] = [];
  const memory: Ctx['memory'] = new Map();
  let tracked = true;
  const runtimeSkills: any = {
    recordUsed: (use: Use) => { if (recordingFails) throw new Error('recorder unavailable'); uses.push(use); return true; },
    readUsage: async ({ skillFiles }: { skillFiles: string[] }) => ({ tracked, usage: new Map(skillFiles.flatMap((file) => memory.has(file) ? [[file, memory.get(file)!]] : [])) }),
  };
  const api: any = {
    config: {},
    pluginConfig: { gatewayUrl: `http://127.0.0.1:${daemon.port}/mcp`, tokenFile, vaultRoot: vault },
    runtime: {
      skills: runtimeSkills,
      agent: { resolveAgentWorkspaceDir: (_cfg: unknown, agentId: string) => (agentId === 'agent-gamma' ? '/oc/workspace' : `/oc/workspace-${agentId}`) },
      decisions: { evaluate: (input: any, options: any) => { decideCalls.push({ input, options }); return decideFn ? decideFn(input, options) : Promise.resolve({ status: 'unavailable' }); } },
    },
    logger: { warn: () => {}, info: () => {} },
    registerTool: (made: typeof factory, options: Ctx['registration']) => { factory = made; registration = options; },
    on: (name: string, handler: Hook, options: any) => { hooks[name] = { handler, options }; },
  };
  const plugin = (await import(pluginUrl)).default;
  plugin.register(api);
  const toolsFor = (agentId: string, extra: Record<string, unknown> = {}) => Object.fromEntries(factory!({ agentId, ...extra }).map((tool) => [tool.name, tool]));
  const tools = toolsFor('agent-gamma');
  try {
    await run({ tools, uses, vault, tokenFile, registration: registration!, stopGateway, failRecording: () => { recordingFails = true; }, pluginConfig: api.pluginConfig, hooks, decide: { set: (fn) => { decideFn = fn; }, calls: decideCalls }, port: daemon.port, gatewayDir: dir, memory, untracked: () => { tracked = false; }, runtimeSkills, toolsFor, setConfig: (config) => { api.config = config; } });
  } finally {
    await stopGateway();
    await fs.rm(base, { recursive: true, force: true });
  }
}

const search = async (tools: Ctx['tools'], query: string) => (await tools.vault_search!.execute('c', { query })).details;

test('the plugin registers exactly the tools its manifest declares, with guidance that sends agents to the vault', async () => {
  await withPlugin(async ({ tools, registration }) => {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    assert.equal(manifest.id, 'theangry-skills');
    assert.deepEqual([...registration.names].sort(), [...manifest.contracts.tools].sort());
    assert.deepEqual(Object.keys(tools).sort(), [...manifest.contracts.tools].sort());
    assert.match(registration.promptGuidance, /vault_search/);
    assert.match(registration.promptGuidance, /vault_load/);
    assert.match(registration.promptGuidance, /vault_read/);
    assert.match(registration.promptGuidance, /next/);
    // not required by the schema: OpenClaw validates the whole object on each 'config set', so required keys could never be set one by one
    assert.deepEqual(Object.keys(manifest.configSchema.properties).sort(), ['gatewayUrl', 'hint', 'hintLog', 'hintSource', 'tokenFile', 'vaultRoot']);
    assert.equal(manifest.configSchema.required, undefined);
  });
});

test('vault_search finds a skill and returns the gateway answer as text and details', async () => {
  await withPlugin(async ({ tools, uses }) => {
    const reply = await tools.vault_search!.execute('c', { query: 'landing page typography' });
    assert.equal(reply.details.status, 'ok');
    assert.deepEqual(reply.details.candidates.map((c: { name: string }) => c.name), ['alpha-design']);
    assert.deepEqual(JSON.parse(reply.content[0]!.text), reply.details);
    assert.equal(uses.length, 0, 'searching is not using a skill');
  });
});

test('vault_load by name and by handle returns the body and records each load once in OpenClaw skill memory', async () => {
  await withPlugin(async ({ tools, uses, vault }) => {
    const byName = (await tools.vault_load!.execute('c', { name: 'alpha-design' })).details;
    assert.equal(byName.status, 'ok');
    assert.match(byName.body, /alphabodycanary/);
    assert.equal(uses.length, 1);

    const handle = (await search(tools, 'landing page typography')).candidates[0].handle;
    const byHandle = (await tools.vault_load!.execute('c', { handle })).details;
    assert.match(byHandle.body, /alphabodycanary/);
    assert.equal(uses.length, 2, 'one record per successful load');

    const expected = { skillFile: path.join(vault, 'folder-alpha', 'SKILL.md'), skillName: 'alpha-design', skillSource: 'workspace' };
    assert.deepEqual(uses, [expected, expected]);
    assert.ok(path.isAbsolute(uses[0]!.skillFile));
    assert.match(await fs.readFile(uses[0]!.skillFile, 'utf8'), /alphabodycanary/, 'the recorded path is the real SKILL.md');
  });
});

test('a failed load keeps the gateway reason and next and records nothing', async () => {
  await withPlugin(async ({ tools, uses }) => {
    const missing = (await tools.vault_load!.execute('c', { name: 'no-such-skill' })).details;
    assert.equal(missing.status, 'not_found');
    assert.equal(missing.reason, 'unknown_name');
    assert.equal(typeof missing.next, 'string');
    const empty = (await tools.vault_load!.execute('c', {})).details;
    assert.equal(empty.status, 'invalid_request');
    assert.equal(typeof empty.next, 'string');
    assert.equal(uses.length, 0);
  });
});

test('a recorder that fails never fails the load', async () => {
  await withPlugin(async ({ tools, uses, failRecording }) => {
    failRecording();
    const loaded = (await tools.vault_load!.execute('c', { name: 'alpha-design' })).details;
    assert.equal(loaded.status, 'ok');
    assert.match(loaded.body, /alphabodycanary/);
    assert.equal(uses.length, 0);
  });
});

test('vault_usage lists the vault skills OpenClaw saw used, most used first, by skill name', async () => {
  await withPlugin(async ({ tools, vault, memory }) => {
    memory.set(path.join(vault, 'beta-security', 'SKILL.md'), { useCount: 5, lastUsedAtMs: Date.UTC(2026, 10, 2) });
    memory.set(path.join(vault, 'folder-alpha', 'SKILL.md'), { useCount: 2, lastUsedAtMs: Date.UTC(2026, 10, 3) });
    memory.set('/somewhere/else/other-skill/SKILL.md', { useCount: 99, lastUsedAtMs: Date.UTC(2026, 10, 4) });
    const report = (await tools.vault_usage!.execute('c', {})).details;
    assert.equal(report.status, 'ok');
    assert.equal(report.tracked, true);
    assert.equal(report.vault_skills, 2);
    assert.deepEqual(report.skills, [
      { name: 'beta-security', uses: 5, last_used_at: '2026-11-02T00:00:00.000Z' },
      { name: 'alpha-design', uses: 2, last_used_at: '2026-11-03T00:00:00.000Z' },
    ]);
    const top = (await tools.vault_usage!.execute('c', { limit: 1 })).details;
    assert.equal(top.used_skills, 2);
    assert.deepEqual(top.skills.map((skill: { name: string }) => skill.name), ['beta-security']);
  });
});

test('vault_usage says when this OpenClaw does not save skill use, or cannot read it', async () => {
  await withPlugin(async ({ tools, untracked, runtimeSkills }) => {
    untracked();
    const report = (await tools.vault_usage!.execute('c', {})).details;
    assert.equal(report.tracked, false);
    assert.match(report.note, /only the Gateway/);
    assert.deepEqual(report.skills, []);
    delete runtimeSkills.readUsage;
    const old = (await tools.vault_usage!.execute('c', {})).details;
    assert.equal(old.status, 'unavailable');
    assert.equal(typeof old.next, 'string');
  });
});

test('vault_read returns a file the loaded skill lists', async () => {
  await withPlugin(async ({ tools }) => {
    const loaded = (await tools.vault_load!.execute('c', { name: 'alpha-design' })).details;
    const guide = loaded.resources.find((r: { path: string }) => r.path === 'refs/guide.md');
    const file = (await tools.vault_read!.execute('c', { handle: guide.handle })).details;
    assert.equal(file.status, 'ok');
    assert.equal(file.content, 'guide text');
    const gone = (await tools.vault_read!.execute('c', { handle: 'r:' + '0'.repeat(24) })).details;
    assert.equal(gone.status, 'not_found');
    assert.equal(typeof gone.next, 'string');
  });
});

test('a missing token file is a clear error that names the file, not a stack trace', async () => {
  await withPlugin(async ({ tools, tokenFile, uses }) => {
    await fs.rm(tokenFile);
    await assert.rejects(tools.vault_load!.execute('c', { name: 'alpha-design' }), (error: Error) => {
      assert.match(error.message, new RegExp(`token file ${tokenFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.ok(!/\n\s+at /.test(String(error.stack)), 'no stack frames for the agent');
      return true;
    });
    assert.equal(uses.length, 0);
  });
});

test('a wrong token is reported as a refused token', async () => {
  await withPlugin(async ({ tools, tokenFile }) => {
    await fs.writeFile(tokenFile, 'not-the-token\n');
    await assert.rejects(tools.vault_search!.execute('c', { query: 'design' }), /refused the token/);
  });
});

test('a stopped gateway is a clear error that says what to start', async () => {
  await withPlugin(async ({ tools, stopGateway, uses }) => {
    await stopGateway();
    await assert.rejects(tools.vault_load!.execute('c', { name: 'alpha-design' }), (error: Error) => {
      assert.match(error.message, /Cannot reach the TheAngrySkills gateway/);
      assert.match(error.message, /Start the local gateway using the macOS install guide [(]docs\/install[.]md[)]/);
      return true;
    });
    assert.equal(uses.length, 0);
  });
});

test('without a vault folder on this machine (a remote gateway) a load is recorded under a stand-in path per skill', async () => {
  await withPlugin(async ({ tools, uses, pluginConfig }) => {
    delete pluginConfig.vaultRoot;
    const loaded = (await tools.vault_load!.execute('c1', { name: 'alpha-design' })).details;
    assert.equal(loaded.status, 'ok');
    assert.match(loaded.body, /alphabodycanary/);
    assert.deepEqual(uses, [{ skillFile: '/theangryskills-vault/folder-alpha/SKILL.md', skillName: 'alpha-design', skillSource: 'workspace' }]);
  });
});

// --- the skill hint ---------------------------------------------------------------------------------------------------------------

const answering = (a: Answering) => async (input: any) => ({ status: 'ok', result: { model: 'jev-test', answers: answerAll(input.questions, a, (p) => ({ type: 'boolean', probabilityTrue: p })) } });
const gateKeys = ['is_task', 'missing_context', 'named', 'prose'];
const turn = (text: string, extra: Record<string, unknown> = {}) => ({ prompt: text, messages: [{ role: 'user', content: text }], currentUserMessage: text, ...extra });

test('the plugin registers a before_prompt_build hook, with a timeout, and the manifest asks for conversation access', async () => {
  await withPlugin(async ({ hooks }) => {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    assert.deepEqual(manifest.contracts.conversationAccess, ['read']);
    assert.equal(typeof hooks.before_prompt_build?.handler, 'function');
    assert.ok(hooks.before_prompt_build!.options.timeoutMs > 0);
  });
});

test('the gateway lists the harness library by a JSON-RPC method that is not a tool', async () => {
  await withPlugin(async ({ tokenFile, port }) => {
    const token = (await fs.readFile(tokenFile, 'utf8')).trim();
    const post = async (body: unknown) => (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).json() as Promise<any>;
    const listed = await post({ jsonrpc: '2.0', id: 1, method: 'theangryskills/library' });
    assert.equal(listed.result.status, 'ok');
    assert.deepEqual(listed.result.skills.map((s: { name: string }) => s.name), ['alpha-design', 'beta-security']);
    assert.match(listed.result.skills[0].description, /typography/);
    assert.match(listed.result.revision, /^[0-9a-f]{24}$/);
    const tools = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(tools.result.tools.some((t: { name: string }) => /library/.test(t.name)), false, 'agents never see it');
    const anonymous = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'theangryskills/library' }) });
    assert.equal(anonymous.status, 401);
  });
});

test('a clear fit hints that skill by name: gates and triage in parallel with both option orders and the previous reply, then a rerank', async () => {
  await withPlugin(async ({ hooks, decide }) => {
    decide.set(answering({ pick: 'alpha-design' }));
    const out = await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer', { messages: [{ role: 'assistant', content: 'I shipped the page.' }, { role: 'user', content: 'make the landing page fonts nicer' }] }), { agentId: 'agent-gamma' });
    assert.match(out.prependContext, /`alpha-design` looks made for this request/);
    assert.match(out.prependContext, /vault_load \{"name": "alpha-design"\}/);
    assert.match(out.prependContext, /unless it does not fit what was asked/, 'the agent may set the hint aside');
    assert.equal(decide.calls.length, 3);
    const [gates, triage, rerank] = decide.calls.map((c) => c.input);
    assert.equal(decide.calls[0]!.options.agentId, 'agent-gamma');
    assert.equal(decide.calls[0]!.options.purpose, 'theangryskills.skill-hint');
    assert.deepEqual(Object.keys(gates.questions).sort(), gateKeys);
    assert.deepEqual(Object.keys(triage.questions).sort(), ['skill', 'skill_r']);
    assert.deepEqual(Object.keys(triage.questions.skill.criteria), [...Object.keys(triage.questions.skill_r.criteria)].reverse(), 'the second Choice lists the options in reverse');
    assert.deepEqual(Object.keys(rerank.questions).sort(), ['fits_0', 'fits_1', 'skill']);
    assert.match(rerank.questions.skill.criteria['alpha-design'], /typography/, 'the rerank reads the skill\'s own text');
    for (const input of [gates, triage, rerank]) {
      assert.equal(input.state.request, 'make the landing page fonts nicer');
      assert.equal(input.state.previous_reply, 'I shipped the page.');
      assert.equal(input.state.skill_library, undefined, 'the library is in the options, not the state');
    }
  });
});

test('the hint stays quiet for chat, unreadable follow-ups and requests that need no skill, and offers a menu when the rerank is unsure', async () => {
  await withPlugin(async ({ hooks, decide }) => {
    decide.set(answering({ isTask: 0.05 }));
    assert.equal(await hooks.before_prompt_build!.handler(turn('thanks!'), { agentId: 'agent-gamma' }), undefined);
    decide.set(answering({ missing: 0.9 }));
    assert.equal(await hooks.before_prompt_build!.handler(turn('yes, do it'), { agentId: 'agent-gamma' }), undefined, 'a follow-up whose referent is missing is no skill choice');
    decide.set(answering({ action: 0.1, named: 0.1 }));
    assert.equal(await hooks.before_prompt_build!.handler(turn('explain what a monad is'), { agentId: 'agent-gamma' }), undefined);
    decide.set(answering({ pick: 'alpha-design', action: 0.5, named: 0.1 }));
    assert.match((await hooks.before_prompt_build!.handler(turn('let us settle the page layout before any code'), { agentId: 'agent-gamma' })).prependContext, /alpha-design/, 'advice a generalist could not give in a few sentences still gets a skill');
    decide.set(answering({ fits: 0.1 }));
    assert.equal(await hooks.before_prompt_build!.handler(turn('name my cat'), { agentId: 'agent-gamma' }), undefined, 'no candidate does what is asked');
    const before = decide.calls.length;
    decide.set(answering({ isTask: 0.05 }));
    await hooks.before_prompt_build!.handler(turn('thanks!'), { agentId: 'agent-gamma' });
    assert.equal(decide.calls.length - before, 2, 'when the gates say no, the rerank is never asked');
    decide.set(answering({ pick: 'alpha-design', rerankP: 0.4 }));
    const unsure = await hooks.before_prompt_build!.handler(turn('check the login page'), { agentId: 'agent-gamma' });
    assert.match(unsure.prependContext, /one of these skills may fit this request: `alpha-design`, `beta-security`\. Load the one that fits/);
    decide.set(answering({ pick: 'alpha-design', rerankP: 0.4, fits: 0.45 }));
    assert.equal(await hooks.before_prompt_build!.handler(turn('check the login page'), { agentId: 'agent-gamma' }), undefined, 'no menu when no lead clearly does the job');
  });
});

test('a conversation is hinted a skill once, never one it already loaded, and a new conversation starts fresh', async () => {
  await withPlugin(async ({ hooks, decide, toolsFor }) => {
    decide.set(answering({ pick: 'alpha-design' }));
    const ask = (sessionId?: string) => hooks.before_prompt_build!.handler(turn('check the landing page'), { agentId: 'agent-gamma', ...(sessionId ? { sessionId } : {}) });
    assert.match((await ask('s1')).prependContext, /alpha-design/);
    assert.equal(await ask('s1'), undefined, 'the same conversation is not hinted the same skill twice');
    assert.match((await ask('s2')).prependContext, /alpha-design/, 'another conversation is');
    assert.match((await ask()).prependContext, /alpha-design/, 'without a session id nothing is remembered');
    assert.match((await ask()).prependContext, /alpha-design/);

    await toolsFor('agent-gamma', { sessionId: 's3' }).vault_load!.execute('c', { name: 'alpha-design' });
    assert.equal(await ask('s3'), undefined, 'a skill the conversation loaded is in its context already');

    decide.set(answering({ pick: 'alpha-design', rerankP: 0.4 }));
    const menu = await ask('s3');
    assert.match(menu.prependContext, /`beta-security`/, 'a menu keeps the leads not yet loaded');
    assert.doesNotMatch(menu.prependContext, /`alpha-design`/);
  });
});

test('a close rival that fits as well is named beside the pick, each with what it is for, and the agent picks', async () => {
  await withPlugin(async ({ hooks, decide }) => {
    decide.set(answering({ pick: 'alpha-design', rerankP: 0.6 }));
    const out = await hooks.before_prompt_build!.handler(turn('check the login page'), { agentId: 'agent-gamma' });
    assert.match(out.prependContext, /`alpha-design` \(.+\) or `beta-security` \(.+\) is made for this request\. Load the one that fits what was asked/);
  });
});

test('the hint never blocks or misleads: a failed, missing or slow decision model, or an empty request, adds nothing', async () => {
  await withPlugin(async ({ hooks, decide, pluginConfig }) => {
    decide.set(async () => ({ status: 'unavailable', reason: 'overloaded' }));
    assert.equal(await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' }), undefined, 'a failure is not "no skill fits" and not a hint');
    decide.set(async () => { throw new Error('boom'); });
    assert.equal(await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' }), undefined);
    decide.set(answering({ pick: 'alpha-design' }));
    const before = decide.calls.length;
    assert.equal(await hooks.before_prompt_build!.handler(turn('', { currentUserMessage: '' }), { agentId: 'agent-gamma' }), undefined, 'an explicit empty request is no request');
    assert.equal(decide.calls.length, before, 'and costs no call');
    pluginConfig.hint = false;
    assert.equal(await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' }), undefined, 'hint: false turns it off');
    assert.equal(decide.calls.length, before);
  });
});

test('with hintLog set, every turn leaves one line saying what the hint did, without the request text', async () => {
  await withPlugin(async ({ hooks, decide, pluginConfig }) => {
    const log = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'hint-log-')), 'hint.jsonl');
    pluginConfig.hintLog = log;
    decide.set(answering({ pick: 'alpha-design' }));
    await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma' });
    decide.set(answering({ isTask: 0.05 }));
    await hooks.before_prompt_build!.handler(turn('thanks!'), { agentId: 'agent-gamma' });
    decide.set(async () => { throw new Error('boom'); });
    await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' });
    await hooks.before_prompt_build!.handler(turn('', { currentUserMessage: '' }), { agentId: 'agent-gamma' });
    pluginConfig.hint = false;
    await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' });
    const text = await fs.readFile(log, 'utf8');
    const lines = text.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.outcome), ['hint', 'quiet', 'skipped', 'no_request', 'off']);
    assert.equal(lines[0].decision.skill, 'alpha-design');
    assert.equal(lines[0].added, true);
    assert.match(lines[2].error, /boom/);
    assert.doesNotMatch(text, /fonts nicer|thanks!/, 'the request text never reaches the log');
    pluginConfig.hintLog = path.join(log, 'not-a-dir', 'x.jsonl');
    pluginConfig.hint = true;
    decide.set(answering({ pick: 'alpha-design' }));
    assert.match((await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma' })).prependContext, /alpha-design/, 'an unwritable log never blocks the hint');
  });
});

// --- the gateway's own hint -------------------------------------------------------------------------------------------------------

async function fakePredictor(reply: unknown, delayMs = 0) {
  const seen: Array<{ auth: string | undefined; body: any }> = [];
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => { text += chunk; });
    request.on('end', () => {
      seen.push({ auth: request.headers.authorization, body: JSON.parse(text) });
      setTimeout(() => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }] }));
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  return { url, seen, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

async function awaitDecisionRows(gatewayDir: string, count: number): Promise<Array<{ action: string; why: string | null }>> {
  const { DatabaseSync } = await import('node:sqlite');
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const db = new DatabaseSync(path.join(gatewayDir, 'usage.sqlite'), { readOnly: true });
      const rows = db.prepare('SELECT action, why FROM hint_decision ORDER BY id').all() as any[];
      db.close();
      if (rows.length >= count) return rows;
    } catch (error) {
      if (!/no such table|unable to open database/.test((error as Error).message)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`fewer than ${count} rows reached the decision store`);
}

test('without a native decision model the hint comes from the gateway, same rubric and line, with the operator key sent only to the model', async () => {
  const model = await fakeSystemOne({ pick: 'alpha-design' });
  try {
    await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir }) => {
      const keyFile = await privateKey();
      const set = cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', keyFile, '--base-url', model.url]);
      assert.equal(set.exit, 0, JSON.stringify(set.body));
      assert.doesNotMatch(JSON.stringify(set.body), /ts-test-key/, 'the key is never printed');
      const log = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'hint-log-')), 'hint.jsonl');
      pluginConfig.hintLog = log;
      decide.set(async () => ({ status: 'unavailable', reason: 'credentials-unavailable' }));
      const out = await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma' });
      assert.match(out.prependContext, /`alpha-design` looks made for this request/);
      assert.equal(model.seen.length, 3, 'gates, triage, rerank');
      assert.ok(model.seen.every((r) => r.auth === 'Bearer ts-test-key' && r.body.model === 'jev-latest'));
      assert.deepEqual(Object.keys(model.seen[0]!.body.questions).sort(), gateKeys);
      assert.equal(model.seen[0]!.body.questions.is_task.type, 'noul', 'boolean goes out as TypeSafe Noul');
      const [line] = (await fs.readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(line.via, 'gateway');
      assert.match(line.fell_back_from[0], /credentials-unavailable/);
    });
  } finally { await model.close(); }
});

test('through the gateway, a conversation is hinted a skill once, never one it already loaded, and a new conversation starts fresh', async () => {
  const model = await fakeSystemOne({ pick: 'alpha-design' });
  try {
    await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir, toolsFor }) => {
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', await privateKey(), '--base-url', model.url]).exit, 0);
      pluginConfig.hintSource = 'gateway';
      decide.set(null);
      const ask = (sessionId?: string) => hooks.before_prompt_build!.handler(turn('check the landing page'), { agentId: 'agent-gamma', ...(sessionId ? { sessionId } : {}) });
      assert.match((await ask('gw-s1')).prependContext, /alpha-design/);
      assert.equal(await ask('gw-s1'), undefined, 'the same conversation is not hinted the same skill twice');
      assert.match((await ask('gw-s2')).prependContext, /alpha-design/, 'another conversation is');
      assert.match((await ask()).prependContext, /alpha-design/, 'without a session id nothing is remembered');
      assert.match((await ask()).prependContext, /alpha-design/);

      await toolsFor('agent-gamma', { sessionId: 'gw-s3' }).vault_load!.execute('c', { name: 'alpha-design' });
      assert.equal(await ask('gw-s3'), undefined, 'a skill the conversation loaded is in its context already');

      model.setAnswer({ rerankP: 0.4 });
      const menu = await ask('gw-s3');
      assert.match(menu.prependContext, /`beta-security`/, 'a menu keeps the leads not yet loaded');
      assert.doesNotMatch(menu.prependContext, /`alpha-design`/);
    });
  } finally { await model.close(); }
});

test('hintSource picks one judge: native never asks the gateway, gateway never asks the agent decision model', async () => {
  const model = await fakeSystemOne({ pick: 'beta-security' });
  try {
    await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir }) => {
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', await privateKey(), '--base-url', model.url]).exit, 0);
      decide.set(async () => ({ status: 'unavailable', reason: 'overloaded' }));
      pluginConfig.hintSource = 'native';
      assert.equal(await hooks.before_prompt_build!.handler(turn('audit the login flow'), { agentId: 'agent-gamma' }), undefined);
      assert.equal(model.seen.length, 0);
      pluginConfig.hintSource = 'gateway';
      const before = decide.calls.length;
      const out = await hooks.before_prompt_build!.handler(turn('audit the login flow'), { agentId: 'agent-gamma' });
      assert.match(out.prependContext, /beta-security/);
      assert.equal(decide.calls.length, before);
      assert.equal(model.seen.length, 3);
    });
  } finally { await model.close(); }
});

test('every hint goes into the decision store, and the next load from that harness is its outcome', async () => {
  const model = await fakeSystemOne({ pick: 'alpha-design' });
  try {
    await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir, tools }) => {
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', await privateKey(), '--base-url', model.url]).exit, 0);
      pluginConfig.hintSource = 'gateway';
      decide.set(null);
      await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma' });
      await tools.vault_load!.execute('c', { name: 'alpha-design' });
      pluginConfig.hintSource = 'native';
      decide.set(answering({ isTask: 0.05 }));
      await hooks.before_prompt_build!.handler(turn('thanks!'), { agentId: 'agent-gamma' });
      await new Promise((r) => setTimeout(r, 200));
      const stats = cli(['hint', '--gateway-dir', gatewayDir, '--action', 'stats']);
      assert.equal(stats.exit, 0, JSON.stringify(stats.body));
      assert.equal(stats.body.decisions, 2);
      assert.deepEqual(stats.body.actions, { hint: 1, quiet: 1 });
      assert.equal(stats.body.outcomes.followed, 1, 'the hinted skill was the next one loaded');
      assert.equal(stats.body.why.not_a_task, 1);
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(path.join(gatewayDir, 'usage.sqlite'), { readOnly: true });
      const rows = db.prepare('SELECT * FROM hint_decision ORDER BY id').all() as any[];
      db.close();
      assert.equal(rows[0].folder, 'folder-alpha', 'kept by vault folder, as usage is');
      assert.equal(JSON.parse(rows[0].signals).candidates[0].name, 'alpha-design', 'the judges\' probabilities are kept');
      assert.doesNotMatch(JSON.stringify(rows), /fonts nicer|thanks!/, 'never the message');
    });
  } finally { await model.close(); }
});

test('the gate counts only turns a person started: a scheduled job\'s turns are kept apart by their trigger', async () => {
  const model = await fakeSystemOne({ pick: 'alpha-design' });
  try {
    await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir }) => {
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', await privateKey(), '--base-url', model.url]).exit, 0);
      pluginConfig.hintSource = 'gateway';
      decide.set(null);
      await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma', trigger: 'user' });
      pluginConfig.hintSource = 'native';
      decide.set(answering({ isTask: 0.05 }));
      for (let minute = 0; minute < 3; minute += 1) {
        await hooks.before_prompt_build!.handler(turn('Scheduled run of the nightly job'), { agentId: 'agent-gamma', trigger: 'cron', jobId: 'nightly' });
      }
      await hooks.before_prompt_build!.handler(turn('Scheduled run of the nightly job'), { agentId: 'agent-gamma', jobId: 'nightly' });
      await hooks.before_prompt_build!.handler(turn('thanks!'), { agentId: 'agent-gamma' });
      decide.set(async () => ({ status: 'unavailable', reason: 'transport' }));
      await hooks.before_prompt_build!.handler(turn('Scheduled run of the nightly job'), { agentId: 'agent-gamma', trigger: 'cron', jobId: 'nightly' });
      await new Promise((r) => setTimeout(r, 200));

      const all = cli(['hint', '--gateway-dir', gatewayDir, '--action', 'stats']);
      assert.equal(all.exit, 0, JSON.stringify(all.body));
      assert.equal(all.body.decisions, 6);
      assert.deepEqual(all.body.triggers, { cron: 4, user: 1, none: 1 }, 'a jobId with no trigger is a scheduled turn; no trigger at all stays unknown');

      const real = cli(['hint', '--gateway-dir', gatewayDir, '--action', 'stats', '--trigger', 'user']);
      assert.equal(real.exit, 0, JSON.stringify(real.body));
      assert.equal(real.body.decisions, 1, 'only the turn a person started');
      assert.deepEqual(real.body.actions, { hint: 1 });
      assert.equal(real.body.skipped, 0, 'the scheduled turn no judge answered is not counted either');

      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'stats', '--trigger', 'Robert\'); DROP']).body.reason, 'invalid_arguments', 'an unknown trigger is refused, not matched');
    });
  } finally { await model.close(); }
});

test('a turn no judge answered reaches the decision store as skipped; a load after it settles nothing; off and no_request turns leave no row', async () => {
  await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir, tools }) => {
    pluginConfig.hintSource = 'native';
    decide.set(async () => ({ status: 'unavailable', reason: 'transport' }));
    assert.equal(await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma' }), undefined);
    decide.set(async () => ({ status: 'unavailable', reason: 'rate-limited' }));
    assert.equal(await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma' }), undefined);
    decide.set(async () => { throw new Error('boom: fonts nicer, secret-token-123'); });
    assert.equal(await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma' }), undefined);
    await hooks.before_prompt_build!.handler(turn('', { currentUserMessage: '' }), { agentId: 'agent-gamma' });
    pluginConfig.hint = false;
    await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' });
    pluginConfig.hint = true;
    await tools.vault_load!.execute('c', { name: 'alpha-design' });
    await new Promise((r) => setTimeout(r, 200));
    const stats = cli(['hint', '--gateway-dir', gatewayDir, '--action', 'stats']);
    assert.equal(stats.exit, 0, JSON.stringify(stats.body));
    assert.equal(stats.body.skipped, 3, 'the three failed turns, and neither the empty request nor the switched-off one');
    assert.equal(stats.body.decisions, 0, 'a skip is not a decision');
    assert.deepEqual(stats.body.actions, {});
    assert.deepEqual(stats.body.outcomes, {});
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(gatewayDir, 'usage.sqlite'), { readOnly: true });
    const rows = db.prepare('SELECT action, why, agent, rubric, folder, loaded_at, outcome FROM hint_decision ORDER BY id').all() as any[];
    db.close();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.action), ['skipped', 'skipped', 'skipped']);
    assert.deepEqual(rows.map((r) => r.why).sort(), ['model: unavailable: rate-limited', 'model: unavailable: transport', 'threw'], 'codes only, OpenClaw\'s hyphenated ones kept (the reports are fire-and-forget, so their order is not fixed)');
    assert.ok(rows.every((r) => r.agent === 'agent-gamma' && r.rubric && r.folder === null && r.loaded_at === null && r.outcome === null), 'same fields as other rows, never settled by the load');
    assert.doesNotMatch(JSON.stringify(rows), /fonts nicer|boom|secret-token/, 'neither the message nor the error text');
  });
});

test('a decision model that times out is stored as timed_out, not as a failure to decide', async () => {
  await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir }) => {
    pluginConfig.hintSource = 'native';
    decide.set(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
    assert.equal(await hooks.before_prompt_build!.handler(turn('make the landing page fonts nicer'), { agentId: 'agent-gamma' }), undefined, 'a slow model adds nothing');
    const rows = await awaitDecisionRows(gatewayDir, 1);
    assert.deepEqual(rows.map((r) => [r.action, r.why]), [['skipped', 'timed_out']]);
  });
});

test('with a prediction model, one skill only when both judges agree; a disagreement becomes a menu; a slow or broken one is ignored', async () => {
  const model = await fakeSystemOne({ pick: 'alpha-design' });
  const agrees = await fakePredictor({ skill: 'alpha-design', menu: [] });
  const disagrees = await fakePredictor('Sure! {"skill": "beta-security", "menu": ["no-such-skill"]}');
  const slow = await fakePredictor({ skill: 'beta-security' }, 6_000);
  try {
    await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir }) => {
      Object.assign(pluginConfig, { hintSource: 'gateway' });
      decide.set(null);
      const key = await privateKey();
      const predictKey = await privateKey('pred-key');
      const set = (url: string) => cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', key, '--base-url', model.url, '--predict-model', 'luna-test', '--predict-base-url', url, '--predict-key-file', predictKey]);
      assert.equal(set(agrees.url).exit, 0);
      assert.doesNotMatch(JSON.stringify(set(agrees.url).body), /pred-key/, 'the key is never printed');
      assert.match((await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' })).prependContext, /`alpha-design` looks made/);
      assert.equal(agrees.seen[0]!.auth, 'Bearer pred-key');
      assert.equal(agrees.seen[0]!.body.model, 'luna-test');
      assert.match(agrees.seen[0]!.body.messages[0].content, /make the fonts nicer[\s\S]*alpha-design \(p /, 'it reads the request and the shortlist with Jev\'s signals');
      set(disagrees.url);
      const menu = (await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' })).prependContext;
      assert.match(menu, /one of these skills may fit this request: `alpha-design`, `beta-security`/);
      assert.doesNotMatch(menu, /no-such-skill/, 'a name it was not offered is never passed on');
      set(slow.url);
      const started = Date.now();
      assert.match((await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' })).prependContext, /`alpha-design` looks made/, 'past its budget, Jev decides alone');
      assert.ok(Date.now() - started < 6_000);
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', key, '--predict-model', 'x']).body.reason, 'invalid_arguments', 'a model needs its endpoint');
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', key, '--predict-model', 'x', '--predict-base-url', 'http://example.com/v1']).body.reason, 'hint_predict_base_url_invalid');
    });
  } finally { await Promise.all([model.close(), agrees.close(), disagrees.close(), slow.close()]); }
});

test('the gateway hint fails closed: not configured, a refused key, or a key file anyone else can read adds nothing', async () => {
  const refusing = await fakeSystemOne({ status: 401 });
  try {
    await withPlugin(async ({ hooks, decide, pluginConfig, gatewayDir }) => {
      const log = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'hint-log-')), 'hint.jsonl');
      Object.assign(pluginConfig, { hintLog: log, hintSource: 'gateway' });
      decide.set(null);
      assert.equal(await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' }), undefined);
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', await privateKey(), '--base-url', refusing.url]).exit, 0);
      assert.equal(await hooks.before_prompt_build!.handler(turn('make the fonts nicer'), { agentId: 'agent-gamma' }), undefined);
      const lines = (await fs.readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      assert.match(lines[0].error, /gateway: hint_not_configured/);
      assert.match(lines[1].error, /gateway: decision_model_failed \(unavailable: credentials_refused\)/);
      const stored = await awaitDecisionRows(gatewayDir, 2);
      assert.deepEqual(stored.map((r) => [r.action, r.why]).sort(), [['skipped', 'gateway: decision_model_failed'], ['skipped', 'gateway: hint_not_configured']], 'both outages reach the decision store, as codes only');
      const open = await privateKey();
      await fs.chmod(open, 0o644);
      const refused = cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', open]);
      assert.equal(refused.body.reason, 'hint_key_not_private');
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'set', '--key-file', await privateKey(), '--base-url', 'http://example.com']).body.reason, 'hint_base_url_invalid', 'plain HTTP only on loopback');
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'off']).body.reason, 'hint_removed');
      assert.equal(cli(['hint', '--gateway-dir', gatewayDir, '--action', 'show']).body.reason, 'hint_not_configured');
    });
  } finally { await refusing.close(); }
});

test('skill names the host refuses as options are renamed for the question and named back in the hint', async () => {
  const { chooseSkill } = await import(pathToFileURL(path.resolve('integrations/openclaw/hint.js')).href);
  const skills = [{ name: 'prototype', description: 'Build a throwaway prototype' }, { name: 'tdd', description: 'Test first' }];
  let seen: any;
  const chosen = await chooseSkill({ message: 'mock up the flow', previous: '', skills, evaluate: async (input: any) => { if (input.questions.skill) seen = input; return answering({ pick: 'prototype-skill' })(input); } });
  assert.ok(!('prototype' in seen.questions.skill.criteria) && 'prototype-skill' in seen.questions.skill.criteria);
  assert.equal(chosen.decision.action, 'hint');
  assert.equal(chosen.decision.skill, 'prototype');
});

test('a library over the 255-option cap is ranked in waves, and the best of every wave are ranked again on one scale before the rerank', async () => {
  const { chooseSkill } = await import(pathToFileURL(path.resolve('integrations/openclaw/hint.js')).href);
  const skills = Array.from({ length: 300 }, (_, i) => ({ name: `skill-${String(i).padStart(3, '0')}`, description: `Does task number ${i}` }));
  const requests: any[] = [];
  const chosen = await chooseSkill({ message: 'do task 250', previous: '', skills, evaluate: async (input: any) => {
    requests.push(input);
    const options = Object.keys(input.questions.skill?.criteria ?? {});
    return answering({ pick: options.includes('skill-250') ? 'skill-250' : options[0], p: options.includes('skill-250') ? 0.95 : 0.4 })(input);
  } });
  assert.equal(requests.length, 6, 'the gates, three groups of at most 120, one Choice over their best, then the rerank');
  const triage = requests.filter((r) => r.questions.skill_r);
  assert.equal(triage.length, 4);
  assert.ok(triage.slice(0, 3).every((r) => Object.keys(r.questions.skill.criteria).length <= 120));
  assert.equal(Object.keys(triage[3].questions.skill.criteria).length, 15, 'each group\'s top 5, put on one scale');
  const rerank = requests.find((r) => r.questions.fits_0)!;
  assert.equal(Object.keys(rerank.questions.skill.criteria).length, 5);
  assert.ok('skill-250' in rerank.questions.skill.criteria);
  assert.equal(chosen.decision.skill, 'skill-250');
  assert.equal(chosen.signals.candidates[0].name, 'skill-250', 'the signals rank what the decision store keeps');
});

test('a single Choice holds a whole library within the option cap: 227 skills is one triage request', async () => {
  const { chooseSkill } = await import(pathToFileURL(path.resolve('integrations/openclaw/hint.js')).href);
  const skills = Array.from({ length: 227 }, (_, i) => ({ name: `skill-${String(i).padStart(3, '0')}`, description: `Does task number ${i}` }));
  const requests: any[] = [];
  await chooseSkill({ message: 'do task 7', previous: '', skills, evaluate: async (input: any) => { requests.push(input); return answering({ pick: 'skill-007' })(input); } });
  assert.equal(requests.filter((r) => r.questions.skill_r).length, 1);
  assert.equal(Object.keys(requests.find((r) => r.questions.skill_r).questions.skill.criteria).length, 227);
});

test('without currentUserMessage (a legacy harness path) the hint judges the event prompt, never the previous request in the history', async () => {
  await withPlugin(async ({ hooks, decide }) => {
    decide.set(answering({ pick: 'alpha-design' }));
    // The history holds the previous turn only: its user message is chat, and must not be what is judged.
    const event = { prompt: 'make the landing page fonts nicer', messages: [{ role: 'user', content: 'how do I invite you to a repo?' }, { role: 'assistant', content: 'Invite me from GitHub settings.' }] };
    const out = await hooks.before_prompt_build!.handler(event, { agentId: 'agent-gamma' });
    assert.match(out.prependContext, /alpha-design/);
    const { input } = decide.calls.at(-1)!;
    assert.equal(input.state.request, 'make the landing page fonts nicer');
    assert.equal(input.state.previous_reply, 'Invite me from GitHub settings.');
  });
});

test('each OpenClaw agent sees only the vault skills OpenClaw itself would show it', async () => {
  await withPlugin(async ({ vault, toolsFor, setConfig, port, tokenFile }) => {
    await fs.mkdir(path.join(vault, 'gamma-hidden'));
    await fs.writeFile(path.join(vault, 'gamma-hidden', 'SKILL.md'), '---\nname: gamma-hidden\ndescription: Grill the plan relentlessly\ndisable-model-invocation: true\n---\ngammabody\n');
    await new Promise((resolve) => setTimeout(resolve, 1_100)); // the vault rescans at most once a second
    setConfig({
      skills: { entries: { 'beta-security': { enabled: false } } },
      agents: { entries: { 'agent-gamma': {}, 'agent-beta': { skills: ['gamma-hidden'] }, 'agent-alpha': { skills: ['alpha-design', 'beta-security'] } } },
    });
    const load = async (agent: string, name: string) => (await toolsFor(agent).vault_load!.execute('c', { name })).details.status;
    const usage = async (agent: string) => (await toolsFor(agent).vault_usage!.execute('c', {})).details.vault_skills;

    assert.equal(await load('agent-gamma', 'alpha-design'), 'ok');
    assert.notEqual(await load('agent-gamma', 'beta-security'), 'ok', 'switched off in skills.entries');
    assert.notEqual(await load('agent-gamma', 'gamma-hidden'), 'ok', 'only a person may start it');
    assert.deepEqual((await toolsFor('agent-gamma').vault_search!.execute('c', { query: 'audit authentication' })).details.candidates, []);
    assert.equal(await usage('agent-gamma'), 1);
    assert.notEqual(await load('agent-beta', 'alpha-design'), 'ok', 'left out of its own skills list');
    assert.equal(await usage('agent-beta'), 0, 'its list names only a skill it may not be shown');
    assert.equal(await load('agent-alpha', 'alpha-design'), 'ok');
    assert.equal(await usage('agent-alpha'), 1);

    const raw = async (meta: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${(await fs.readFile(tokenFile, 'utf8')).trim()}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'theangryskills/library', params: { _meta: meta } }),
      });
      return ((await response.json()) as any).result.skills.map((skill: { name: string }) => skill.name);
    };
    assert.deepEqual(await raw(undefined), ['alpha-design', 'beta-security', 'gamma-hidden'], 'no view: the whole scope');
    assert.deepEqual(await raw({ 'theangryskills/view': { only: 'alpha-design' } }), [], 'a view that cannot be read shows nothing');
    assert.deepEqual(await raw({ 'theangryskills/view': { only: ['alpha-design', 'not-in-vault'] } }), ['alpha-design'], 'a view only narrows');
  });
});

test('viewFor follows OpenClaw: an agent without its own skills list falls back to the defaults', async () => {
  const { viewFor } = await import(pluginUrl);
  const cfg = { agents: { defaults: { skills: ['a'] }, list: [{ id: 'Agent-Beta', skills: [' b ', 'b'] }, { id: 'agent-gamma' }] } };
  assert.deepEqual(viewFor(cfg, 'agent-beta'), { only: ['b'], except: [], model_invocable: true, agent: 'agent-beta' });
  assert.deepEqual(viewFor(cfg, 'agent-gamma'), { only: ['a'], except: [], model_invocable: true, agent: 'agent-gamma' });
  assert.deepEqual(viewFor({}, 'agent-gamma'), { except: [], model_invocable: true, agent: 'agent-gamma' });
  assert.equal(viewFor({}, undefined).agent, undefined);
});

test('a skill OpenClaw installs into an agent workspace reaches the gateway with the agents it belongs to; a staging copy does not', async () => {
  await withPlugin(async ({ hooks, setConfig, gatewayDir }) => {
    setConfig({ agents: { list: [{ id: 'agent-gamma' }, { id: 'agent-alpha' }] } });
    const artifact = (name: string, version: string) => ({ name, skillKey: name, skillDir: `/x/${name}`, revision: { contentSha256: `sha256:${'a'.repeat(64)}`, treeSha256: `sha256:${'b'.repeat(64)}`, sourceVersion: version } });
    const changed = hooks.skill_changed!.handler;
    await changed({ action: 'created', source: 'clawhub', occurredAt: '', after: artifact('writing-ticks', '1.0.0') }, { workspaceDir: '/oc/workspace-agent-alpha' });
    await changed({ action: 'removed', source: 'clawhub', occurredAt: '', before: artifact('old-skill', '0.1.0') }, { workspaceDir: '/oc/workspace/' });
    await changed({ action: 'created', source: 'clawhub', occurredAt: '', after: artifact('staged', '1.0.0') }, { workspaceDir: '/tmp/openclaw-library-source-x' });
    let changes: any[] = [];
    for (let i = 0; i < 50 && changes.length < 2; i++) {
      const store = await UsageStore.openReadOnly(gatewayDir);
      changes = store?.skillChanges({ sinceMs: 0, host: 'openclaw', limit: 10 }) ?? [];
      store?.close();
      if (changes.length < 2) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(changes.map(({ at, ...rest }) => rest).sort((a, b) => a.name.localeCompare(b.name)), [
      { action: 'removed', source: 'clawhub', name: 'old-skill', workspace: 'workspace', agents: ['agent-gamma'], version: '0.1.0', content_sha256: `sha256:${'a'.repeat(64)}` },
      { action: 'created', source: 'clawhub', name: 'writing-ticks', workspace: 'workspace-agent-alpha', agents: ['agent-alpha'], version: '1.0.0', content_sha256: `sha256:${'a'.repeat(64)}` },
    ]);
  });
});

test('a skill change hook never throws, even with the gateway gone', async () => {
  await withPlugin(async ({ hooks, stopGateway }) => {
    await stopGateway();
    await hooks.skill_changed!.handler({ action: 'created', source: 'workshop', occurredAt: '', after: { name: 'learned', skillKey: 'learned', revision: {} } }, { workspaceDir: '/oc/workspace' });
  });
});
