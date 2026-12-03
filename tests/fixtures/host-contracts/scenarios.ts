import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { claudePluginFiles, defaultMcpName } from '../../../src/gateway/router-skill.js';
import { isRecord } from '../is-record.js';

const run = promisify(execFile);

export const codexConfigs: Record<string, string | null> = (() => {
  const token = `Bearer ${'ab'.repeat(32)}`;
  const ours = `\n# added by TheAngrySkills: remove with \`v2 gateway uninstall --target codex\`\n[mcp_servers.theangry-skills]\nurl = "http://127.0.0.1:4791/mcp"\nhttp_headers = { Authorization = "${token}" }\n`;
  const original = '# my codex settings\nmodel = "gpt-6"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n';
  return {
    no_config_file: null,
    empty_file: '',
    original,
    original_plus_ours: original + ours,
    original_crlf_plus_ours: (original + ours).replace(/\n/g, '\r\n'),
    ours_only: ours.trimStart(),
    stdio_server: '[mcp_servers.s]\ncommand = "echo"\nargs = ["a", "b"]\nenv = { X = "1" }\n',
    disabled_http: '[mcp_servers.d]\nurl = "https://d.example/mcp"\nenabled = false\n',
    bearer_env_var: '[mcp_servers.b]\nurl = "https://b.example/mcp"\nbearer_token_env_var = "TOK"\n',
    startup_timeout: '[mcp_servers.t]\nurl = "https://t.example/mcp"\nstartup_timeout_sec = 5\n',
    no_transport: '[mcp_servers.later]\nenabled = false\n',
    both_transports: '[mcp_servers.x]\nurl = "https://x.example/mcp"\ncommand = "echo"\n',
    invalid_syntax: '[mcp_servers.x\nurl = ',
    inline_mcp_servers_empty: 'mcp_servers = {}\n',
    inline_mcp_servers_then_header: `mcp_servers = {}\n${ours}`,
    duplicate_table: `${original}\n[mcp_servers.other]\nurl = "https://example.com/other"\n`,
    duplicate_key: '[mcp_servers.other]\nurl = "https://a.example/mcp"\nurl = "https://b.example/mcp"\n',
    ours_plus_enabled_false: `${ours}enabled = false\n`,
    ours_plus_timeout_after_comment: `${ours}# note\n\nstartup_timeout_sec = 5\n`,
    ours_plus_subtable_env: `${ours}\n[mcp_servers.theangry-skills.env]\nX = "1"\n`,
    ours_plus_subtable_spaced: `${ours}[ mcp_servers . "theangry-skills" . env ]\nX = "1"\n`,
    ours_plus_escaped_subtable: `${ours}[mcp_servers."theangry\\u002dskills".metadata]\nX = "1"\n`,
    ours_plus_dotted_key: `${ours}mcp_servers.theangry-skills.startup_timeout_sec = 3\n`,
    ours_plus_quoted_subtable: `${ours}["mcp_servers"."theangry-skills".metadata]\nX = "1"\n`,
    ours_plus_literal_subtable: `${ours}['mcp_servers'.'theangry-skills'.metadata]\nX = "1"\n`,
    ours_plus_unquoted_spaced_subtable: `${ours}[ mcp_servers . theangry-skills . metadata ]\nX = "1"\n`,
    ours_plus_comment_bracket: `${ours}# [operator note]\nenabled = false\n`,
    ours_plus_hash_bracket: `${ours}#[x]\nenabled = false\n`,
    ours_plus_later_without_transport: `${ours}\n# my other server\n\n[mcp_servers.later]\nenabled = false\n`,
    ours_plus_later_valid: `${ours}\n[mcp_servers.later]\nurl = "https://later.example/mcp"\n`,
    name_taken_quoted_table: '[mcp_servers."theangry-skills"]\nurl = "https://x.example/mcp"\n',
    name_taken_dotted_key: 'mcp_servers.theangry-skills.url = "https://x.example/mcp"\n',
    ours_twice: ours + ours,
    http_headers_not_strings: '[mcp_servers.h]\nurl = "https://h.example/mcp"\nhttp_headers = { A = 1 }\n',
    http_headers_as_table: '[mcp_servers.h]\nurl = "https://h.example/mcp"\n[mcp_servers.h.http_headers]\nAuthorization = "Bearer abc"\n',
    unknown_key_in_server: '[mcp_servers.u]\nurl = "https://u.example/mcp"\nwhatever = 1\n',
    mcp_servers_not_a_table: 'mcp_servers = 3\n',
    unknown_top_level_key: 'whatever_top = 1\n',
    model_not_a_string: 'model = 3\n',
  };
})();

