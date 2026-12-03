import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fakeCodexSource } from './fixtures/fake-codex.js';
import { callTool, cli, post, rpc, startDaemon } from './fixtures/gateway.js';

type Env = { base: string; vault: string; gateway: string; home: string; port: number; config: string; bin: string };

async function withEnv(run: (env: Env) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-install-')));
  const vault = path.join(base, 'vault');
  const gateway = path.join(base, 'gateway');
  const home = path.join(base, 'codex home'); // a space on purpose
  await fs.mkdir(path.join(vault, 'sample-skill'), { recursive: true });
  await fs.writeFile(path.join(vault, 'sample-skill', 'SKILL.md'), '---\nname: sample-skill\ndescription: A sample for the install test\n---\nbody\n');
  await fs.mkdir(home);
  const bin = path.join(base, 'codex');
  await fs.writeFile(bin, fakeCodexSource(process.execPath), { mode: 0o755 });
  // a daemon on the gateway folder, so a token the install creates can be tried for real
  await fs.mkdir(gateway, { mode: 0o700 });
  const daemon = await startDaemon(gateway);
  try {
    await run({ base, vault, gateway, home, port: daemon.port, config: path.join(home, 'config.toml'), bin });
  } finally {
    daemon.child.kill('SIGTERM');
    await new Promise((resolve) => daemon.child.once('exit', resolve));
    await fs.chmod(home, 0o755).catch(() => undefined);
    await fs.rm(base, { recursive: true, force: true });
  }
}

const install = (env: Env, extra: string[] = [], home = env.home) => cli(['install', '--target', 'codex', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--port', String(env.port), '--codex-home', home, '--codex-bin', env.bin, ...extra]);
const apply = (env: Env) => install(env, ['--apply']);
const uninstall = (env: Env, home = env.home) => cli(['uninstall', '--target', 'codex', '--gateway-dir', env.gateway, '--codex-home', home, '--codex-bin', env.bin]);
const codexList = (env: Env) => JSON.parse(spawnSync(env.bin, ['mcp', 'list', '--json'], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: env.home } }).stdout) as Array<{ name: string; transport: { url: string; http_headers: Record<string, string> | null } }>;
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
const tokenIn = (text: string) => /Bearer ([0-9a-f]{64})/.exec(text)?.[1];
const harnesses = (env: Env) => cli(['list', '--gateway-dir', env.gateway]).body.harnesses as Array<{ host: string }>;
const receiptFile = (env: Env) => path.join(env.gateway, 'installs', 'codex.json');
const ORIGINAL = '# my codex settings\nmodel = "gpt-6"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n';
const accepted = (env: Env, token: string) => post(env.port, rpc('tools/list'), { token }).then((reply) => reply.status);

test('preview describes the exact change, shows no token, and writes nothing', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    const { exit, body } = install(env);
    assert.equal(exit, 0, JSON.stringify(body));
    assert.equal(body.status, 'preview');
    assert.deepEqual(body.changes.map((c: { kind: string }) => c.kind), ['enroll_harness', 'write_skill', 'append_config', 'write_hint_hook', 'write_receipt']);
    const append = body.changes.find((c: { kind: string }) => c.kind === 'append_config').detail as string;
    assert.match(append, /\[mcp_servers\.theangry-skills\]\nurl = "http:\/\/127\.0\.0\.1:\d+\/mcp"\nhttp_headers = \{ Authorization = "Bearer <token created at apply>" \}/);
    assert.equal(tokenIn(JSON.stringify(body)), undefined, 'no real token anywhere in the preview');
    assert.match(body.reminder_hook, /\/hooks/);
    assert.equal(await exists(path.join(env.home, 'hooks.json')), false);
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL);
    assert.equal(await exists(path.join(env.home, 'skills')), false);
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
  });
});

