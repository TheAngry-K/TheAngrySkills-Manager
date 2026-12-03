/**
 * A stand-in `openclaw` that behaves the way OpenClaw was observed to behave in an isolated state directory (see the notes in
 * src/gateway/install-openclaw.ts): the same commands, outputs and exit codes, state in OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH, and a
 * `.bak` copy of the previous config. The real CLI takes seconds to tens of seconds per command, so the logic is tested against this and
 * the real binary has its own end-to-end test (THEANGRY_REAL_OPENCLAW=1).
 *
 * Plugins (observed on 2026.11.6): `plugins install --link --force --accept-capabilities <dir>` adds the folder to plugins.load.paths and an
 * install record (without both flags it cancels); `config set|get plugins.entries.<id>.config.<key>` works one key at a time; `plugins
 * enable <id>`; `plugins inspect <id> --json` prints noise lines and then JSON (install.installPath, plugin.id, plugin.enabled) and exits 1
 * for a plugin it does not know; `plugins uninstall --force <id>` removes the settings, install record and load path, leaves the linked
 * folder's files, and leaves `plugins.entries.<id> = {enabled: false}`. Skills and MCP commands are those of 2026.10.10-beta.5, still
 * used to test the removal of installs the first design made: `mcp add` really connects to the gateway with the header before it saves.
 *
 * FAKE_OPENCLAW_FAIL=<skills-install|mcp-add|mcp-unset|mcp-show|show-all|plugins-install|plugins-enable|plugins-uninstall|plugins-inspect|config-set|config-get>
 * makes that command fail (show-all: only `mcp show` with no name; plugins-inspect: exits 2, as an OpenClaw that cannot answer);
 * FAKE_OPENCLAW_SAVE_URL makes `mcp add` save that URL instead of the one it was given;
 * FAKE_OPENCLAW_BASEDIR makes `skills info` report that folder as where the skill lives;
 * FAKE_OPENCLAW_INSTALL_PATH makes `plugins inspect` report that folder as where the plugin is linked;
 * FAKE_OPENCLAW_CONFIG_REPORTED makes `mcp show` print that path as its configuration file;
 * Agent skill lists (observed on 2026.11.10): `config get agents --json` prints the agents, with `main` when none is configured;
 * `config set agents.entries.<id>.skills <json> --strict-json` and `config unset agents.entries.<id>.skills`; `skills list --agent <id>
 * --json` lists the skills in FAKE_OPENCLAW_SKILLS (a JSON array of {name, description}) with blockedByAgentFilter from that agent's
 * list (else agents.defaults.skills), and fails for an agent it does not know. FAKE_OPENCLAW_FAIL=config-write-rejected makes a config
 * write fail the way OpenClaw's guard against a sharply shrinking config does.
 * FAKE_OPENCLAW_DROP_IN_SOURCE=<name> makes `skills install` leave a file of that name in the source folder it was given (someone else writing there); FAKE_OPENCLAW_LOG names a file that
 * every invocation's arguments are appended to.
 */
