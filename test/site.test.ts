import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Feed } from '../src/feed.ts';
import { parseActivity, parseSteps } from '../src/progress.ts';
import { Queue } from '../src/queue.ts';
import { createSite } from '../src/server.ts';
import { Worker } from '../src/worker.ts';

const key = 'k'.repeat(24);
const dir = mkdtempSync(join(tmpdir(), 'factory-'));
const queue = new Queue(join(dir, 'queue.json'));
const worker = new Worker(queue, () => new Promise(() => {}));
const feed = new Feed({ queue, repos: () => ['site'], load: () => { throw new Error('No factory.yml'); }, added: () => {}, stop: new AbortController().signal });
const site = createSite({
  key, queue, worker, feed,
  repos: () => ['site'],
  readBrief: async (repo, workItem) => `# Bug ${workItem} in ${repo}`,
  runDir: () => dir,
});
let origin = '';

before(async () => {
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  queue.setPaused(true);
});
after(() => site.close());

function send(method: string, path: string, body?: object, headers: Record<string, string> = {}) {
  return fetch(origin + path, {
    method,
    redirect: 'manual',
    headers: { cookie: `factory-key=${key}`, origin, ...headers },
    body: body && JSON.stringify(body),
  });
}

test('without the key there is only the login page', async () => {
  for (const cookie of ['', 'factory-key=wrong', `factory-key=${'x'.repeat(24)}`]) {
    assert.equal((await send('GET', '/api/state', undefined, { cookie })).status, 401);
    assert.equal((await send('POST', '/api/items', { repo: 'site', brief: 'x' }, { cookie })).status, 401);
  }
  const page = await send('GET', '/', undefined, { cookie: '' });
  assert.equal(page.status, 401);
  assert.match(await page.text(), /Access key/);
  assert.equal((await send('GET', '/?key=wrong', undefined, { cookie: '' })).status, 401);
});

test('serves every file that a page names, and those of the login page without the key', async () => {
  const names = (page: string) => [...page.matchAll(/(?:src|href)="(\/[\w.-]+)"/g)].map(([, path]) => path!);
  const login = names(await (await send('GET', '/', undefined, { cookie: '' })).text());
  assert.ok(login.length);
  for (const path of login) assert.equal((await send('GET', path, undefined, { cookie: '' })).status, 200, path);
  const app = await (await send('GET', '/app.js')).text();
  const imports = [...app.matchAll(/from '\.(\/[\w.-]+)'/g)].map(([, path]) => path!);
  for (const path of [...names(await (await send('GET', '/')).text()), ...imports]) {
    assert.equal((await send('GET', path)).status, 200, path);
  }
  assert.equal((await send('GET', '/app.js', undefined, { cookie: '' })).status, 401);
});

