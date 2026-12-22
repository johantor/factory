import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { Feed } from '../src/feed.ts';
import { Queue } from '../src/queue.ts';

process.env.FACTORY_ADO_TOKEN = 'secret';
const never = new AbortController().signal;
afterEach(() => mock.restoreAll());

const QUERY = '11111111-2222-3333-4444-555555555555';
const config = parseConfig(`
repo: https://dev.azure.com/acme/Site/_git/Web
baseBranch: main
azureBoards: { organization: "https://dev.azure.com/acme", project: Web Site }
people: [Anna@acme.example]
feed: { query: ${QUERY} }
`, '/');

/** Stands in for Azure Boards: `found` is what the query finds, `changedBy` who touched each item last. */
function setUp(found: number[], changedBy: Record<number, string> = {}) {
  const boards = { found, changedBy };
  const urls: string[] = [];
  mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url);
    if (url.includes('/wiql/')) return Response.json({ workItems: boards.found.map((id) => ({ id })) });
    const id = Number(/workitems\/(\d+)/.exec(url)![1]);
    const uniqueName = boards.changedBy[id] ?? 'anna@acme.example';
    return Response.json({ fields: { 'System.Title': `Item ${id}`, 'System.ChangedBy': { uniqueName } } });
  });
  const file = join(mkdtempSync(join(tmpdir(), 'factory-')), 'queue.json');
  const queue = new Queue(file);
  let woken = 0;
  const feed = new Feed({ queue, repos: () => ['site'], load: () => config, added: () => woken++, stop: never });
  const ids = () => queue.items.map((item) => item.workItem);
  return { boards, urls, file, queue, feed, ids, woken: () => woken };
}

test('takes each item once, in the order of the query, also after a restart', async () => {
  const { feed, ids, queue, file, urls, woken } = setUp([7, 3]);
  await feed.check();
  await feed.check();
  assert.deepEqual(ids(), ['7', '3']);
  assert.equal(queue.items[0]!.brief, '# Work item 7: Item 7\n');
  assert.equal(urls[0], `https://dev.azure.com/acme/Web%20Site/_apis/wit/wiql/${QUERY}?api-version=7.1`);
  assert.ok(woken() > 0);
  queue.remove(queue.items[0]!.id);
  const restarted = new Queue(file);
  await new Feed({ queue: restarted, repos: () => ['site'], load: () => config, added: () => {}, stop: never }).check();
  assert.deepEqual(restarted.items.map((item) => item.workItem), ['3'], 'a removed item stays out');
});

test('an item that left the query and came back is work again', async () => {
  const { feed, boards, queue, ids } = setUp([7]);
  await feed.check();
  queue.remove(queue.items[0]!.id);
  boards.found = [];
  await feed.check();
  boards.found = [7];
  await feed.check();
  assert.deepEqual(ids(), ['7']);
});

test('an item that still has to run is not taken twice, whatever the query does', async () => {
  const { feed, boards, queue, ids } = setUp([7]);
  await feed.check();
  const id = queue.items[0]!.id;
  const finish = (outcome: 'go' | 'blocked') => {
    queue.take();
    queue.finish(id, {
      outcome, reason: 'Which?', commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 1,
    }, { pause: false });
  };
  finish('blocked');
  boards.found = [];
  await feed.check();
  queue.answer(id, 'Blue');
  boards.found = [7];
  await feed.check();
  assert.deepEqual(ids(), ['7']);
  finish('go');
  await feed.check();
  assert.deepEqual(ids(), ['7'], 'it did not leave the query after its run');
});

test('an item that left the query and came back during its run is not taken twice', async () => {
  const { feed, boards, queue, ids } = setUp([7]);
  await feed.check();
  const { id } = queue.take()!;
  boards.found = [];
  await feed.check();
  boards.found = [7];
  queue.finish(id, {
    outcome: 'go', reason: '', commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 1,
  }, { pause: false });
  await feed.check();
  assert.deepEqual(ids(), ['7']);
});

test('a stop while an item is read adds nothing more', async () => {
  const { queue, ids, urls } = setUp([7, 8]);
  const stop = new AbortController();
  const answer = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/workitems/')) stop.abort();
    return answer(url);
  });
  await new Feed({ queue, repos: () => ['site'], load: () => config, added: () => {}, stop: stop.signal }).check();
  assert.deepEqual(ids(), []);
  assert.equal(urls.filter((url) => url.includes('/workitems/')).length, 1);
});

test('an item that is added by hand while it is read is not taken twice', async () => {
  const { feed, queue, ids } = setUp([7]);
  const answer = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/workitems/')) queue.add({ repo: 'site', workItem: '7', brief: 'By hand' });
    return answer(url);
  });
  await feed.check();
  assert.deepEqual(ids(), ['7']);
});

test('a stop ends the check, and a check that throws does not end the factory', async () => {
  const { queue, ids } = setUp([7]);
  const stop = new AbortController();
  const errors = mock.method(console, 'error', () => stop.abort());
  const feed = new Feed({ queue, repos: () => { throw new Error('No folder'); }, load: () => config, added: () => {}, stop: stop.signal });
  await feed.run();
  assert.match(errors.mock.calls[0]!.arguments[0], /No folder/);
  await new Feed({ queue, repos: () => ['site'], load: () => config, added: () => {}, stop: stop.signal }).check();
  assert.deepEqual(ids(), []);
});

test('an item that a person added by hand is not taken twice', async () => {
  const { feed, queue, ids } = setUp([7]);
  queue.add({ repo: 'site', workItem: '7', brief: 'By hand' });
  await feed.check();
  assert.deepEqual(ids(), ['7']);
});

test('leaves an item that someone else changed last, and says so', async () => {
  const { feed, boards, ids } = setUp([7, 8], { 7: 'eve@evil.example' });
  await feed.check();
  assert.deepEqual(ids(), ['8']);
  assert.match(feed.status[0]!.problem!, /7 was not taken: eve@evil\.example/);
  boards.changedBy = {};
  await feed.check();
  assert.deepEqual(ids(), ['8', '7']);
  assert.equal(feed.status[0]!.problem, undefined);
});

test('one item that cannot be read does not hold up the rest', async () => {
  const { feed, ids } = setUp([1, 2]);
  const answer = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url: string) =>
    url.includes('/workitems/1?') ? Response.json({ message: 'No access' }, { status: 404 }) : answer(url));
  await feed.check();
  assert.deepEqual(ids(), ['2']);
  assert.match(feed.status[0]!.problem!, /^1 was not taken\. .*No access/);
});

test('keeps ten waiting at most, and refuses a query that finds too much', async () => {
  const { feed, boards, ids } = setUp(Array.from({ length: 30 }, (_, index) => index + 1));
  await feed.check();
  assert.equal(ids().length, 10);
  assert.match(feed.status[0]!.problem!, /10 items are waiting/);
  boards.found = Array.from({ length: 201 }, (_, index) => index + 1);
  await feed.check();
  assert.equal(ids().length, 10);
  assert.match(feed.status[0]!.problem!, /finds 201 items/);
});

test('an error is shown, and forgets nothing', async () => {
  const { feed, queue, ids } = setUp([7]);
  await feed.check();
  queue.remove(queue.items[0]!.id);
  mock.method(globalThis, 'fetch', async () => Response.json({ message: 'Query not found' }, { status: 404 }));
  await feed.check();
  assert.match(feed.status[0]!.problem!, /404: Query not found/);
  assert.equal(queue.wasFed('site', '7'), true);
  assert.deepEqual(ids(), []);
});
