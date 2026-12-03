import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { categories, categoryIds, classify, digestBudget, renderDigest, unclassified } from '../src/vault/categories.js';
import { maxSkillNameChars } from '../src/vault/skill-name.js';
import { words } from '../src/vault/skills.js';
import { callTool, cli, post, rpc, startDaemon } from './fixtures/gateway.js';

const rule = (name: string, description: string, declared: string | null = null) =>
  classify({ declared, nameWords: words(name), descriptionWords: words(description) });

test('a declared type that names a category wins; one that does not is ignored', () => {
  assert.deepEqual(rule('whatever', 'nothing matches here', 'security'), { category: 'security', source: 'declared', confidence: 1 });
  assert.equal(rule('whatever', 'nothing matches here', ' Security ').category, 'security', 'case and spaces do not matter');
  assert.equal(rule('whatever', 'nothing matches here', 'persona').category, unclassified, 'an unknown declared type is not a category');
  assert.equal(rule('terraform-review', 'review infrastructure changes', 'persona').category, 'code-review-qa', 'and then the rules decide');
});

test('rules need enough evidence and a clear winner, and word forms count', () => {
  assert.equal(rule('council', "Trigger this if the user says 'council'.").category, unclassified, 'no evidence');
  assert.equal(rule('tester', 'review something').category, unclassified, 'one description word is below the minimum');
  const reviewing = rule('code-review', 'Use when reviewing a branch');
  assert.equal(reviewing.category, 'code-review-qa');
  assert.equal(reviewing.source, 'rule');
  assert.ok(reviewing.confidence > 0 && reviewing.confidence < 1);
  // Endings are stripped on both sides: a name of "reviewing" or "benchmarks" reaches the keywords "review" and "benchmark".
  assert.equal(rule('reviewing', 'a vague text').category, 'code-review-qa');
  assert.equal(rule('benchmarks', 'a vague text').category, 'models-benchmarks');
  assert.equal(rule('ops', 'a vague text').category, 'infra-devops');
  // A name word is worth three description words: one alone is enough, three only draw level, four win by a point.
  assert.equal(rule('pull', 'a vague text').category, 'git-ci-release');
  assert.equal(rule('pull', 'security threat vulnerability').category, unclassified);
  assert.equal(rule('pull', 'security threat vulnerability secrets').category, 'security');
  // Two categories level on evidence is not a winner.
  assert.equal(rule('plan-review', '').category, unclassified);
});

test('every category id is unique and every keyword list is non-empty', () => {
  assert.equal(new Set(categoryIds).size, categories.length);
  for (const category of categories) assert.ok(category.keywords.length > 0, category.id);
  assert.ok(!categoryIds.includes(unclassified));
});

test('the digest stays within its budget even with every category at the cap', () => {
  const full = new Map<string, number>([...categoryIds, unclassified].map((id) => [id, 2000]));
  const text = renderDigest(2000 * (categoryIds.length + 1), full);
  assert.ok(text.length <= digestBudget, `${text.length} characters`);
  for (const id of categoryIds) assert.ok(text.includes(`${id} 2000`), id);
  assert.ok(text.includes(`${unclassified} 2000`));
});

test('the digest lists only categories that have skills, biggest first, and names unclassified last', () => {
  // security comes after docs-writing in the category list, so only sorting by count puts it first.
  const text = renderDigest(10, new Map([['security', 5], ['docs-writing', 2], [unclassified, 3]]));
  assert.ok(text.startsWith('Vault: 10 skills. By category: security 5, docs-writing 2, unclassified 3.'), text);
  assert.ok(!text.includes('planning-specs'));
  assert.equal(renderDigest(0, new Map()).includes('unclassified'), false);
});

async function withGateway(skills: Record<string, string>, run: (port: number, token: string, vault: string) => Promise<void>) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-categories-'));
  const vault = path.join(base, 'vault');
  const dir = path.join(base, 'gateway');
  for (const [name, text] of Object.entries(skills)) {
    await fs.mkdir(path.join(vault, name), { recursive: true });
    await fs.writeFile(path.join(vault, name, 'SKILL.md'), text);
  }
  const enrolled = cli(['enroll', '--gateway-dir', dir, '--mode', 'owner-vault', '--host', 'claude', '--vault-root', vault]);
  assert.equal(enrolled.exit, 0);
  const daemon = await startDaemon(dir);
  try {
    await run(daemon.port, enrolled.body.token, vault);
  } finally {
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
    await fs.rm(base, { recursive: true, force: true });
  }
}

const skill = (name: string, description: string, type?: string) =>
  `---\nname: ${name}\ndescription: ${description}\n${type ? `metadata:\n  type: ${type}\n` : ''}---\nbody of ${name}\n`;
const structured = (reply: { json: any }) => reply.json.result.structuredContent;

