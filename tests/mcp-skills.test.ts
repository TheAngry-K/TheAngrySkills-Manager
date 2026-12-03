import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UsageStore } from '../src/gateway/usage.js';
import { cli, post, rpc, startDaemon } from './fixtures/gateway.js';

const version = '2026-07-28';
const meta = { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' } };
const modern = (method: string, params: Record<string, unknown> = {}) => rpc(method, { ...params, _meta: meta });
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0xff, 0xfe]);

async function skill(vault: string, folder: string, frontmatter: string, files: Record<string, string | Buffer> = {}) {
  await fs.mkdir(path.join(vault, folder), { recursive: true });
  await fs.writeFile(path.join(vault, folder, 'SKILL.md'), `---\n${frontmatter}---\n# ${folder}\n`);
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(vault, folder, name)), { recursive: true });
    await fs.writeFile(path.join(vault, folder, name), content);
  }
}
const ok = (folder: string) => `name: ${folder}\ndescription: Use when testing ${folder}.\n`;

async function withGateway(run: (env: { vault: string; gateway: string; port: number; token: string; harness: string }) => Promise<void>, setup: (vault: string) => Promise<void> = async () => {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-skills-')));
  const vault = path.join(base, 'vault');
  const gateway = path.join(base, 'gateway');
  await fs.mkdir(vault);
  await skill(vault, 'served', ok('served'), { 'refs/guide.md': 'GUIDE v1', 'assets/logo.png': png });
  await skill(vault, 'other', ok('other'));
  await skill(vault, 'no-description', 'name: no-description\n');
  await skill(vault, 'folder-differs', ok('another-name'));
  await skill(vault, 'has-webp', ok('has-webp'), { 'img.webp': Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0xff]) });
  await skill(vault, 'too-big', ok('too-big'), { 'big.md': 'x'.repeat(101 * 1024) });
  await skill(vault, 'ships-dist', ok('ships-dist'), { 'dist/index.js': 'module.exports = 1;' });
  await setup(vault);
  const enrolled = cli(['enroll', '--gateway-dir', gateway, '--mode', 'owner-vault', '--host', 'claude', '--vault-root', vault]);
  const daemon = await startDaemon(gateway);
  try {
    await run({ vault, gateway, port: daemon.port, token: enrolled.body.token, harness: enrolled.body.harness_id ?? enrolled.body.id });
  } finally {
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
    await fs.rm(base, { recursive: true, force: true });
  }
}

const sha = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const bytesOf = (content: { text?: string; blob?: string }) => (content.text !== undefined ? Buffer.from(content.text, 'utf8') : Buffer.from(content.blob!, 'base64'));

test('older clients keep the handshake and the tools exactly as before', async () => {
  await withGateway(async ({ port, token }) => {
    const init = await post(port, rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }), { token });
    assert.equal(init.json.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.json.result.capabilities, { tools: {} }, 'no skills extension on the handshake era');
    const tools = await post(port, rpc('tools/list'), { token });
    assert.equal(tools.json.result.resultType, undefined);
    assert.deepEqual(tools.json.result.tools.map((tool: { name: string }) => tool.name).sort(), ['catalog', 'describe', 'load', 'read_resource', 'search']);
    const unknown = await post(port, rpc('skills/list'), { token });
    assert.equal(unknown.status, 200);
    assert.ok(unknown.json.error, 'skills/list without the 2026-07-28 marker is not offered');
  });
});