test('apply appends one table, leaves the rest byte for byte, adds the router skill, and the token really works', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    const done = apply(env);
    assert.equal(done.exit, 0, JSON.stringify(done.body));
    assert.equal(done.body.reason, 'installed');
    const after = await fs.readFile(env.config, 'utf8');
    assert.ok(after.startsWith(ORIGINAL), 'everything that was in the file is untouched, in place');
    assert.match(after.slice(ORIGINAL.length), /^\n# added by TheAngrySkills: remove with `v2 gateway uninstall --target codex`\n\[mcp_servers\.theangry-skills\]\nurl = /);

    const mine = codexList(env).find((s) => s.name === 'theangry-skills')!;
    assert.equal(mine.transport.url, `http://127.0.0.1:${env.port}/mcp`);
    const token = tokenIn(after)!;
    assert.equal(mine.transport.http_headers!.Authorization, `Bearer ${token}`, 'Codex itself reads the entry');
    assert.ok(codexList(env).some((s) => s.name === 'other'), 'and the entry that was already there');

    assert.equal(await accepted(env, token), 200, 'the gateway accepts that token');
    const catalog = (await callTool(env.port, token, 'catalog', {})).json.result.structuredContent;
    assert.equal(catalog.status, 'ok');
    assert.equal(await accepted(env, '0'.repeat(64)), 401);
    assert.equal(JSON.stringify(done.body).includes(token), false, 'the token is never printed');

    const skill = await fs.readFile(path.join(env.home, 'skills', 'theangry-skills', 'SKILL.md'), 'utf8');
    assert.match(skill, /^---\nname: theangry-skills-router\n/);
    assert.ok(skill.includes('`theangry-skills` MCP server') && !skill.includes('ToolSearch') && !skill.includes('mcp__'), 'the Codex flavour of the router text');
    assert.deepEqual(harnesses(env).map((h) => h.host), ['codex']);
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    assert.equal(receipt.state, 'installed');
    assert.equal(JSON.stringify(receipt).includes(token), false, 'the receipt holds a hash, not the token');
    assert.equal((await fs.stat(receiptFile(env))).mode & 0o777, 0o600);
  });
});

test('uninstall puts the config back exactly and removes everything else it made', async () => {
  for (const original of [ORIGINAL, ORIGINAL.replace(/\n$/, ''), ORIGINAL.replace(/\n/g, '\r\n'), '']) {
    await withEnv(async (env) => {
      if (original !== '') await fs.writeFile(env.config, original);
      const done = apply(env);
      assert.equal(done.exit, 0, JSON.stringify(done.body));
      const token = tokenIn(await fs.readFile(env.config, 'utf8'))!;
      const written = await fs.readFile(env.config, 'utf8');
      const eol = original.includes('\r\n') ? '\r\n' : '\n';
      const expectedLeading = original === '' ? '' : (original.endsWith('\n') ? '' : eol) + eol;
      assert.ok(written.startsWith(original + expectedLeading + '# added by TheAngrySkills'), `the table starts after ${JSON.stringify(expectedLeading)}`);
      if (eol === '\r\n') assert.ok(written.includes('\r\n[mcp_servers.theangry-skills]\r\n') && !/[^\r]\n/.test(written.slice(original.length)), 'a CRLF file gets CRLF throughout the part that was added');
      const removed = uninstall(env);
      assert.equal(removed.exit, 0, JSON.stringify(removed.body));
      assert.equal(removed.body.reason, 'uninstalled');
      if (original === '') assert.equal(await exists(env.config), false, 'a file the install created is removed again');
      else assert.equal(await fs.readFile(env.config, 'utf8'), original, JSON.stringify(original));
      assert.equal(await exists(path.join(env.home, 'skills', 'theangry-skills')), false);
      assert.equal(await exists(receiptFile(env)), false);
      assert.deepEqual(harnesses(env), []);
      assert.equal(await accepted(env, token), 401, 'and the token is dead');
      assert.equal(uninstall(env).body.reason, 'not_installed');
    });
  }
});

test('a file that does not exist is created private, and a file that is readable by others is not changed in mode but warned about', async () => {
  await withEnv(async (env) => {
    assert.equal(apply(env).exit, 0);
    assert.equal((await fs.stat(env.config)).mode & 0o777, 0o600);
    assert.equal(uninstall(env).exit, 0);
    await fs.writeFile(env.config, ORIGINAL, { mode: 0o644 });
    await fs.chmod(env.config, 0o644);
    const preview = install(env);
    assert.match(preview.body.warning, /read by other users/);
    const done = apply(env);
    assert.match(done.body.warning, /read by other users/);
    assert.equal((await fs.stat(env.config)).mode & 0o777, 0o644, 'its permissions are the operator\'s, so they are left alone');
    assert.equal(uninstall(env).exit, 0);
    assert.equal((await fs.stat(env.config)).mode & 0o777, 0o644);
  });
});

