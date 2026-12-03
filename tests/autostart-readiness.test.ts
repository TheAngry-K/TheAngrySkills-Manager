import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function unusedPort(): Promise<number> {
  await using server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.notEqual(address.port, 4791, 'refusing the live gateway port');
  return address.port;
}

const fakeLaunchctl = `#!/bin/sh
set -eu
if [ "$#" -eq 2 ] && [ "$1" = print ] && [ "$2" = "$FIXTURE_DOMAIN/$FIXTURE_LABEL" ]; then
  if [ ! -f "$FIXTURE_TRACE" ]; then
    printf 'absent\n' > "$FIXTURE_TRACE"
    exit 113
  fi
  [ -f "$FIXTURE_LOADED" ] || exit 113
  printf 'running\n' >> "$FIXTURE_TRACE"
  printf 'path = %s\nstate = running\n' "$FIXTURE_PLIST"
  exit 0
fi
if [ "$#" -eq 3 ] && [ "$1" = bootstrap ] && [ "$2" = "$FIXTURE_DOMAIN" ] && [ "$3" = "$FIXTURE_PLIST" ] && [ -f "$3" ]; then
  printf 'bootstrap\n' >> "$FIXTURE_TRACE"
  : > "$FIXTURE_LOADED"
  exit 0
fi
printf 'unexpected: %s\n' "$*" >> "$FIXTURE_TRACE"
exit 2
`;

test('autostart fails when the installed job is running but the gateway is not listening', { skip: process.platform !== 'darwin' }, async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'autostart-readiness-'));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const home = path.join(scratch, 'home');
  const tmp = path.join(scratch, 'tmp');
  const bin = path.join(scratch, 'bin');
  await Promise.all([home, tmp, bin].map((dir) => fs.mkdir(dir)));
  await fs.writeFile(path.join(bin, 'launchctl'), fakeLaunchctl, { mode: 0o700 });

  const label = `com.theangryskills.gateway.${path.basename(scratch)}`;
  const gateway = path.join(scratch, 'gateway');
  const agents = path.join(home, 'Library', 'LaunchAgents');
  const plist = path.join(agents, `${label}.plist`);
  const log = path.join(gateway, 'gateway.log');
  const trace = path.join(scratch, 'launchctl.trace');
  const port = await unusedPort();
  const child = spawnSync(process.execPath, [path.join(import.meta.dirname, '../src/cli.js'), 'v2', 'gateway', 'autostart',
    '--gateway-dir', gateway, '--launch-agents-dir', agents, '--label', label, '--port', String(port), '--apply', '--json'], {
    cwd: scratch, encoding: 'utf8', timeout: 20_000,
    env: { HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, PATH: bin, FIXTURE_DOMAIN: `gui/${process.getuid?.() ?? 0}`,
      FIXTURE_LABEL: label, FIXTURE_PLIST: plist, FIXTURE_TRACE: trace, FIXTURE_LOADED: path.join(scratch, 'loaded') },
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.match(await fs.readFile(trace, 'utf8'), /^absent\nbootstrap\n(?:running\n)+$/);
  const installed = await fs.readFile(plist, 'utf8');
  assert.ok(installed.includes(`<key>Label</key><string>${label}</string>`));
  assert.equal(child.status, 1, `CLI output: ${child.stdout.trim()}`);
  const body: unknown = JSON.parse(child.stdout);
  assert.deepEqual(body, { schema_version: 'theangryskills.gateway.v1', status: 'unavailable',
    reason: 'autostart_not_ready_check_gateway_log', listening: false, plist, label, port, log });
});
