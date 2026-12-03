import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fakeClaudeSource } from './fixtures/fake-claude.js';
import { fakeCodexSource } from './fixtures/fake-codex.js';
import { isRecord } from './fixtures/is-record.js';
import { codexConfigs, recordClaude, recordCodex } from './fixtures/host-contracts/scenarios.js';

const contract = async (host: 'codex' | 'claude') => {
  const parsed: unknown = JSON.parse(await fs.readFile(path.join('tests', 'fixtures', 'host-contracts', `${host}.json`), 'utf8'));
  if (!isRecord(parsed) || typeof parsed.binary !== 'string' || !Array.isArray(parsed.steps)) throw new Error(`${host}.json is not a recorded contract`);
  return { binary: parsed.binary, steps: parsed.steps };
};

async function standIn(name: string, source: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-contract-bin-'));
  const bin = path.join(dir, name);
  await fs.writeFile(bin, source, { mode: 0o755 });
  return { bin, remove: () => fs.rm(dir, { recursive: true, force: true }) };
}

test('the stand-in codex answers every recorded config the way the real Codex did', async () => {
  const recorded = await contract('codex');
  assert.equal(recorded.steps.length, Object.keys(codexConfigs).length, 'the recording covers every config in the scenario');
  const fake = await standIn('codex', fakeCodexSource(process.execPath));
  try {
    assert.equal(execFileSync(fake.bin, ['--version'], { encoding: 'utf8' }).trim(), recorded.binary);
    assert.deepEqual(await recordCodex(fake.bin), recorded.steps);
  } finally {
    await fake.remove();
  }
});

test('the stand-in claude answers every recorded step the way the real Claude Code did', async () => {
  const recorded = await contract('claude');
  const fake = await standIn('claude', fakeClaudeSource(process.execPath));
  try {
    assert.equal(execFileSync(fake.bin, ['--version'], { encoding: 'utf8' }).trim(), recorded.binary);
    assert.deepEqual(await recordClaude(fake.bin), recorded.steps);
  } finally {
    await fake.remove();
  }
});
