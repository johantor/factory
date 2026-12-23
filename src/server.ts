import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { accessCookie, hasAccess, isKey, isSameOrigin } from './access.ts';
import type { Feed } from './feed.ts';
import { proofType } from './proof.ts';
import { parseSteps, readProgress } from './progress.ts';
import { MAX_PARALLEL, QueueError, type Queue } from './queue.ts';
import type { Worker } from './worker.ts';

export interface SiteOptions {
  /** Whoever has it can start work on this computer. */
  key: string;
  queue: Queue;
  worker: Worker;
  feed: Feed;
  repos: () => string[];
  /** The text crew gets for a work item. */
  readBrief: (repo: string, workItem: string) => Promise<string>;
  runDir: (runId: string) => string;
}

type Body = Record<string, unknown>;

/** A request the user can correct. */
class BadRequest extends Error {}

const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/patch.js': ['patch.js', 'text/javascript; charset=utf-8'],
  '/status.js': ['status.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
/** What the login page needs. */
const PUBLIC = ['/style.css', '/theme.js', '/icon.svg'];
const MAX_BODY = 256 * 1024;

export function createSite(options: SiteOptions): Server {
  return createServer((request, response) => {
    handle(options, request, response).catch((error: unknown) => {
      const expected = error instanceof BadRequest || error instanceof QueueError;
      send(response, expected ? 400 : 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
}

async function handle(options: SiteOptions, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
  const given = searchParams.get('key');
  if (given && isKey(given, options.key)) {
    // The redirect takes the key out of the address bar and the history.
    response.writeHead(303, { location: '/', 'set-cookie': accessCookie(options.key), 'cache-control': 'no-store' }).end();
    return;
  }
  if (PUBLIC.includes(pathname)) return sendFile(response, 200, ...FILES[pathname]!);
  if (!hasAccess(request, options.key)) {
    if (pathname === '/') return sendFile(response, 401, 'login.html', 'text/html; charset=utf-8');
    return send(response, 401, { error: 'Log in again with the link that `factory start` prints' });
  }

  if (request.method === 'GET') {
    const file = FILES[pathname];
    if (file) return sendFile(response, 200, ...file);
    if (pathname === '/api/state') return send(response, 200, state(options));
    const [, id, name] = /^\/api\/items\/(\w+)\/proof\/([\w.-]+)$/.exec(pathname) ?? [];
    if (id && name) return sendProof(options, response, id, name);
  } else {
    if (!isSameOrigin(request)) return send(response, 403, { error: 'This request came from another site' });
    const result = await change(options, `${request.method} ${pathname}`, await readBody(request));
    if (result) {
      options.worker.wake();
      return send(response, 200, result);
    }
  }
  send(response, 404, { error: 'Not found' });
}

function state({ queue, feed, repos, runDir }: SiteOptions) {
  return {
    paused: queue.paused,
    parallel: queue.parallel,
    maxParallel: MAX_PARALLEL,
    repos: repos(),
    feeds: feed.status,
    items: queue.items.map((item) => ({
      ...item,
      progress: item.runId && item.status !== 'queued' ? readProgress(runDir(item.runId)) : undefined,
      runDir: item.runId && item.status !== 'queued' ? runDir(item.runId) : undefined,
    })),
  };
}

async function change(options: SiteOptions, route: string, body: Body): Promise<object | undefined> {
  const { queue, worker } = options;
  if (route === 'POST /api/brief') {
    const workItem = text(body, 'workItem');
    if (!/^\d+$/.test(workItem)) throw new BadRequest('A work item ID is a number');
    return { brief: await options.readBrief(repo(options, body), workItem) };
  }
  if (route === 'POST /api/items') {
    const workItem = body.workItem ? text(body, 'workItem') : undefined;
    if (workItem && !/^\d+$/.test(workItem)) throw new BadRequest('A work item ID is a number');
    const plan = body.plan ? text(body, 'plan') : undefined;
    if (plan) checkPlan(plan);
    return queue.add({ repo: repo(options, body), workItem, brief: text(body, 'brief'), plan });
  }
  if (route === 'POST /api/feed') return await options.feed.check(), {};
  if (route === 'POST /api/parallel') return queue.setParallel(Number(body.parallel)), {};
  if (route === 'POST /api/pause') return queue.setPaused(true), {};
  if (route === 'POST /api/resume') return queue.setPaused(false), {};

  const match = /^(\w+) \/api\/items\/([0-9a-f]+)(?:\/(\w+))?$/.exec(route);
  if (!match) return undefined;
  const [, method, id = '', action = ''] = match;
  switch (`${method} ${action}`.trim()) {
    case 'PATCH': return queue.edit(id, text(body, 'brief')), {};
    case 'DELETE': return queue.remove(id), {};
    case 'POST up': return queue.move(id, -1), {};
    case 'POST down': return queue.move(id, 1), {};
    case 'POST stop': return worker.stop(id), {};
    case 'POST answer': return queue.answer(id, text(body, 'answer')), {};
    case 'POST deliver': return await worker.deliver(id), {};
    case 'POST retry': return queue.retry(id);
    default: return undefined;
  }
}

function text(body: Body, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim()) throw new BadRequest(`${key} is empty`);
  return value.trim();
}

/** The run starts from the base branch, so a step that was built somewhere else would be missing. */
function checkPlan(plan: string): void {
  const steps = parseSteps(plan);
  if (!steps.length) throw new BadRequest('This is not a plan from crew: it has no steps with an id');
  const begun = steps.find(({ status }) => status !== 'pending');
  if (begun) throw new BadRequest(`Step ${begun.id} ${begun.status ? `is ${begun.status}` : 'has no line with its status'}. Only a plan that nobody started on can be sent`);
}

function repo(options: SiteOptions, body: Body): string {
  const name = text(body, 'repo');
  if (!options.repos().includes(name)) throw new BadRequest(`There is no repository named ${name}`);
  return name;
}

async function readBody(request: IncomingMessage): Promise<Body> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BadRequest('The text is too long');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (typeof body === 'object' && body !== null) return body;
  } catch {
    // Reported below, like any other body that is not an object.
  }
  throw new BadRequest('Expected a JSON object');
}

function sendFile(response: ServerResponse, status: number, file: string, type: string): void {
  response.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-cache',
    'referrer-policy': 'same-origin',
    // Titles, briefs and crew's messages are untrusted text; no script but the site's own may run.
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  response.end(readFileSync(new URL(`./site/${file}`, import.meta.url)));
}

/** Sends a file that crew made, so the browser must not run anything in it. */
function sendProof({ queue, runDir }: SiteOptions, response: ServerResponse, id: string, name: string): void {
  const { runId, result } = queue.get(id);
  const proof = result?.proof?.find(({ file }) => file === name);
  if (!runId || !proof) throw new BadRequest('This item has no such file');
  const content = readFileSync(join(runDir(runId), 'proof', proof.file));
  response.writeHead(200, {
    'content-type': proofType(proof.file)!,
    'cache-control': 'private, max-age=3600',
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
  });
  response.end(content);
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}