test('the link logs in and drops the key from the address', async () => {
  const response = await send('GET', `/?key=${key}`, undefined, { cookie: '' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/');
  assert.match(response.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
});

test('another site cannot change anything, even with the cookie', async () => {
  const response = await send('POST', '/api/items', { repo: 'site', brief: 'x' }, { origin: 'http://evil.example' });
  assert.equal(response.status, 403);
  assert.equal(queue.items.length, 0);
});

test('takes a plan with an item', async () => {
  const plan = 'feature: date\n\n- id: a\n  status: pending\n  acceptance:\n  - status: 404 for an unknown id';
  const { id } = await (await send('POST', '/api/items', { repo: 'site', brief: 'A', plan })).json();
  assert.equal(queue.get(id).plan, plan);
  queue.remove(id);
});

test('adds, edits, orders and removes items', async () => {
  const add = async (brief: string) => (await (await send('POST', '/api/items', { repo: 'site', brief })).json()).id;
  const [a, b] = [await add('A'), await add('B')];
  await send('POST', `/api/items/${b}/up`);
  await send('PATCH', `/api/items/${a}`, { brief: 'A2' });
  const { items } = await (await send('GET', '/api/state')).json();
  assert.deepEqual(items.map((item: { title: string }) => item.title), ['B', 'A2']);
  await send('DELETE', `/api/items/${a}`);
  await send('DELETE', `/api/items/${b}`);
  assert.equal(queue.items.length, 0);
});

test('reads the text of a work item', async () => {
  const response = await send('POST', '/api/brief', { repo: 'site', workItem: '7' });
  assert.deepEqual(await response.json(), { brief: '# Bug 7 in site' });
});

test('shows the proof that a run listed, and nothing else in its folder', async () => {
  mkdirSync(join(dir, 'proof'), { recursive: true });
  writeFileSync(join(dir, 'proof/after.png'), 'PNG');
  writeFileSync(join(dir, 'proof/other.txt'), 'not listed');
  const { id } = queue.add({ repo: 'site', brief: 'Proof' });
  while (queue.items.find((item) => item.status === 'queued')!.id !== id) queue.move(id, -1);
  queue.setPaused(false);
  assert.equal(queue.take()?.id, id);
  queue.finish(id, {
    outcome: 'go', reason: '', commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 1,
    proof: [{ file: 'after.png', caption: 'After' }],
  }, { pause: true });
  const response = await send('GET', `/api/items/${id}/proof/after.png`);
  assert.equal(await response.text(), 'PNG');
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  for (const name of ['other.txt', '..%2Fqueue.json', 'after.png/..']) {
    assert.notEqual((await send('GET', `/api/items/${id}/proof/${name}`)).status, 200);
  }
  assert.equal((await send('GET', `/api/items/${id}/proof/after.png`, undefined, { cookie: '' })).status, 401);
  queue.remove(id);
});

test('checks the queries, and shows what went wrong', async () => {
  assert.equal((await send('POST', '/api/feed')).status, 200);
  const { feeds } = await (await send('GET', '/api/state')).json();
  assert.equal(feeds[0].problem, 'No factory.yml');
});

test('refuses bad input with a message', async () => {
  for (const [body, message] of [
    [{ repo: '../etc', brief: 'x' }, /no repository named/],
    [{ repo: 'site', brief: ' ' }, /brief is empty/],
    [{ repo: 'site', brief: 'x', workItem: '1/2' }, /is a number/],
    [{ repo: 'site', brief: 'x', plan: 'Do it' }, /has no steps/],
    [{ repo: 'site', brief: 'x', plan: '- id: a\n  status: pending\n- id: b\n  status: done' }, /Step b is done/],
    [{ repo: 'site', brief: 'x', plan: '- id: a, status: done, worker: backend' }, /has no line with its status/],
  ] as const) {
    const response = await send('POST', '/api/items', body);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, message);
  }
  assert.equal((await send('DELETE', '/api/items/abc')).status, 400);
  assert.equal((await send('GET', '/api/nothing')).status, 404);
});

test('passes an answer and a push on', async () => {
  const { id } = queue.add({ repo: 'site', brief: 'A' });
  const post = async (action: string, body?: object) => (await send('POST', `/api/items/${id}/${action}`, body)).status;
  assert.equal(await post('answer', { answer: 'x' }), 400);
  assert.equal(await post('deliver'), 400);
  queue.setPaused(false);
  queue.take();
  queue.setPaused(true);
  const result = { outcome: 'blocked', reason: 'Colour?', commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 1 } as const;
  queue.finish(id, { ...result, commits: [], blocking: [], skippedChecks: [], refusedRequests: [] }, { pause: false, delivery: { state: 'failed' } });
  assert.equal(await post('deliver'), 200);
  assert.equal(queue.get(id).delivery, undefined);
  assert.equal(await post('answer', { answer: ' ' }), 400);
  assert.equal(await post('answer', { answer: 'Blue' }), 200);
  assert.deepEqual(queue.get(id).continues?.answers, [{ question: 'Colour?', answer: 'Blue' }]);
  queue.remove(id);
});

test('shows a run while its files are half-written', async () => {
  writeFileSync(join(dir, 'plan-date.md'), 'feature: date\n\n- id: view\n  status: in-pro');
  writeFileSync(join(dir, 'events.jsonl'), '{"type":"assistant","message":{"content":[{"type":"text","text":"Planning"}]}}\n{"type":"ass');
  const { id } = queue.add({ repo: 'site', brief: 'A' });
  await send('POST', '/api/resume');
  const { items } = await (await send('GET', '/api/state')).json();
  assert.equal(items[0].id, id);
  assert.equal(items[0].status, 'running');
  assert.deepEqual(items[0].progress, { steps: [{ id: 'view' }], log: [], activity: ['Planning'] });
});

test('reads the steps from the shapes a plan takes', () => {
  const plan = [
    'feature: date', 'work-item: 7',
    '## Step', '- **id:** `date-view`', '  - **status:** `done`', '  - depends-on: independent', '  - worker: crew:frontend',
    '- id: tests', '  status: in-progress (attempt 2)', '  agent-id: a1',
  ].join('\n');
  assert.deepEqual(parseSteps(plan), [
    { id: 'date-view', status: 'done', worker: 'crew:frontend' },
    { id: 'tests', status: 'in-progress' },
  ]);
});

test('names tool calls by what they do', () => {
  const event = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/work/a.cs' } }] } };
  assert.deepEqual(parseActivity(JSON.stringify(event)), ['Read: /work/a.cs']);
});
