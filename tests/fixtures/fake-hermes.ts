import { dumpYaml, parseYaml } from './mini-yaml.js';

/**
 * A stand-in `hermes` that behaves the way Hermes v0.22.5 was observed to behave in an isolated HERMES_HOME (see the notes in
 * src/gateway/install-hermes.ts): `config get|set|unset` on dotted keys of config.yaml (block-style YAML, as Hermes writes it) and on upper-case
 * names in .env, exit 1 and "Config key not set: <key>" for a key that is not there, credentials printed as their first four and
 * last four characters ("***" under twelve; a ${NAME} in a value is expanded from .env first, as Hermes does when it reads a header), `config get` of a whole entry as indented YAML,
 * `config path` / `config env-path`, an unset that leaves no empty parent behind and exits 1 for a key that is not there, and `skills list --source local` listing
 * every folder of HERMES_HOME/skills that holds a SKILL.md as a local, enabled skill. The real CLI is slow and prepares a Python
 * runtime for a new home, so the logic is tested against this and the real binary has its own end-to-end test (THEANGRY_REAL_HERMES=1).
 *
 * FAKE_HERMES_FAIL=<paths|set-url|set-header|set-token|unset|get|skills-list|get-exit1|get-unset-exit2|get-unset-then-more> makes that command fail (get: every `config get`; get-exit1: exit 1 with
 * some other message; get-unset-exit2: the "not set" message but exit 2; get-unset-then-more: the "not set" message, then another line, exit 1);
 * FAKE_HERMES_LIE_HEADER makes `config get` report a different Authorization header; FAKE_HERMES_STORE_OTHER_TOKEN makes `config set` store a different value for an .env key than it was given ("lookalike": one with the same first and last four characters);
 * FAKE_HERMES_PATHS_ELSEWHERE makes `config path` / `config env-path` name files outside the home ("config" or "env": only that one);
 * FAKE_HERMES_ENV_MODE=<octal> is the mode `config set` gives a .env it creates; FAKE_HERMES_DISABLE_SKILL lists the skill as disabled; FAKE_HERMES_UNSET_VANISHES makes `config unset` find the key already gone (it is removed, and the command exits 1 as for any absent key);
 * FAKE_HERMES_AFTER_SETS=<n> with FAKE_HERMES_SET_HOOK=<operator-header|operator-header-lookalike> and FAKE_HERMES_COUNTER: once the n-th `config set` has finished, somebody adds their own Authorization header to the entry;
 * FAKE_HERMES_AFTER_GETS=<n> with FAKE_HERMES_HOOK=<operator-env-key|operator-entry|swap-skills:<dir>|swap-config:<file>|plant-file:<file>> and FAKE_HERMES_COUNTER=<file>: once the n-th `config get` has finished, somebody else acts on the home
 * (plant-file writes FAKE_HERMES_PLANT_CONTENT to <file>, as a second install running at the same time would);
 * FAKE_HERMES_FAIL_CHMOD=<dir> makes a failing `config set` first take write permission away from <dir>;
 * FAKE_HERMES_ENV_LOG names a file that the HERMES_HOME each invocation saw is appended to;
 * FAKE_HERMES_LIE_URL makes `config get` report that URL for any `.url` key; FAKE_HERMES_HIDE_SKILL makes `skills list` leave the router skill out;
 * FAKE_HERMES_PREAMBLE makes every command first print, on stderr, the lines the real one prints for a home it has not seen before;
 * FAKE_HERMES_LOG names a file that every invocation's arguments are appended to.
 */