test('what the operator added after the table survives uninstall; an edited table is left and reported', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const afterInstall = await fs.readFile(env.config, 'utf8');
    await fs.appendFile(env.config, '\n[mcp_servers.later]\nurl = "https://later.example/mcp"\n');
    assert.equal(uninstall(env).body.reason, 'uninstalled');
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL + '\n[mcp_servers.later]\nurl = "https://later.example/mcp"\n', 'only the table that was written is gone');

    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const edited = (await fs.readFile(env.config, 'utf8')).replace(/url = "http:\/\/127\.0\.0\.1:\d+\/mcp"/, 'url = "http://127.0.0.1:1/mcp"');
    await fs.writeFile(env.config, edited);
    const result = uninstall(env);
    assert.equal(result.body.reason, 'uninstalled_with_leftovers');
    assert.ok(result.body.kept.includes('config_entry_changed_kept'));
    assert.equal(await fs.readFile(env.config, 'utf8'), edited, 'the edited table is not touched');
    assert.equal(await exists(path.join(env.home, 'skills', 'theangry-skills')), false, 'the skill is gone');
    assert.deepEqual(harnesses(env), [], 'and the token is dead');
    assert.equal(await exists(receiptFile(env)), true, 'the receipt stays while a table of ours may be out there');
    // once the operator has dealt with it, uninstall finishes
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(uninstall(env).body.reason, 'uninstalled');
    assert.equal(await exists(receiptFile(env)), false);
    void afterInstall;
  });
});

test('the install is refused, with nothing changed, when it should not go ahead', async () => {
  await withEnv(async (env) => {
    const untouched = async (config: string | null) => {
      assert.equal(await exists(path.join(env.home, 'skills')), false, 'no skill folder');
      assert.equal(await exists(receiptFile(env)), false, 'no receipt');
      assert.deepEqual(harnesses(env), [], 'no token');
      if (config !== null) assert.equal(await fs.readFile(env.config, 'utf8'), config);
    };
    // the name is already in use, in either way of writing it
    for (const taken of ['[mcp_servers.theangry-skills]\nurl = "https://x.example/mcp"\n', '[mcp_servers."theangry-skills"]\nurl = "https://x.example/mcp"\n', 'mcp_servers.theangry-skills.url = "https://x.example/mcp"\n']) {
      await fs.writeFile(env.config, taken);
      assert.equal(apply(env).body.reason, 'mcp_name_taken', taken);
      await untouched(taken);
    }
    // a file Codex itself cannot read
    const broken = '[mcp_servers.x\nurl = ';
    await fs.writeFile(env.config, broken);
    assert.equal(apply(env).body.reason, 'codex_config_invalid');
    await untouched(broken);
    // a symlinked config (a rename would replace the link)
    await fs.rm(env.config);
    await fs.writeFile(path.join(env.base, 'dotfiles-config.toml'), ORIGINAL);
    await fs.symlink(path.join(env.base, 'dotfiles-config.toml'), env.config);
    assert.equal(apply(env).body.reason, 'config_is_symlink');
    await untouched(null);
    assert.equal(await fs.readFile(path.join(env.base, 'dotfiles-config.toml'), 'utf8'), ORIGINAL);
    await fs.rm(env.config);
    // a skill folder already there
    await fs.mkdir(path.join(env.home, 'skills', 'theangry-skills'), { recursive: true });
    assert.equal(apply(env).body.reason, 'skill_path_exists');
    await fs.rm(path.join(env.home, 'skills'), { recursive: true });
    // the vault must never be written into
    const inside = path.join(env.vault, 'codex-home');
    assert.equal(install(env, ['--apply'], inside).body.reason, 'codex_home_unsafe');
    assert.equal(await exists(inside), false);
    assert.equal(await exists(path.join(env.vault, 'sample-skill', 'SKILL.md')), true);
    // arguments
    assert.equal(cli(['install', '--target', 'codex', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--claude-config-dir', env.home]).body.reason, 'invalid_arguments');
    assert.equal(cli(['install', '--target', 'claude', '--gateway-dir', env.gateway, '--vault-root', env.vault, '--codex-home', env.home]).body.reason, 'invalid_arguments');
    assert.equal(cli(['install', '--target', 'cursor', '--gateway-dir', env.gateway, '--vault-root', env.vault]).body.reason, 'unsupported_target');
    assert.equal(install(env, [], path.join(env.base, 'a', 'b', 'home')).body.status, 'preview', 'a Codex home that does not exist yet is fine');
    await untouched(null);
  });
});

test('a second install is refused, and uninstall for another home is refused', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    assert.equal(apply(env).body.reason, 'already_installed');
    assert.equal(uninstall(env, path.join(env.base, 'other-home')).body.reason, 'codex_home_mismatch');
    assert.equal(await exists(receiptFile(env)), true);
    assert.equal(uninstall(env).exit, 0);
  });
});