test('2026-07-28: discover declares the skills extension; version and header errors are the spec\'s', async () => {
  await withGateway(async ({ port, token }) => {
    const discover = await post(port, modern('server/discover'), { token, headers: { 'MCP-Protocol-Version': version } });
    assert.equal(discover.status, 200);
    assert.equal(discover.json.result.resultType, 'complete');
    assert.equal(discover.json.result.supportedVersions[0], version);
    assert.ok(discover.json.result.supportedVersions.includes('2025-06-18'));
    assert.deepEqual(discover.json.result.capabilities.extensions, { 'io.modelcontextprotocol/skills': {} });
    assert.deepEqual(discover.json.result.capabilities.resources, {});

    const old = await post(port, rpc('skills/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } }), { token });
    assert.equal(old.json.error.code, -32022);
    assert.equal(old.json.error.data.requested, '1900-01-01');
    const mismatch = await post(port, modern('skills/list'), { token, headers: { 'MCP-Protocol-Version': '2025-06-18' } });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.json.error.code, -32020);
    const missing = await post(port, modern('prompts/list'), { token });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, -32601);

    const call = await post(port, modern('tools/call', { name: 'search', arguments: { query: 'served' } }), { token });
    assert.equal(call.json.result.resultType, 'complete');
    assert.equal(call.json.result.structuredContent.status, 'ok', 'today\'s tools answer on the new revision too');
  });
});

test('every manifest digest and size matches the bytes resources/read returns, and an edit changes the digest', async () => {
  await withGateway(async ({ port, token, vault }) => {
    const listed = (await post(port, modern('skills/list'), { token })).json.result;
    assert.equal(listed.resultType, 'complete');
    assert.equal(listed.cacheScope, 'private', 'a listing is per harness, never shared across tokens');
    const served = listed.skills.find((row: { uri: string }) => row.uri === 'skill://served/SKILL.md');
    assert.deepEqual(served.frontmatter, { name: 'served', description: 'Use when testing served.' });
    assert.deepEqual(served.resources.map((row: { uri: string }) => row.uri).sort(),
      ['skill://served/SKILL.md', 'skill://served/assets/logo.png', 'skill://served/refs/guide.md']);
    for (const entry of served.resources) {
      const read = (await post(port, modern('resources/read', { uri: entry.uri }), { token })).json.result;
      const [content] = read.contents;
      assert.equal(content.uri, entry.uri);
      const bytes = bytesOf(content);
      assert.equal(bytes.length, entry.size, `${entry.uri} size`);
      assert.equal(sha(bytes), entry.digest, `${entry.uri} digest`);
    }
    const logo = (await post(port, modern('resources/read', { uri: 'skill://served/assets/logo.png' }), { token })).json.result.contents[0];
    assert.equal(logo.text, undefined, 'a binary file goes as a blob');
    assert.equal(logo.mimeType, 'image/png');

    const before = served.resources.find((row: { uri: string }) => row.uri.endsWith('guide.md')).digest;
    await fs.writeFile(path.join(vault, 'served', 'refs', 'guide.md'), 'GUIDE v2');
    await new Promise((resolve) => setTimeout(resolve, 1100)); // the vault rescans at most once a second
    const got = (await post(port, modern('skills/get', { uri: 'skill://served/SKILL.md' }), { token })).json.result.skill;
    assert.notEqual(got.resources.find((row: { uri: string }) => row.uri.endsWith('guide.md')).digest, before);
    assert.equal(got.resources.find((row: { uri: string }) => row.uri.endsWith('guide.md')).digest, sha(Buffer.from('GUIDE v2')));
  });
});

test('skills that break the spec or Claude Code\'s limits are neither listed nor served, and the check command names them', async () => {
  await withGateway(async ({ port, token, vault, gateway }) => {
    const listed = (await post(port, modern('skills/list'), { token })).json.result.skills.map((row: { uri: string }) => row.uri).sort();
    assert.deepEqual(listed, ['skill://other/SKILL.md', 'skill://served/SKILL.md']);
    for (const folder of ['no-description', 'folder-differs', 'has-webp', 'too-big', 'ships-dist']) {
      const get = await post(port, modern('skills/get', { uri: `skill://${folder}/SKILL.md` }), { token });
      assert.equal(get.json.error.code, -32602, folder);
      const read = await post(port, modern('resources/read', { uri: `skill://${folder}/SKILL.md` }), { token });
      assert.equal(read.json.error.code, -32602, folder);
    }
    const check = cli(['skills', '--action', 'check', '--gateway-dir', gateway, '--vault-root', vault]);
    assert.equal(check.body.status, 'ok');
    assert.deepEqual(Object.fromEntries(check.body.unfit.map((row: { folder: string; reason: string }) => [row.folder, row.reason])), {
      'folder-differs': 'name_mismatch', 'has-webp': 'binary_file', 'no-description': 'no_description', 'ships-dist': 'build_output', 'too-big': 'file_too_large',
    });
    assert.equal(check.body.servable, 2);
  });
});

