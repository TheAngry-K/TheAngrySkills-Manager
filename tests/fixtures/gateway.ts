import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import http from 'node:http';

export type Reply = { status: number; headers: http.IncomingHttpHeaders; json: any };

export function cli(args: string[]) {
  const child = spawnSync(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', ...args, '--json'], { encoding: 'utf8' });
  return { exit: child.status, body: JSON.parse(child.stdout) };
}

export async function startDaemon(gatewayDir: string): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ['dist/src/cli.js', 'v2', 'gateway', 'serve', '--gateway-dir', gatewayDir, '--port', '0', '--json'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const line = await new Promise<string>((resolve, reject) => {
    let buffered = '';
    child.stdout!.on('data', (chunk) => { buffered += chunk; if (buffered.includes('\n')) resolve(buffered.split('\n')[0]!); });
    child.once('exit', () => reject(new Error(`gateway exited early: ${buffered}`)));
  });
  return { child, port: JSON.parse(line).port };
}

export function post(port: number, body: unknown, opts: { token?: string; headers?: Record<string, string>; method?: string; raw?: string; chunks?: string[] } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = opts.raw ?? JSON.stringify(body);
    let answered = false;
    const request = http.request({
      host: '127.0.0.1', port, path: '/mcp', method: opts.method ?? 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...opts.headers,
      },
    }, (response) => {
      answered = true;
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, json: text ? JSON.parse(text) : null }));
    });
    // A server that answers 413 and closes may reset the upload afterwards; only a reset with no answer is a failure.
    request.on('error', (error) => { if (!answered) reject(error); });
    if (opts.chunks) { for (const piece of opts.chunks) request.write(piece); request.end(); }
    else request.end(opts.method === 'GET' ? undefined : payload);
  });
}

let id = 0;
export const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id: ++id, method, params });
export const callTool = (port: number, token: string, name: string, args: Record<string, unknown>) =>
  post(port, rpc('tools/call', { name, arguments: args }), { token });