test('a failure part way undoes every step, token included', async () => {
  await withEnv(async (env) => {
    await fs.mkdir(path.join(env.home, 'skills'));
    await fs.writeFile(env.config, ORIGINAL);
    await fs.chmod(env.home, 0o555); // the skill can be written (skills/ is writable) but the config cannot be replaced
    try {
      const failed = apply(env);
      assert.equal(failed.exit, 1);
      assert.equal(failed.body.reason, 'install_rolled_back');
      assert.ok(failed.body.failed_after.includes('write_skill'), JSON.stringify(failed.body));
      assert.equal(failed.body.incomplete_cleanup, undefined);
    } finally {
      await fs.chmod(env.home, 0o755);
    }
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL);
    assert.equal(await exists(path.join(env.home, 'skills', 'theangry-skills')), false, 'the skill was taken out again');
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), [], 'and the token was revoked');
    assert.equal(apply(env).exit, 0, 'and a later install is clean');
  });
});

test('an install that died after writing the table is cleaned up by uninstall', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    receipt.state = 'installing';
    await fs.writeFile(receiptFile(env), JSON.stringify(receipt), { mode: 0o600 });
    assert.equal(apply(env).body.reason, 'incomplete_install');
    const removed = uninstall(env);
    assert.equal(removed.body.reason, 'uninstalled');
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL);
    assert.deepEqual(harnesses(env), []);
  });
});

test('a receipt that is not what this install would have written is refused', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const good = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    for (const edit of [
      (r: any) => { r.config_path = path.join(env.base, 'elsewhere.toml'); },
      (r: any) => { r.skill_dir = path.join(env.base, 'elsewhere'); },
      (r: any) => { r.leading = 'x'; },
      (r: any) => { r.files = [{ path: '../escape', sha256: 'a'.repeat(64) }]; },
      (r: any) => { r.target = 'claude'; },
      (r: any) => { r.url = 'http://example.com/mcp'; },
    ]) {
      const bad = JSON.parse(JSON.stringify(good));
      edit(bad);
      await fs.writeFile(receiptFile(env), JSON.stringify(bad));
      assert.equal(uninstall(env).body.reason, 'receipt_invalid');
    }
    await fs.writeFile(receiptFile(env), JSON.stringify(good));
    assert.equal(uninstall(env).exit, 0);
  });
});

test('a table with the right URL but another token is not the one that was written, and a second copy is never removed', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const installed = await fs.readFile(env.config, 'utf8');
    const swapped = installed.replace(/Bearer [0-9a-f]{64}/, `Bearer ${'ab'.repeat(32)}`);
    await fs.writeFile(env.config, swapped);
    const result = uninstall(env);
    assert.ok(result.body.kept.includes('config_entry_changed_kept'), JSON.stringify(result.body));
    assert.equal(await fs.readFile(env.config, 'utf8'), swapped, 'someone else\'s token is left alone');

    // the same table written twice: one of them is not ours to say which
    await fs.writeFile(env.config, installed);
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    assert.ok(receipt);
    const table = installed.slice(ORIGINAL.length);
    await fs.writeFile(env.config, installed + table);
    const twice = uninstall(env);
    assert.ok(twice.body.kept.includes('config_entry_changed_kept'), JSON.stringify(twice.body));
    assert.equal(await fs.readFile(env.config, 'utf8'), installed + table);
  });
});