test('the harness\'s scope bounds skills/get and resources/read; outside it reads as unknown', async () => {
  await withGateway(async ({ port, token, gateway }) => {
    const id = cli(['list', '--gateway-dir', gateway]).body.harnesses[0].id;
    assert.equal(cli(['scope', '--gateway-dir', gateway, '--harness-id', id, '--action', 'set', '--skill', 'other', '--apply']).body.status, 'ok');
    const listed = (await post(port, modern('skills/list'), { token })).json.result.skills.map((row: { uri: string }) => row.uri);
    assert.deepEqual(listed, ['skill://other/SKILL.md']);
    assert.equal((await post(port, modern('skills/get', { uri: 'skill://served/SKILL.md' }), { token })).json.error.code, -32602);
    assert.equal((await post(port, modern('resources/read', { uri: 'skill://served/refs/guide.md' }), { token })).json.error.code, -32602);
    for (const uri of ['skill://other/../served/SKILL.md', 'skill://other/%2e%2e/served/SKILL.md', 'skill://other/missing.md', 'file:///etc/passwd']) {
      assert.equal((await post(port, modern('resources/read', { uri }), { token })).json.error.code, -32602, uri);
    }
  });
});

test('reading a SKILL.md is recorded as a load for the harness; listing orders pins, then recent use, then by name', async () => {
  await withGateway(async ({ port, token, gateway, vault }) => {
    const id = cli(['list', '--gateway-dir', gateway]).body.harnesses[0].id;
    const skillsDir = path.join(path.dirname(vault), 'claude-skills');
    await fs.mkdir(skillsDir);
    const pinned = cli(['pins', '--action', 'pin', '--harness', 'claude', '--skill', 'bulk-104', '--gateway-dir', gateway, '--vault-root', vault, '--skills-dir', skillsDir, '--apply']);
    assert.equal(pinned.body.status, 'ok', JSON.stringify(pinned.body));
    await post(port, modern('resources/read', { uri: 'skill://zeta/SKILL.md' }), { token }); // opens the usage store
    await new Promise((resolve) => setTimeout(resolve, 400));
    await post(port, modern('resources/read', { uri: 'skill://zeta/SKILL.md' }), { token });
    await post(port, modern('resources/read', { uri: 'skill://served/refs/guide.md' }), { token });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const store = (await UsageStore.openReadOnly(gateway))!;
    const rows = store.summary({ sinceMs: 0, harness: id, limit: 10 });
    store.close();
    assert.deepEqual(rows.map((row) => [row.folder, row.loads, row.reads]).sort(), [['served', 0, 1], ['zeta', 2, 0]]);

    const order = (await post(port, modern('skills/list'), { token })).json.result.skills.map((row: { frontmatter: { name: string } }) => row.frontmatter.name);
    assert.deepEqual(order.slice(0, 4), ['bulk-104', 'served', 'zeta', 'alpha'], 'the pin, then most recent use, then the rest by folder');
    assert.equal(order.includes('bulk-103'), false, 'the 101st and later are left out of the listing');
    assert.equal((await post(port, modern('skills/get', { uri: 'skill://bulk-103/SKILL.md' }), { token })).json.result.skill.frontmatter.name, 'bulk-103', 'but still served by URI');
    assert.equal(order.length, 100, 'at most 100, the most Claude Code shows per server');
  }, async (vault) => {
    for (let i = 0; i < 105; i += 1) await skill(vault, `bulk-${String(i).padStart(3, '0')}`, ok(`bulk-${String(i).padStart(3, '0')}`));
    await skill(vault, 'zeta', ok('zeta'));
    await skill(vault, 'alpha', ok('alpha'));
  });
});