test('the MCP instructions carry the live digest and the catalog tool lists a category', async () => {
  await withGateway({
    'declared-one': skill('declared-one', 'Something unusual', 'security'),
    'code-review': skill('code-review', 'Use when reviewing a branch'),
    'pr-babysit': skill('pr-babysit', 'Watch a pull request and merge it when ci passes'),
    'mystery': skill('mystery', 'Does a thing'),
  }, async (port, token, vault) => {
    const init = await post(port, rpc('initialize', { protocolVersion: '2024-11-05' }), { token });
    const instructions: string = init.json.result.instructions;
    assert.match(instructions, /Ungoverned and uncertified/);
    assert.match(instructions, /Vault: 4 skills\. By category: /);
    for (const part of ['code-review-qa 1', 'git-ci-release 1', 'security 1', 'unclassified 1']) assert.ok(instructions.includes(part), part);

    const overview = structured(await callTool(port, token, 'catalog', {}));
    assert.equal(overview.status, 'ok');
    assert.equal(overview.total_skills, 4);
    assert.deepEqual(overview.categories.map((entry: { category: string }) => entry.category).sort(), ['code-review-qa', 'git-ci-release', 'security', 'unclassified']);
    assert.equal(overview.digest, instructions.slice(instructions.indexOf('Vault:')));

    const listed = structured(await callTool(port, token, 'catalog', { category: 'security' }));
    assert.equal(listed.total, 1);
    assert.equal(listed.skills[0].name, 'declared-one');
    assert.equal(listed.skills[0].source, 'declared');
    assert.match(listed.skills[0].handle, /^v:[0-9a-f]{24}$/);
    assert.equal(structured(await callTool(port, token, 'catalog', { category: 'UNCLASSIFIED' })).skills[0].name, 'mystery');

    const unknown = structured(await callTool(port, token, 'catalog', { category: 'nonsense' }));
    assert.equal(unknown.status, 'not_found');
    assert.ok(unknown.known_categories.includes('security'));
    assert.equal(unknown.mode, 'owner_vault');

    const hit = structured(await callTool(port, token, 'search', { query: 'reviewing a branch' }));
    assert.equal(hit.candidates[0].category, 'code-review-qa');
    assert.equal(structured(await callTool(port, token, 'describe', { handle: hit.candidates[0].handle })).candidate.category, 'code-review-qa');
  });
});

test('a skill added after the daemon started shows up in the next catalog', async () => {
  await withGateway({ 'code-review': skill('code-review', 'Use when reviewing a branch') }, async (port, token, vault) => {
    assert.equal(structured(await callTool(port, token, 'catalog', {})).total_skills, 1);
    await fs.mkdir(path.join(vault, 'fresh-security-audit'));
    await fs.writeFile(path.join(vault, 'fresh-security-audit', 'SKILL.md'), skill('fresh-security-audit', 'Security audit of secrets and auth'));
    await new Promise((resolve) => setTimeout(resolve, 1100)); // the vault rescans at most once a second
    const after = structured(await callTool(port, token, 'catalog', {}));
    assert.equal(after.total_skills, 2);
    assert.ok(after.categories.some((entry: { category: string }) => entry.category === 'security'));
  });
});

test('a category is capped at its limit', async () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < 60; i += 1) many[`review-${i}`] = skill(`review-${i}`, 'Use when reviewing a branch and test it');
  await withGateway(many, async (port, token) => {
    const capped = structured(await callTool(port, token, 'catalog', { category: 'code-review-qa', limit: 5 }));
    assert.equal(capped.skills.length, 5);
    assert.equal(capped.total, 60);
    assert.equal(structured(await callTool(port, token, 'catalog', { category: 'code-review-qa', limit: 9999 })).skills.length, 50);
    assert.equal(structured(await callTool(port, token, 'catalog', { category: 'code-review-qa' })).skills.length, 30);
  });
});

test('a huge name or description cannot make search, describe or catalog answers huge', async () => {
  const long = 'x'.repeat(5000);
  await withGateway({
    'review-big': skill(`review-${long}`, `Use when reviewing a branch ${long}`),
    'review-small': skill('review-small', 'Use when reviewing a branch'),
  }, async (port, token) => {
    const listed = structured(await callTool(port, token, 'catalog', { category: 'code-review-qa' }));
    assert.equal(listed.total, 2);
    for (const entry of listed.skills) {
      assert.ok(entry.name.length <= maxSkillNameChars, `name ${entry.name.length}`);
      assert.ok(entry.description.length <= 140, `description ${entry.description.length}`);
    }
    const hits = structured(await callTool(port, token, 'search', { query: 'reviewing a branch' })).candidates;
    assert.equal(hits.length, 2);
    for (const hit of hits) assert.ok(hit.name.length <= 200 && hit.description.length <= 1024);
    const described = structured(await callTool(port, token, 'describe', { handle: hits[0].handle })).candidate;
    assert.ok(described.name.length <= 200);
    const reply = await callTool(port, token, 'catalog', { category: 'code-review-qa' });
    assert.ok(JSON.stringify(reply.json).length < 4000, `${JSON.stringify(reply.json).length} bytes for two entries`);
  });
});