test('an uninstall that cannot write the config back says so and keeps its receipt, so it can be finished', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const installed = await fs.readFile(env.config, 'utf8');
    await fs.chmod(env.home, 0o555); // the config cannot be replaced
    try {
      const result = uninstall(env);
      assert.equal(result.body.reason, 'uninstalled_with_leftovers');
      assert.ok(result.body.kept.includes('config_entry_not_removed'), JSON.stringify(result.body));
    } finally {
      await fs.chmod(env.home, 0o755);
    }
    assert.equal(await fs.readFile(env.config, 'utf8'), installed, 'nothing was half done to it');
    assert.equal(await exists(receiptFile(env)), true, 'the receipt stays: it is the only record of the table');
    assert.equal(uninstall(env).body.reason, 'uninstalled', 'and the uninstall finishes once it can');
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL);
  });
});

import { installCodex, uninstallCodex, undoConfigEntry } from '../src/gateway/install-codex.js';

test('a key the operator added after the table is not left behind to re-attach to another server, and a sub-table of ours is not orphaned', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const installed = await fs.readFile(env.config, 'utf8');
    for (const added of ['enabled = false\n', '# note\n\nstartup_timeout_sec = 5\n', '\n[mcp_servers.theangry-skills.env]\nX = "1"\n', '[ mcp_servers . "theangry-skills" . env ]\nX = "1"\n']) {
      await fs.writeFile(env.config, installed + added);
      const result = uninstall(env);
      assert.ok(result.body.kept.includes('config_entry_changed_kept'), `${JSON.stringify(added)}: ${JSON.stringify(result.body)}`);
      assert.equal(await fs.readFile(env.config, 'utf8'), installed + added, 'the file is exactly as the operator left it');
      // `other` kept its own settings: nothing was detached and re-attached
      assert.equal((await fs.readFile(env.config, 'utf8')).startsWith(ORIGINAL), true);
    }
    // blank lines and comments, then another table, are fine
    await fs.writeFile(env.config, installed + '\n# my other server\n\n[mcp_servers.later]\nenabled = false\n');
    assert.equal(uninstall(env).body.reason, 'uninstalled');
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL + '\n# my other server\n\n[mcp_servers.later]\nenabled = false\n');
  });
});

test('uninstall does not follow a skill folder that was replaced by a link into the vault', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const skillDir = path.join(env.home, 'skills', 'theangry-skills');
    const inVault = path.join(env.vault, 'theangry-skills');
    await fs.rename(skillDir, inVault);
    await fs.symlink(inVault, skillDir);
    const result = uninstall(env);
    assert.ok(result.body.kept.includes('skill_dir_redirected_kept'), JSON.stringify(result.body));
    assert.equal(await fs.readFile(path.join(inVault, 'SKILL.md'), 'utf8').then((t) => t.length > 0), true, 'what is in the vault is still there');
    assert.equal((await fs.lstat(skillDir)).isSymbolicLink(), true, 'and the link was not touched either');
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL, 'the rest of the uninstall still happened');
    assert.deepEqual(harnesses(env), []);
  });
});

test('two installs at once: one wins, and the loser cannot delete the winner\'s receipt', async () => {
  for (let round = 0; round < 3; round += 1) {
    await withEnv(async (env) => {
      await fs.writeFile(env.config, ORIGINAL);
      const make = () => ({ gatewayDir: env.gateway, vaultRoot: env.vault, port: env.port, codexHome: env.home, codexBin: env.bin, serveCommand: 'serve' });
      const results = await Promise.all([installCodex(make(), true), installCodex(make(), true)]);
      const installed = results.filter((r) => r.reason === 'installed');
      assert.equal(installed.length, 1, JSON.stringify(results.map((r) => r.reason)));
      assert.equal(await exists(receiptFile(env)), true, 'the winner\'s receipt is still there');
      const removed = await uninstallCodex(make());
      assert.equal(removed.reason, 'uninstalled', `round ${round}: ${JSON.stringify(removed)}`);
      assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL);
      assert.deepEqual(harnesses(env), []);
    });
  }
});

test('a rollback that cannot take its config entry out says so, instead of calling itself complete', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    const installed = await fs.readFile(env.config, 'utf8');
    // changed: left alone, and reported as not undone
    const edited = installed.replace(/url = "http:\/\/127\.0\.0\.1:\d+\/mcp"/, 'url = "http://127.0.0.1:1/mcp"');
    await fs.writeFile(env.config, edited);
    await assert.rejects(undoConfigEntry(receipt), /config_entry_changed/);
    assert.equal(await fs.readFile(env.config, 'utf8'), edited);
    // exactly as written: removed; gone: fine
    await fs.writeFile(env.config, installed);
    await undoConfigEntry(receipt);
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL);
    await undoConfigEntry(receipt);
  });
});

