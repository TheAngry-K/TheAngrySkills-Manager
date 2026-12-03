import { isRecord } from './is-record.js';

export async function fakeClaudeMain(): Promise<void> {
  const fs = process.getBuiltinModule('node:fs');
  const path = process.getBuiltinModule('node:path');
  const os = process.getBuiltinModule('node:os');
  const argv = process.argv.slice(2);
  if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(argv) + '\n');
  const out = (text: string) => process.stdout.write(text);
  const err = (text: string) => process.stderr.write(text + '\n');
  const fail = (text: string): never => { err(text); return process.exit(1); };

  const configDir = process.env.CLAUDE_CONFIG_DIR || null;
  const configFile = path.join(configDir ?? os.homedir(), '.claude.json');
  const skillsDir = path.join(configDir ?? path.join(os.homedir(), '.claude'), 'skills');
  type Server = { type: 'http'; url: string; headers?: Record<string, string> };
  type Config = { mcpServers?: Record<string, Server>; [key: string]: unknown };
  const isServer = (value: unknown): value is Server => isRecord(value) && value.type === 'http' && typeof value.url === 'string'
    && (value.headers === undefined || (isRecord(value.headers) && Object.values(value.headers).every((header) => typeof header === 'string')));
  const isConfig = (value: unknown): value is Config => isRecord(value)
    && (value.mcpServers === undefined || (isRecord(value.mcpServers) && Object.values(value.mcpServers).every(isServer)));
  const read = (): Config => {
    let parsed: unknown;
    try { parsed = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; }
    if (!isConfig(parsed)) throw new Error(`fake claude: ${configFile} is not a Claude config`);
    return parsed;
  };
  const write = (config: Config) => { fs.mkdirSync(path.dirname(configFile), { recursive: true }); fs.writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 }); };

  const http = process.getBuiltinModule('node:http');
  const probe = (server: Server) => new Promise<{ ok: boolean; issue: string }>((resolve) => {
    const request = http.request(new URL(server.url), {
      method: 'POST', timeout: 10_000,
      headers: { ...server.headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    }, (reply) => {
      reply.resume();
      resolve(reply.statusCode !== undefined && reply.statusCode >= 200 && reply.statusCode < 300 ? { ok: true, issue: '' } : { ok: false, issue: `HTTP ${reply.statusCode}` });
    });
    request.on('timeout', () => request.destroy(new Error('timed out')));
    request.on('error', (error: NodeJS.ErrnoException) => resolve({ ok: false, issue: error.code === 'ECONNREFUSED' ? 'ECONNREFUSED: Unable to connect. Is the computer able to access the url?' : String(error.code ?? error.message) }));
    request.end(JSON.stringify({ method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.334' } }, jsonrpc: '2.0', id: 0 }));
  });
  const status = (health: { ok: boolean }) => health.ok ? '✔ Connected' : '✘ Failed to connect';
  const secret = (name: string) => /auth|token|key|secret|cookie/i.test(name);

  const [group, verb, ...rest] = argv;
  if (argv.length === 1 && group === '--version') { out('2.1.334 (Claude Code)\n'); return; }

  if (group === 'mcp' && verb === 'add') {
    const flags: Record<string, string[]> = { '--scope': [], '--transport': [], '--header': [] };
    const alias: Record<string, string> = { '-s': '--scope', '-t': '--transport', '-H': '--header' };
    const positional: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const flag = alias[rest[i]!] ?? rest[i]!;
      if (flag in flags) flags[flag]!.push(rest[++i] ?? ''); else positional.push(rest[i]!);
    }
    const [name, url] = positional;
    if (!name || !url || positional.length !== 2 || flags['--scope']!.some((scope) => scope !== 'user') || flags['--transport']!.some((transport) => transport !== 'http')) {
      err('fake claude: not part of what the installers call: ' + argv.join(' '));
      process.exit(2);
    }
    const config = read();
    if (config.mcpServers?.[name!]) fail(`MCP server ${name} already exists in user config`);
    const headers: Record<string, string> = {};
    for (const line of flags['--header']!) {
      const colon = line.indexOf(':');
      headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
    const server: Server = { type: 'http', url: url! };
    if (Object.keys(headers).length > 0) server.headers = headers;
    write({ ...config, mcpServers: { ...config.mcpServers, [name!]: server } });
    const shown = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, secret(key) ? '[REDACTED]' : value]));
    out(`Added HTTP MCP server ${name} with URL: ${url} to user config\n${Object.keys(headers).length > 0 ? `Headers: ${JSON.stringify(shown, null, 2)}\n` : ''}File modified: ${configFile}\n`);
    return;
  }

  if (group === 'mcp' && verb === 'get' && rest.length === 1) {
    const name = rest[0]!;
    const server = read().mcpServers?.[name];
    if (!server) fail(`No MCP server named "${name}". Run \`claude mcp add\` to add one.`);
    const health = await probe(server!);
    const headers = Object.entries(server!.headers ?? {});
    out([
      `${name}:`, '  Scope: User config (available in all your projects)', `  Status: ${status(health)}`,
      ...(health.ok ? [] : [`  Issue: ${health.issue}`]), `  Type: ${server!.type}`, `  URL: ${server!.url}`,
      ...(headers.length > 0 ? ['  Headers:', ...headers.map(([key, value]) => `    ${key}: ${value}`)] : []),
      '', `To remove this server, run: claude mcp remove ${name} -s user`, '',
    ].join('\n'));
    return;
  }

  if (group === 'mcp' && verb === 'list' && rest.length === 0) {
    const servers = Object.entries(read().mcpServers ?? {});
    if (servers.length === 0) { out('No MCP servers configured. Use `claude mcp add` to add a server.\n'); return; }
    const lines: string[] = [];
    for (const [name, server] of servers) {
      const health = await probe(server);
      lines.push(`${name}: ${server.url} (HTTP) - ${status(health)}${health.ok ? '' : ` — ${health.issue}`}`);
    }
    out(`Checking MCP server health…\n\n${lines.join('\n')}\n`);
    return;
  }

  if (group === 'mcp' && verb === 'remove') {
    const [name, ...flags] = rest;
    if (!name || flags.join(' ') !== '--scope user') { err('fake claude: not part of what the installers call: ' + argv.join(' ')); process.exit(2); }
    const config = read();
    if (!config.mcpServers?.[name!]) fail(`No MCP server named "${name}" in user scope`);
    const { [name!]: _gone, ...kept } = config.mcpServers!;
    write({ ...config, mcpServers: kept });
    out(`Removed MCP server ${name} from user config\nFile modified: ${configFile}\n`);
    return;
  }

  const plugins = () => {
    const found: Array<{ dir: string; manifest: { name: string; version: string; description: string }; hooks: Record<string, Array<{ hooks: unknown[] }>> }> = [];
    for (const entry of fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir) : []) {
      const dir = path.join(skillsDir, entry);
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'));
        const hooks = fs.existsSync(path.join(dir, 'hooks', 'hooks.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'hooks', 'hooks.json'), 'utf8')).hooks ?? {} : {};
        found.push({ dir, manifest, hooks });
      } catch {}
    }
    return found;
  };

  if (group === 'plugin' && verb === 'list' && rest.length === 0) {
    const lines = plugins().flatMap(({ dir, manifest }) => [`  ❯ ${manifest.name}@skills-dir`, `    Version: ${manifest.version}`, '    Scope: user', `    Path: ${dir}`, '    Status: ✔ loaded', '']);
    out(`Skills-directory plugins (.claude/skills/*):\n\n${lines.join('\n')}\n`);
    return;
  }

  if (group === 'plugin' && verb === 'details' && rest.length === 1) {
    const plugin = plugins().find(({ manifest }) => `${manifest.name}@skills-dir` === rest[0]);
    if (!plugin) fail(`Plugin "${rest[0]}" not found`);
    const events = Object.keys(plugin!.hooks);
    const count = Object.values(plugin!.hooks).reduce((sum, groups) => sum + groups.reduce((inner, one) => inner + one.hooks.length, 0), 0);
    out([
      `${plugin!.manifest.name} ${plugin!.manifest.version}`, `  Description: ${plugin!.manifest.description}`, `  Source: ${plugin!.manifest.name}@skills-dir`, '',
      'Component inventory', '  Skills (0)', '  Agents (0)', `  Hooks (${count})${count > 0 ? `  ${events.join(', ')}  (harness-only — no model context cost)` : ''}`, '  MCP servers (0)', '  LSP servers (0)', '',
      'Projected token cost', '  Always-on:   ~0 tok   added to every session', '',
    ].join('\n'));
    return;
  }

  err('fake claude: not part of what the installers call: ' + argv.join(' '));
  process.exit(2);
}

export const fakeClaudeSource = (nodePath: string) =>
  `#!${nodePath}\nimport(${JSON.stringify(import.meta.url)}).then((stand) => stand.fakeClaudeMain());\n`;
