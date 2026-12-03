import { isRecord } from './is-record.js';
import { parseToml } from './mini-toml.js';

export function fakeCodexMain(parse: (text: string) => Record<string, unknown>): void {
  const fs = process.getBuiltinModule('node:fs');
  const path = process.getBuiltinModule('node:path');
  const os = process.getBuiltinModule('node:os');
  const argv = process.argv.slice(2);
  if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(argv) + '\n');
  const err = (text: string) => process.stderr.write(text + '\n');
  const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
  const unloadable = (cause: string): never => {
    err('Error: failed to load bootstrap configuration\n\nCaused by:\n' + cause);
    return process.exit(1);
  };

  if (argv.length === 1 && argv[0] === '--version') { process.stdout.write('codex-cli 0.173.0\n'); return; }
  if (!(argv[0] === 'mcp' && argv[1] === 'list' && argv[2] === '--json' && argv.length === 3)) {
    err('fake codex: not part of what the installers call: ' + argv.join(' '));
    process.exit(2);
  }

  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  if (!fs.existsSync(home) || !fs.statSync(home).isDirectory()) {
    const where = `CODEX_HOME points to "${home}", but that path does not exist`;
    err(`WARNING: proceeding, even though we could not create PATH aliases: ${where}\nError: failed to resolve CODEX_HOME\n\nCaused by:\n    ${where}`);
    process.exit(1);
  }
  const file = path.join(home, 'config.toml');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    const absent = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    if (!absent) unloadable(`    failed to read ${file}: ${messageOf(error)}`);
  }
  let root: Record<string, unknown> = {};
  try { root = parse(text); } catch (error) {
    if (!(error instanceof Error) || !('line' in error) || !('column' in error)) throw error;
    const { line, column } = error;
    unloadable(`    0: ${file}:${line}:${column}: ${error.message}\n    1: TOML parse error at line ${line}, column ${column}\n       ${error.message}`);
  }

  class Invalid extends Error { constructor(message: string, readonly where: string) { super(message); } }
  const kindOf = (value: unknown) => typeof value === 'bigint' ? 'integer' : typeof value === 'number' ? 'floating point' : typeof value === 'boolean' ? 'boolean' : typeof value === 'string' ? 'string' : Array.isArray(value) ? 'sequence' : 'map';
  const wrong = (value: unknown, expected: string, where: string): never => {
    throw new Invalid(`invalid type: ${kindOf(value)} \`${typeof value === 'object' ? '...' : String(value)}\`, expected ${expected}`, where);
  };
  const text1 = (value: unknown, where: string) => typeof value === 'string' ? value : wrong(value, 'a string', where);
  const table = (value: unknown, where: string) => isRecord(value) ? value : wrong(value, 'a map', where);
  const strings = (value: unknown, where: string) => {
    const map = table(value, where);
    for (const [key, entry] of Object.entries(map)) text1(entry, `${where}.${key}`);
    return map;
  };
  const list = (value: unknown, where: string) => {
    if (!Array.isArray(value)) return wrong(value, 'a sequence', where);
    return value.map((entry, index) => text1(entry, `${where}[${index}]`));
  };
  const seconds = (value: unknown, where: string) => {
    if (value === undefined) return null;
    if (typeof value !== 'bigint' && typeof value !== 'number') wrong(value, 'f64', where);
    const number = Number(value);
    return `@@${Number.isInteger(number) ? number.toFixed(1) : number}@@`;
  };

  const rows: Array<Record<string, unknown>> = [];
  try {
    if (root.model !== undefined) text1(root.model, 'model');
    const servers = root.mcp_servers === undefined ? {} : table(root.mcp_servers, 'mcp_servers');
    for (const name of Object.keys(servers).sort()) {
      const where = `mcp_servers.${name}`;
      const server = table(servers[name], where);
      const url = server.url === undefined ? undefined : text1(server.url, `${where}.url`);
      const command = server.command === undefined ? undefined : text1(server.command, `${where}.command`);
      const enabled = server.enabled === undefined ? true : typeof server.enabled === 'boolean' ? server.enabled : wrong(server.enabled, 'a boolean', `${where}.enabled`);
      const args = server.args === undefined ? [] : list(server.args, `${where}.args`);
      const envVars = server.env_vars === undefined ? [] : list(server.env_vars, `${where}.env_vars`);
      const env = server.env === undefined ? null : strings(server.env, `${where}.env`);
      const cwd = server.cwd === undefined ? null : text1(server.cwd, `${where}.cwd`);
      const bearer = server.bearer_token_env_var === undefined ? null : text1(server.bearer_token_env_var, `${where}.bearer_token_env_var`);
      const headers = server.http_headers === undefined ? null : strings(server.http_headers, `${where}.http_headers`);
      const envHeaders = server.env_http_headers === undefined ? null : strings(server.env_http_headers, `${where}.env_http_headers`);
      const startup = seconds(server.startup_timeout_sec, `${where}.startup_timeout_sec`);
      const tool = seconds(server.tool_timeout_sec, `${where}.tool_timeout_sec`);
      if (url !== undefined && command !== undefined) throw new Invalid('url is not supported for stdio', where);
      if (url === undefined && command === undefined) throw new Invalid('invalid transport', where);
      const unsupported = (transport: string, keys: string[]) => {
        const found = keys.find((key) => server[key] !== undefined);
        if (found) throw new Invalid(`${found} is not supported for ${transport}`, where);
      };
      let transport: Record<string, unknown>;
      if (command !== undefined) {
        unsupported('stdio', ['bearer_token_env_var', 'http_headers', 'env_http_headers']);
        transport = { type: 'stdio', command, args, env, env_vars: envVars, cwd };
      } else {
        unsupported('streamable_http', ['env', 'args', 'cwd', 'env_vars']);
        transport = { type: 'streamable_http', url, bearer_token_env_var: bearer, http_headers: headers, env_http_headers: envHeaders, http_headers_helper: null };
      }
      const authenticated = bearer !== null || (headers !== null && Object.keys(headers).some((key) => key.toLowerCase() === 'authorization'));
      rows.push({
        name, enabled, disabled_reason: null, transport, startup_timeout_sec: startup, tool_timeout_sec: tool,
        auth_status: !enabled || command !== undefined ? 'unsupported' : authenticated ? 'bearer_token' : 'unknown',
      });
    }
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    unloadable(`    ${error.message}\n    in \`${error.where}\`\n    `);
  }
  process.stdout.write(JSON.stringify(rows, null, 2).replace(/"@@(.+?)@@"/g, '$1') + '\n');
}

export function runFakeCodex(): void {
  fakeCodexMain(parseToml);
}

export const fakeCodexSource = (nodePath: string) =>
  `#!${nodePath}\nimport(${JSON.stringify(import.meta.url)}).then((stand) => stand.runFakeCodex());\n`;