test('however TOML spells a header or a comment, what follows our table is never orphaned or re-attached', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const installed = await fs.readFile(env.config, 'utf8');
    const added = [
      '# [operator note]\nenabled = false\n',                                          // a bracket inside a comment must not look like a header
      '#[x]\nenabled = false\n',
      '["mcp_servers"."theangry-skills".metadata]\nX = "1"\n',                         // quoted spellings of a sub-table of ours
      `['mcp_servers'.'theangry-skills'.metadata]\nX = "1"\n`,
      '[mcp_servers."theangry-skills".metadata]\nX = "1"\n',
      '[ mcp_servers . theangry-skills . metadata ]\nX = "1"\n',
      'mcp_servers.theangry-skills.startup_timeout_sec = 3\n',                         // a dotted key at the top level, aimed at us
    ];
    // a spelling no text search for the name can see: the name written with an escape. Only Codex's own reading notices.
    const escaped = '[mcp_servers."theangry\\u002dskills".metadata]\nX = "1"\n';
    await fs.writeFile(env.config, installed + escaped);
    assert.ok(codexList(env).some((s) => s.name === 'other'), 'the file reads fine before');
    const viaCodex = uninstall(env);
    assert.ok(viaCodex.body.kept.includes('config_entry_changed_kept'), JSON.stringify(viaCodex.body));
    assert.equal(await fs.readFile(env.config, 'utf8'), installed + escaped, 'and is left alone: removing our table would have broken it');
    // without Codex to ask, the structural checks stand on their own for every spelling that contains the name
    const receipt = JSON.parse(await fs.readFile(receiptFile(env), 'utf8'));
    for (const extra of added) {
      await fs.writeFile(env.config, installed + extra);
      await assert.rejects(undoConfigEntry(receipt), /config_entry_changed/, JSON.stringify(extra));
      assert.equal(await fs.readFile(env.config, 'utf8'), installed + extra);
    }
    for (const extra of added) {
      await fs.writeFile(env.config, installed + extra);
      const result = uninstall(env);
      assert.ok(result.body.kept.includes('config_entry_changed_kept'), `${JSON.stringify(extra)}: ${JSON.stringify(result.body)}`);
      assert.equal(await fs.readFile(env.config, 'utf8'), installed + extra, 'the file is exactly as the operator left it');
      // and Codex still reads it: nothing was broken
      assert.ok(codexList(env).some((s) => s.name === 'other'));
    }
  });
});

test('an operator\'s own invalid-for-Codex table elsewhere does not stop the uninstall from removing ours', async () => {
  await withEnv(async (env) => {
    await fs.writeFile(env.config, ORIGINAL);
    assert.equal(apply(env).exit, 0);
    const installed = await fs.readFile(env.config, 'utf8');
    const later = '\n[mcp_servers.later]\nenabled = false\n'; // no transport at all: Codex cannot load the file even now
    await fs.writeFile(env.config, installed + later);
    assert.equal(uninstall(env).body.reason, 'uninstalled');
    assert.equal(await fs.readFile(env.config, 'utf8'), ORIGINAL + later);
  });
});

test('an install that Codex then refuses to read is taken back out, config and all', async () => {
  await withEnv(async (env) => {
    // an inline table for mcp_servers: valid TOML, readable by Codex, and a header below it redefines it
    const original = 'mcp_servers = {}\n';
    await fs.writeFile(env.config, original);
    const plan = install(env);
    assert.equal(plan.body.status, 'preview', JSON.stringify(plan.body));
    const failed = apply(env);
    assert.equal(failed.exit, 1, JSON.stringify(failed.body));
    assert.equal(failed.body.reason, 'install_rolled_back');
    assert.ok(failed.body.failed_after.includes('write_skill'));
    assert.equal(failed.body.incomplete_cleanup, undefined);
    assert.equal(await fs.readFile(env.config, 'utf8'), original, 'the config is back exactly as it was');
    assert.equal(await exists(path.join(env.home, 'skills', 'theangry-skills')), false);
    assert.equal(await exists(receiptFile(env)), false);
    assert.deepEqual(harnesses(env), []);
  });
});