export type CodexRecording = Array<{ name: string; exit: number; servers: unknown[] | null; error: string | null }>;

const firstCausedByReason = (stderr: string) => {
  const lines = stderr.split('Caused by:\n')[1]?.split('\n').map((line) => line.trim()).filter(Boolean) ?? [];
  const first = lines[0] ?? '';
  return /^\d+: /.test(first) ? first.replace(/^\d+: .*?:\d+:\d+: /, '') : `${first} ${lines[1] ?? ''}`.trim();
};

const listedServers = (text: string) => {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed) || !parsed.every(isRecord)) throw new Error('codex mcp list --json did not print an array of servers');
  return parsed;
};

export async function recordCodex(bin: string): Promise<CodexRecording> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-contract-codex-')));
  try {
    const recording: CodexRecording = [];
    for (const [name, config] of Object.entries(codexConfigs)) {
      const home = path.join(base, name);
      await fs.mkdir(home, { recursive: true });
      if (config !== null) await fs.writeFile(path.join(home, 'config.toml'), config);
      const env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CODEX_HOME: home };
      const result = await run(bin, ['mcp', 'list', '--json'], { env, encoding: 'utf8' }).then((ok) => ({ exit: 0, stdout: ok.stdout, stderr: ok.stderr }), (bad: { code: number; stdout: string; stderr: string }) => ({ exit: bad.code, stdout: bad.stdout, stderr: bad.stderr }));
      const servers = result.exit === 0 ? listedServers(result.stdout).map(({ auth_status: _probed, ...rest }) => rest) : null;
      recording.push({ name, exit: result.exit, servers, error: result.exit === 0 ? null : firstCausedByReason(result.stderr) });
    }
    return recording;
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

export type ClaudeRecording = Array<{ label: string; args: string[]; exit: number; stdout: string; stderr: string; mcpServers: unknown }>;

const secret = 'cd'.repeat(32);
const get = ['mcp', 'get', defaultMcpName];
const list = ['mcp', 'list'];
const remove = ['mcp', 'remove', defaultMcpName, '--scope', 'user'];
const add = (url: string, ...headers: string[]) => ['mcp', 'add', '--scope', 'user', '--transport', 'http', defaultMcpName, url, ...headers.flatMap((header) => ['--header', header])];
const steps: Array<{ label: string; args: string[]; plugin?: true }> = [
  { label: 'version', args: ['--version'] },
  { label: 'get a server that is not there', args: get },
  { label: 'list with no servers', args: list },
  { label: 'remove a server that is not there', args: remove },
  { label: 'add a server with a bearer header', args: add('{url}', 'Authorization: Bearer {token}') },
  { label: 'get it', args: get },
  { label: 'list it', args: list },
  { label: 'add the same name again', args: add('{dead}') },
  { label: 'remove it', args: remove },
  { label: 'get it after removing it', args: get },
  { label: 'add a server with no header, at an address nobody listens on', args: add('{dead}') },
  { label: 'get it', args: get },
  { label: 'list it', args: list },
  { label: 'remove it', args: remove },
  { label: 'add a header that is not a hex token', args: add('{url}', 'Authorization: Bearer new-operator-token') },
  { label: 'get it', args: get },
  { label: 'remove it', args: remove },
  { label: 'add a Basic header', args: add('{url}', 'Authorization: Basic {token}') },
  { label: 'get it', args: get },
  { label: 'remove it', args: remove },
  { label: 'add two headers', args: add('{url}', 'Authorization: Bearer {token}', 'X-Other: 1') },
  { label: 'get it', args: get },
  { label: 'remove it', args: remove },
  { label: 'add a server of another name first', args: ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'other', '{dead}'] },
  { label: 'add ours beside it', args: add('{url}', 'Authorization: Bearer {token}') },
  { label: 'remove ours, the other stays', args: remove },
  { label: 'remove the other', args: ['mcp', 'remove', 'other', '--scope', 'user'] },
  { label: 'plugin list, with a plugin folder in the skills folder', args: ['plugin', 'list'], plugin: true },
  { label: 'plugin details', args: ['plugin', 'details', `${defaultMcpName}@skills-dir`], plugin: true },
];