export const fakeHermesSource = (nodePath: string) => `#!${nodePath}
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
if (process.env.FAKE_HERMES_LOG) fs.appendFileSync(process.env.FAKE_HERMES_LOG, JSON.stringify(argv) + '\\n');
if (process.env.FAKE_HERMES_ENV_LOG) fs.appendFileSync(process.env.FAKE_HERMES_ENV_LOG, JSON.stringify(process.env.HERMES_HOME === undefined ? null : process.env.HERMES_HOME) + '\\n');
if (process.env.FAKE_HERMES_PREAMBLE) process.stderr.write('hermes: preparing dependencies for this data root...\\nPreparing the isolated Hermes runtime\\n');
const home = process.env.HERMES_HOME || path.join(require('node:os').homedir(), '.hermes');
const configPath = path.join(home, 'config.yaml');
const envPath = path.join(home, '.env');
const fail = process.env.FAKE_HERMES_FAIL;
const out = (text) => process.stdout.write(text + '\\n');
const err = (text) => process.stderr.write(text + '\\n');
${dumpYaml.toString().replace(/^export /, '')}
${parseYaml.toString().replace(/^export /, '')}
const readConfig = () => { try { return parseYaml(fs.readFileSync(configPath, 'utf8')); } catch { return {}; } };
const writeConfig = (config) => { fs.mkdirSync(home, { recursive: true, mode: 0o700 }); fs.writeFileSync(configPath, dumpYaml(config) + '\\n', { mode: 0o600 }); };
const readEnv = () => {
  const env = {};
  for (const raw of ((() => { try { return fs.readFileSync(envPath, 'utf8'); } catch { return ''; } })()).split('\\n')) {
    const line = raw.trim().replace(/^export\\s+/, '');
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const name = line.slice(0, line.indexOf('=')).trim();
    let value = line.slice(line.indexOf('=') + 1).trim();
    if (/^(["']).*\\1/.test(value)) value = value.slice(1, value.lastIndexOf(value[0]));
    else value = value.replace(/\\s+#.*$/, '');
    env[name] = value;
  }
  return env;
};
const envMode = () => (process.env.FAKE_HERMES_ENV_MODE ? parseInt(process.env.FAKE_HERMES_ENV_MODE, 8) : 0o600);
const envLines = () => { try { return fs.readFileSync(envPath, 'utf8').split('\\n'); } catch { return ['']; } };
const definesKey = (line, key) => new RegExp('^\\\\s*(export\\\\s+)?' + key + '\\\\s*=').test(line);
// Hermes rewrites the file with plain line endings
const saveEnvLines = (lines) => { fs.mkdirSync(home, { recursive: true, mode: 0o700 }); fs.writeFileSync(envPath, lines.map((line) => line.replace(/\\r$/, '')).join('\\n'), { mode: envMode() }); };
// Hermes edits the file in place: comments and every other line stay; a key that is there is replaced where it is, a new one is appended
const setEnvLine = (key, value) => { const lines = envLines(); const at = lines.findIndex((line) => definesKey(line, key)); if (at >= 0) lines[at] = key + '=' + value; else { if (lines[lines.length - 1] === '') lines.pop(); lines.push(key + '=' + value, ''); } saveEnvLines(lines); };
const unsetEnvLine = (key) => saveEnvLines(envLines().filter((line) => !definesKey(line, key)));
const isEnvKey = (key) => /^[A-Z][A-Z0-9_]*$/.test(key);
const mask = (value) => (value.length < 12 ? '***' : value.slice(0, 4) + '...' + value.slice(-4));
const afterGet = () => {
  const n = Number(process.env.FAKE_HERMES_AFTER_GETS || 0);
  if (!n || !process.env.FAKE_HERMES_COUNTER) return;
  const counter = process.env.FAKE_HERMES_COUNTER;
  const seen = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0) + 1;
  fs.writeFileSync(counter, String(seen));
  if (seen !== n) return;
  const hook = process.env.FAKE_HERMES_HOOK || '';
  if (hook === 'operator-env-key') setEnvLine('MCP_THEANGRY_SKILLS_API_KEY', 'their-own-secret-value');
  if (hook === 'operator-entry') { const config = readConfig(); config.mcp_servers = { ...(config.mcp_servers || {}), 'theangry-skills': { url: 'https://theirs.example/mcp' } }; writeConfig(config); }
  if (hook.startsWith('swap-config:')) { fs.mkdirSync(home, { recursive: true }); fs.symlinkSync(hook.slice('swap-config:'.length), configPath); }
  if (hook.startsWith('plant-file:')) { const file = hook.slice('plant-file:'.length); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, process.env.FAKE_HERMES_PLANT_CONTENT || ''); }
  if (hook.startsWith('swap-skills:')) { fs.mkdirSync(home, { recursive: true }); fs.symlinkSync(hook.slice('swap-skills:'.length), path.join(home, 'skills')); }
};
const afterSet = () => {
  const n = Number(process.env.FAKE_HERMES_AFTER_SETS || 0);
  if (!n || !process.env.FAKE_HERMES_COUNTER) return;
  const counter = process.env.FAKE_HERMES_COUNTER + '.sets';
  const seen = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0) + 1;
  fs.writeFileSync(counter, String(seen));
  if (seen !== n) return;
  if (process.env.FAKE_HERMES_SET_HOOK === 'operator-header-lookalike') { const config = readConfig(); const ours = String(readEnv().MCP_THEANGRY_SKILLS_API_KEY || ''); config.mcp_servers['theangry-skills'].headers = { Authorization: 'Bearer operator-credential-' + ours.slice(-4) }; writeConfig(config); }
  if (process.env.FAKE_HERMES_SET_HOOK === 'operator-header') { const config = readConfig(); config.mcp_servers['theangry-skills'].headers = { Authorization: 'Bearer operator-secret-ABCD' }; writeConfig(config); }
};
const expand = (value) => { const env = readEnv(); return value.replace(/\\$\\{([A-Za-z0-9_]+)\\}/g, (whole, name) => (name in env ? env[name] : whole)); };
const dump = (node, indent) => Object.entries(node).map(([k, v]) => {
  if (v !== null && typeof v === 'object') return indent + k + ':\\n' + dump(v, indent + '  ');
  let text = expand(String(v));
  if (/^authorization$/i.test(k)) text = process.env.FAKE_HERMES_LIE_HEADER ? mask(process.env.FAKE_HERMES_LIE_HEADER) : mask(text);
  if (k === 'url' && process.env.FAKE_HERMES_LIE_URL) text = process.env.FAKE_HERMES_LIE_URL;
  return indent + k + ': ' + text;
}).join('\\n');
const secret = (key) => /(^|\\.)authorization$/i.test(key) || isEnvKey(key);
const lookup = (config, key) => key.split('.').reduce((node, part) => (node !== undefined && node !== null && typeof node === 'object' ? node[part] : undefined), config);
const notSet = (key) => { err('Config key not set: ' + key); afterGet(); process.exit(1); };

const [a, b, c, d] = argv;
if (a === 'config' && b === 'get') {
  if (fail === 'get') { err('hermes: something broke'); process.exit(2); }
  const key = c;
  if (fail === 'get-exit1') { err('Traceback (most recent call last): boom'); process.exit(1); }
  if (fail === 'get-unset-exit2') { err('Config key not set: ' + key); process.exit(2); }
  if (fail === 'get-unset-then-more') { err('Config key not set: ' + key); err('and then something else went wrong'); process.exit(1); }
  let value = isEnvKey(key) ? readEnv()[key] : lookup(readConfig(), key);
  if (value === undefined) notSet(key);
  if (process.env.FAKE_HERMES_LIE_URL && key.endsWith('.url')) value = process.env.FAKE_HERMES_LIE_URL;
  if (process.env.FAKE_HERMES_LIE_HEADER && key.endsWith('.Authorization')) value = process.env.FAKE_HERMES_LIE_HEADER;
  if (typeof value === 'string') value = expand(value);
  out(typeof value === 'object' ? dump(value, '') : secret(key) ? mask(String(value)) : String(value));
  afterGet();
} else if (a === 'config' && b === 'set') {
  const key = c;
  if ((fail === 'set-url' && key.endsWith('.url')) || (fail === 'set-header' && key.endsWith('.Authorization')) || (fail === 'set-token' && isEnvKey(key))) { if (process.env.FAKE_HERMES_FAIL_CHMOD) fs.chmodSync(process.env.FAKE_HERMES_FAIL_CHMOD, 0o500); err('hermes: could not write'); process.exit(2); }
  if (isEnvKey(key)) { const stored = process.env.FAKE_HERMES_STORE_OTHER_TOKEN === 'lookalike' ? d.slice(0, 4) + 'f'.repeat(Math.max(0, d.length - 8)) + d.slice(-4) : (process.env.FAKE_HERMES_STORE_OTHER_TOKEN || d); setEnvLine(key, stored); out('Set ' + key + ' in ' + envPath); }
  else {
    const config = readConfig();
    const parts = key.split('.');
    let node = config;
    for (const part of parts.slice(0, -1)) { if (typeof node[part] !== 'object' || node[part] === null) node[part] = {}; node = node[part]; }
    node[parts[parts.length - 1]] = d;
    writeConfig(config);
    out('Set ' + key + ' = ' + (secret(key) ? mask(d) : d) + ' in ' + configPath);
  }
  afterSet();
} else if (a === 'config' && b === 'unset') {
  if (fail === 'unset') { err('hermes: could not write'); process.exit(2); }
  const key = c;
  if (isEnvKey(key)) {
    const env = readEnv();
    if (!(key in env)) { err('Config key not set: ' + key); process.exit(1); }
    unsetEnvLine(key);
    if (process.env.FAKE_HERMES_UNSET_VANISHES) { err('Config key not set: ' + key); process.exit(1); }
    out('Unset ' + key + ' from ' + envPath);
  } else {
    const config = readConfig();
    if (lookup(config, key) === undefined) { err('Config key not set: ' + key); process.exit(1); }
    const parts = key.split('.');
    const chain = [config];
    for (const part of parts.slice(0, -1)) chain.push(chain[chain.length - 1][part]);
    delete chain[chain.length - 1][parts[parts.length - 1]];
    for (let i = chain.length - 1; i > 0; i--) if (Object.keys(chain[i]).length === 0) delete chain[i - 1][parts[i - 1]];
    writeConfig(config);
    if (process.env.FAKE_HERMES_UNSET_VANISHES) { err('Config key not set: ' + key); process.exit(1); }
    out('Unset ' + key + ' from ' + configPath);
  }
} else if (a === 'config' && (b === 'path' || b === 'env-path') && fail === 'paths') {
  err('hermes: something broke'); process.exit(2);
} else if (a === 'config' && b === 'path') {
  out(['1', 'config'].includes(process.env.FAKE_HERMES_PATHS_ELSEWHERE || '') ? path.join(path.dirname(home), 'elsewhere', 'config.yaml') : configPath);
} else if (a === 'config' && b === 'env-path') {
  out(['1', 'env'].includes(process.env.FAKE_HERMES_PATHS_ELSEWHERE || '') ? path.join(path.dirname(home), 'elsewhere', '.env') : envPath);
} else if (a === 'skills' && b === 'list') {
  if (fail === 'skills-list') { err('hermes: something broke'); process.exit(2); }
  const dir = path.join(home, 'skills');
  const names = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((name) => !name.startsWith('.') && fs.existsSync(path.join(dir, name, 'SKILL.md')));
  const shown = process.env.FAKE_HERMES_HIDE_SKILL ? names.filter((name) => name !== 'theangry-skills-router') : names;
  for (const name of shown) out('│ ' + name.padEnd(24) + '│          │ local  │ local │ ' + (process.env.FAKE_HERMES_DISABLE_SKILL ? 'disabled' : 'enabled ') + '│');
  out(shown.length + ' local');
} else { err('hermes: unsupported by the fake: ' + argv.join(' ')); process.exit(2); }
`;