export const fakeOpenclawSource = (nodePath: string) => `#!${nodePath}
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
if (process.env.FAKE_OPENCLAW_LOG) fs.appendFileSync(process.env.FAKE_OPENCLAW_LOG, JSON.stringify(argv) + '\\n');
const state = process.env.OPENCLAW_STATE_DIR || path.join(require('node:os').homedir(), '.openclaw');
const configPath = process.env.OPENCLAW_CONFIG_PATH || path.join(state, 'openclaw.json');
const fail = process.env.FAKE_OPENCLAW_FAIL;
const out = (text) => process.stdout.write(text + '\\n');
const err = (text) => process.stderr.write(text + '\\n');
const shownPath = process.env.FAKE_OPENCLAW_CONFIG_REPORTED || configPath;
const readConfig = () => { try { return JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { return {}; } };
const writeConfig = (config) => {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  if (fs.existsSync(configPath)) fs.copyFileSync(configPath, configPath + '.bak'); // OpenClaw keeps the previous config
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
};
const redacted = (server) => ({ ...server, headers: server.headers ? Object.fromEntries(Object.keys(server.headers).map((k) => [k, '__OPENCLAW_REDACTED__'])) : undefined });
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const noise = () => err('[skills] Skipping invalid skill: file=' + state + '/plugin-skills/canvas/SKILL.md error=symlink prefix resolves outside the root ancestry');

(async () => {
  const [a, b] = argv;
  if (a === 'mcp' && b === 'show') {
    const name = argv[2];
    if (fail === 'mcp-show' || (fail === 'show-all' && !name)) { err('openclaw: something broke'); process.exit(2); }
    const servers = (readConfig().mcp || {}).servers || {};
    if (!name) { out('OpenClaw-managed MCP servers (' + shownPath + '):'); out(JSON.stringify(Object.fromEntries(Object.entries(servers).map(([k, v]) => [k, redacted(v)])), null, 2)); return; }
    if (!servers[name]) { err('No MCP server named "' + name + '" in ' + configPath + '. Run openclaw mcp list to see configured servers.'); process.exit(1); }
    out('OpenClaw-managed MCP server "' + name + '" (' + shownPath + '):'); out(JSON.stringify(redacted(servers[name]), null, 2)); return;
  }
  if (a === 'mcp' && b === 'add') {
    const name = argv[2];
    const config = readConfig();
    const servers = ((config.mcp || {}).servers) || {};
    if (servers[name]) { err('MCP server "' + name + '" already exists.'); process.exit(1); }
    const url = flag('--url');
    const header = flag('--header') || '';
    const [hk, ...hv] = header.split('=');
    try {
      if (fail === 'mcp-add') throw new Error('forced failure');
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', [hk]: hv.join('=') }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
      if (response.status !== 200) throw new Error('HTTP ' + response.status);
    } catch (error) { err('MCP check failed for "' + name + '" in ' + configPath + ': ' + error.message); process.exit(1); }
    config.mcp = config.mcp || {}; config.mcp.servers = servers;
    servers[name] = { url: process.env.FAKE_OPENCLAW_SAVE_URL || url, transport: flag('--transport'), headers: { [hk]: hv.join('=') } };
    writeConfig(config);
    out('Saved MCP server "' + name + '" to ' + configPath + '.'); return;
  }
  if (a === 'mcp' && b === 'unset') {
    const name = argv[2];
    const config = readConfig();
    const servers = ((config.mcp || {}).servers) || {};
    if (!servers[name]) { err('No MCP server named "' + name + '" in ' + configPath + '. Run openclaw mcp list to see configured servers.'); process.exit(1); }
    if (fail === 'mcp-unset') { err('could not write the config'); process.exit(1); }
    delete servers[name]; writeConfig(config);
    out('Removed MCP server "' + name + '" from ' + configPath + '.'); return;
  }
  if (a === 'skills' && b === 'install') {
    noise();
    const slug = flag('--as');
    const source = argv[argv.length - 1];
    const dest = path.join(state, 'skills', slug);
    if (fail === 'skills-install') { err('install policy blocked this skill'); process.exit(1); }
    if (fs.existsSync(dest)) { err('Skill already exists at ' + dest + '. Re-run with force/update.'); process.exit(1); }
    if (process.env.FAKE_OPENCLAW_DROP_IN_SOURCE) fs.writeFileSync(path.join(source, process.env.FAKE_OPENCLAW_DROP_IN_SOURCE), 'precious');
    out('Installing to ' + dest + '…');
    fs.mkdirSync(path.join(dest, '.openclaw'), { recursive: true });
    fs.copyFileSync(path.join(source, 'SKILL.md'), path.join(dest, 'SKILL.md'));
    fs.writeFileSync(path.join(dest, '.openclaw', 'source-origin.json'), JSON.stringify({ version: 1, source: 'path', spec: source, slug, installedAt: Date.now() }, null, 2));
    err('Skill files changed, but local Gateway refresh failed: gateway skills.status requires credentials before opening a websocket');
    out('Installed ' + slug + ' from path -> ' + dest); return;
  }
  if (a === 'skills' && b === 'list') {
    const id = flag('--agent');
    const agents = readConfig().agents || {};
    const entries = agents.entries || { main: {} };
    if (!entries[id]) { out(JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'Unknown agent id "' + id + '".' } })); process.exit(1); }
    const list = Object.prototype.hasOwnProperty.call(entries[id], 'skills') ? entries[id].skills : (agents.defaults || {}).skills;
    const skills = JSON.parse(process.env.FAKE_OPENCLAW_SKILLS || '[]').map((s) => ({ ...s, eligible: true, disabled: false, blockedByAgentFilter: Array.isArray(list) && !list.includes(s.name) }));
    out(JSON.stringify({ workspaceDir: path.join(state, 'workspace'), skills }, null, 2)); return;
  }
  if (a === 'skills' && b === 'info') {
    noise();
    const dest = path.join(state, 'skills', argv[2]);
    if (!fs.existsSync(dest)) { err('Skill "' + argv[2] + '" not found.'); process.exit(1); }
    const real = fs.realpathSync(dest);
    const reported = process.env.FAKE_OPENCLAW_BASEDIR || real;
    out(JSON.stringify({ name: argv[2], source: 'openclaw-managed', filePath: path.join(reported, 'SKILL.md'), baseDir: reported, eligible: true })); return;
  }
  if (a === 'plugins' || a === 'config') {
    const plugins = (config) => { config.plugins = config.plugins || {}; config.plugins.load = config.plugins.load || {}; config.plugins.load.paths = config.plugins.load.paths || []; config.plugins.installs = config.plugins.installs || {}; config.plugins.entries = config.plugins.entries || {}; return config.plugins; };
    const stop = (code, name) => { if (fail === name) { err('openclaw: forced failure of ' + name); process.exit(code); } };
    if (a === 'plugins' && b === 'install') {
      stop(1, 'plugins-install');
      const dir = argv[argv.length - 1];
      if (!argv.includes('--force') || !argv.includes('--accept-capabilities')) { err('Cancelled: this plugin is outside ClawHub review. Re-run with --force and --accept-capabilities to install it.'); process.exit(1); }
      let id;
      try { id = JSON.parse(fs.readFileSync(path.join(dir, 'openclaw.plugin.json'), 'utf8')).id; } catch { err('No openclaw.plugin.json in ' + dir); process.exit(1); }
      const config = readConfig(); const p = plugins(config);
      if (p.installs[id]) { err('Plugin "' + id + '" is already installed.'); process.exit(1); }
      out('WARNING - Installing plugin from local path: ' + dir);
      out('This source is outside ClawHub review and trust metadata. Only continue if you trust the publisher, package contents, and install source.');
      p.load.paths.push(dir); p.installs[id] = { source: 'path', installPath: dir, sourcePath: dir };
      writeConfig(config);
      out('Linked plugin path: ' + dir); out('Saved for the next Gateway start.'); return;
    }
    if (a === 'plugins' && b === 'enable') {
      stop(1, 'plugins-enable');
      const config = readConfig(); const p = plugins(config);
      if (!p.installs[argv[2]]) { err('Plugin not found: ' + argv[2]); process.exit(1); }
      p.entries[argv[2]] = { ...(p.entries[argv[2]] || {}), enabled: true }; writeConfig(config);
      out('Enabled plugin "' + argv[2] + '". Saved for the next Gateway start.'); return;
    }
    if (a === 'plugins' && b === 'inspect') {
      noise();
      stop(2, 'plugins-inspect');
      const p = plugins(readConfig()); const id = argv[2]; const record = p.installs[id];
      out('[plugins] registry loaded');
      if (!record) { out(JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'Plugin not found: ' + id } }, null, 2)); process.exit(1); }
      const where = process.env.FAKE_OPENCLAW_INSTALL_PATH || record.installPath;
      out(JSON.stringify({ workspaceDir: path.join(state, 'workspace'), plugin: { id, enabled: Boolean((p.entries[id] || {}).enabled), rootDir: where, source: path.join(where, 'index.js') }, install: { installPath: where, sourcePath: where, source: 'path' } }, null, 2)); return;
    }
    if (a === 'plugins' && b === 'uninstall') {
      stop(1, 'plugins-uninstall');
      const id = argv[argv.length - 1];
      const config = readConfig(); const p = plugins(config);
      if (!p.installs[id]) { err('Plugin not found: ' + id); process.exit(1); }
      if (!argv.includes('--force')) { err('Cancelled: pass --force to uninstall without asking.'); process.exit(1); }
      p.load.paths = p.load.paths.filter((x) => x !== p.installs[id].installPath);
      delete p.installs[id]; p.entries[id] = { enabled: false };
      writeConfig(config);
      out('Uninstalled plugin "' + id + '". Removed: plugin settings, install record, load path.'); return;
    }
    const agentSkills = /^agents\.entries\.([A-Za-z0-9_-]+)\.skills$/.exec(argv[2] || '');
    if (a === 'config' && (b === 'set' || b === 'unset') && agentSkills) {
      stop(1, 'config-set');
      if (fail === 'config-write-rejected') { err('Config write rejected: ' + configPath + ' (size-drop:2260->992). Rejected payload saved to ' + configPath + '.rejected.'); process.exit(1); }
      const config = readConfig(); config.agents = config.agents || {}; config.agents.entries = config.agents.entries || { main: {} };
      const agent = config.agents.entries[agentSkills[1]] = config.agents.entries[agentSkills[1]] || {};
      if (b === 'set') agent.skills = JSON.parse(argv[3]); else delete agent.skills;
      writeConfig(config);
      out((b === 'set' ? 'Updated ' : 'Removed ') + argv[2] + '. Change will apply without restarting the gateway.'); return;
    }
    if (a === 'config' && b === 'set') {
      stop(1, 'config-set');
      const keys = argv[2].split('.');
      if (keys.slice(0, 2).join('.') !== 'plugins.entries' || keys[3] !== 'config' || keys.length !== 5) { err('fake openclaw: unsupported config path ' + argv[2]); process.exit(64); }
      const config = readConfig(); const p = plugins(config);
      p.entries[keys[2]] = p.entries[keys[2]] || {}; p.entries[keys[2]].config = p.entries[keys[2]].config || {};
      p.entries[keys[2]].config[keys[4]] = argv[3]; writeConfig(config);
      out('Updated ' + argv[2] + '. Change will apply without restarting the gateway.'); return;
    }
    if (a === 'config' && b === 'get') {
      stop(1, 'config-get');
      let value = readConfig();
      if (argv[2] === 'agents') { value = { ...(value.agents || {}), entries: (value.agents || {}).entries || { main: {} } }; out(JSON.stringify(value, null, 2)); return; }
      for (const key of argv[2].split('.')) value = value === undefined || value === null ? undefined : value[key];
      if (value === undefined) { err('Config path not found: ' + argv[2]); process.exit(1); }
      out(typeof value === 'string' ? value : JSON.stringify(value, null, 2)); return;
    }
  }
  err('fake openclaw: unsupported ' + argv.join(' ')); process.exit(64);
})();
`;