const rpcMessage = (body: string) => {
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? { id: parsed.id, method: typeof parsed.method === 'string' ? parsed.method : undefined } : null;
  } catch { return null; }
};

async function mcpServer() {
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const message = rpcMessage(body);
      if (request.method === 'POST' && message?.method === 'initialize') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'contract', version: '1' } } }));
      } else if (request.method === 'POST' && message?.method?.startsWith('notifications/')) response.writeHead(202).end();
      else if (request.method === 'POST' && message?.method === 'tools/list') { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } })); }
      else response.writeHead(405).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the contract server is not listening on a port');
  return { port: address.port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

export async function recordClaude(bin: string): Promise<ClaudeRecording> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-contract-claude-')));
  const config = path.join(base, 'config dir');
  await fs.mkdir(config);
  await fs.mkdir(path.join(base, 'home'));
  const live = await mcpServer();
  try {
    const url = `http://127.0.0.1:${live.port}/mcp`;
    const dead = 'http://127.0.0.1:1/mcp';
    const fill = (text: string) => text.replaceAll('{url}', url).replaceAll('{dead}', dead).replaceAll('{token}', secret);
    const normalize = (text: string) => text.split('Built-in plugins:')[0]!.replaceAll(url, '{url}').replaceAll(secret, '{token}').replaceAll(config, '{config}');
    const env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_CONFIG_DIR: config, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    const recording: ClaudeRecording = [];
    for (const step of steps) {
      if (step.plugin) {
        const folder = path.join(config, 'skills', defaultMcpName);
        for (const file of claudePluginFiles({ mcpName: defaultMcpName, serveCommand: 'serve' }, { url, tokenFile: path.join(base, 'claude.token'), nodePath: process.execPath })) {
          await fs.mkdir(path.dirname(path.join(folder, file.path)), { recursive: true });
          await fs.writeFile(path.join(folder, file.path), file.content, { mode: file.mode });
        }
      }
      const args = step.args.map(fill);
      const result = await run(bin, args, { env, encoding: 'utf8', timeout: 90_000 }).then((ok) => ({ exit: 0, stdout: ok.stdout, stderr: ok.stderr }), (bad: { code: number; stdout: string; stderr: string }) => ({ exit: bad.code, stdout: bad.stdout, stderr: bad.stderr }));
      const servers = await fs.readFile(path.join(config, '.claude.json'), 'utf8').then((text) => { const parsed: unknown = JSON.parse(text); return isRecord(parsed) ? parsed.mcpServers ?? null : null; }, () => null);
      recording.push({ label: step.label, args: step.args, exit: result.exit, stdout: normalize(result.stdout), stderr: normalize(result.stderr), mcpServers: JSON.parse(normalize(JSON.stringify(servers))) });
    }
    return recording;
  } finally {
    await live.close();
    await fs.rm(base, { recursive: true, force: true });
  }
}
