import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export type Answering = { isTask?: number; fits?: number; pick?: string; pickR?: string; p?: number; rerankP?: number; missing?: number; action?: number; named?: number };

export function answerAll(questions: Record<string, any>, a: Answering, boolean: (p: number) => unknown) {
  const answers: Record<string, unknown> = {};
  const rerank = Object.keys(questions).some((qid) => qid.startsWith('fits_'));
  for (const [qid, q] of Object.entries<any>(questions)) {
    if (q.type === 'boolean' || q.type === 'noul') {
      const value = qid === 'is_task' ? a.isTask ?? 0.95 : qid === 'missing_context' ? a.missing ?? 0.05 : qid === 'prose' ? 1 - (a.action ?? 0.9)
        : qid === 'named' ? a.named ?? 0.9 : a.fits ?? 0.95;
      answers[qid] = boolean(value);
    } else {
      const choice = qid === 'skill_r' ? a.pickR ?? a.pick ?? Object.keys(q.criteria)[0] : a.pick && a.pick in q.criteria ? a.pick : Object.keys(q.criteria)[0];
      const top = rerank ? a.rerankP ?? 0.95 : a.p ?? 0.95;
      answers[qid] = { type: 'choice', choice, confidence: 0.9, probabilities: Object.fromEntries(Object.keys(q.criteria).map((k) => [k, k === choice ? top : (1 - top) / Math.max(1, Object.keys(q.criteria).length - 1)])) };
    }
  }
  return answers;
}

export async function fakeSystemOne(initial: Answering & { status?: number; hold?: Promise<void> }) {
  let answer = { ...initial };
  const seen: Array<{ auth: string | undefined; body: any }> = [];
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => { text += chunk; });
    request.on('end', async () => {
      const body = JSON.parse(text);
      seen.push({ auth: request.headers.authorization, body });
      await answer.hold;
      if (answer.status) { response.writeHead(answer.status); response.end(); return; }
      const answers = answerAll(body.questions, answer, (p) => ({ type: 'noul', noul: p }));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ answers, usage: { input_tokens: 10, output_tokens: 1 }, model: body.model }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, seen, setAnswer: (change: Answering) => { answer = { ...answer, ...change }; }, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

export async function privateKey(content = 'ts-test-key') {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'hint-key-')), 'typesafe.key');
  await fs.writeFile(file, `${content}\n`, { mode: 0o600 });
  return file;
}