test('the listing carries the author\'s whole frontmatter as a YAML parser reads it, so a host\'s field-by-field check passes', async () => {
  const long = 'Use when ' + 'a very long description '.repeat(60);
  const frontmatter = `name: rich\ndescription: |\n  line one\n  line two\nlicense: MIT\nallowed-tools: Read, Grep\nmetadata:\n  type: frontend-design\n  tags: [a, b]\nquoted: 'It''s'\n`;
  await withGateway(async ({ port, token }) => {
    const listed = (await post(port, modern('skills/list'), { token })).json.result.skills;
    const rich = listed.find((row: { uri: string }) => row.uri === 'skill://rich/SKILL.md');
    assert.deepEqual(rich.frontmatter, {
      name: 'rich', description: 'line one\nline two\n', license: 'MIT', 'allowed-tools': 'Read, Grep',
      metadata: { type: 'frontend-design', tags: ['a', 'b'] }, quoted: "It's",
    });
    const wordy = listed.find((row: { uri: string }) => row.uri === 'skill://wordy/SKILL.md');
    assert.equal(wordy.frontmatter.description, long.trimEnd(), 'never cut to the 1024 characters search uses');
  }, async (vault) => {
    await skill(vault, 'rich', frontmatter);
    await skill(vault, 'wordy', `name: wordy\ndescription: ${long}\n`);
  });
});

test('an alias folder never hides the skill it points at; text is judged by UTF-8, not by a replacement character', async () => {
  await withGateway(async ({ port, token, gateway, vault }) => {
    const listed = (await post(port, modern('skills/list'), { token })).json.result.skills.map((row: { uri: string }) => row.uri);
    assert.ok(listed.includes('skill://aaa-alias-target/SKILL.md'), 'the real folder stands for the skill, whichever sorts first');
    assert.ok(listed.includes('skill://odd-char/SKILL.md'), 'a literal U+FFFD in valid UTF-8 is still text');
    assert.ok(listed.includes('skill://big-pdf/SKILL.md'), 'a skipped file type over 1 MiB does not drop the skill');
    assert.equal(listed.includes('skill://outside/SKILL.md'), false);
    const check = cli(['skills', '--action', 'check', '--gateway-dir', gateway, '--vault-root', vault]);
    const reasons = Object.fromEntries(check.body.unfit.map((row: { folder: string; reason: string }) => [row.folder, row.reason]));
    assert.equal(reasons['latin1'], 'binary_file');
    assert.equal(reasons['outside'], 'outside_vault', 'a folder linked out of the vault is not handed out whole');
    const discover = (await post(port, modern('server/discover'), { token })).json.result;
    assert.equal(discover.cacheScope, 'private', 'its instructions count this harness\'s skills');
  }, async (vault) => {
    await skill(vault, 'aaa-alias-target', ok('aaa-alias-target'));
    await fs.symlink(path.join(vault, 'aaa-alias-target'), path.join(vault, 'aaa'));
    await skill(vault, 'odd-char', ok('odd-char'), { 'notes.md': 'replacement � char' });
    await skill(vault, 'latin1', ok('latin1'), { 'notes.md': Buffer.from([0x63, 0x61, 0x66, 0xe9]) });
    await skill(vault, 'big-pdf', ok('big-pdf'), { 'manual.pdf': Buffer.alloc(3 * 1024 * 1024, 1) });
    const elsewhere = path.join(path.dirname(vault), 'elsewhere', 'outside');
    await skill(path.dirname(elsewhere), 'outside', ok('outside'));
    await fs.symlink(elsewhere, path.join(vault, 'outside'));
  });
});
