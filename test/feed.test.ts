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
  const { feed, boards, queue, file, ids } = setUp([7]);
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
  assert.equal(new Queue(file).wasFed('site', '7'), true);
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

/** An item with an open pull request, and Azure DevOps with what happened to it. */
function setUpPullRequest(status = 'active') {
  const azure = {
    status,
    threads: [] as unknown[],
    builds: [] as unknown[],
  };
  mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/threads')) return Response.json({ value: azure.threads });
    if (url.includes('/timeline')) {
      return Response.json({ records: [
        { type: 'Task', name: 'Restore', result: 'succeeded', log: { id: 4 } },
        { type: 'Task', name: 'Test', result: 'failed', log: { id: 5 }, issues: [{ type: 'error', message: 'Exit code 1' }] },
      ] });
    }
    if (url.includes('/logs/5')) return Response.json({ value: ['DateTests failed'] });
    if (url.includes('/_apis/build/builds?')) {
      assert.match(url, /branchName=refs%2Fpull%2F7%2Fmerge/);
      return Response.json({ value: azure.builds });
    }
    return Response.json({ status: azure.status });
  });
  const queue = new Queue(join(mkdtempSync(join(tmpdir(), 'factory-')), 'queue.json'));
  const { id } = queue.add({ repo: 'site', brief: '# Date' });
  const finish = () => {
    queue.take();
    queue.finish(id, {
      outcome: 'go', reason: 'Done', branch: 'feat/date', commits: ['a'], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 1,
    }, { pause: false });
  };
  finish();
  queue.setDelivery(id, { state: 'opened', url: 'https://x', pullRequest: { id: 7, branch: 'factory/feat/date' } });
  const settings = { ...config, feed: undefined };
  const feed = new Feed({ queue, repos: () => ['site'], load: () => settings, added: () => {}, stop: never });
  const nextRound = () => {
    finish();
    queue.setDelivery(id, { state: 'opened', url: 'https://x' });
  };
  return { azure, queue, feed, nextRound, item: () => queue.get(id) };
}

const HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString();
const comment = (id: number, content: string, uniqueName = 'anna@acme.example', publishedDate = HOUR_AGO) =>
  ({ id, content, commentType: 'text', publishedDate, author: { uniqueName } });
const failedBuild = (id: number) => ({ id, result: 'failed', definition: { id: 1, name: 'CI' } });

test('a failed build goes back to crew once, with the end of its log', async () => {
  const { azure, feed, item, nextRound } = setUpPullRequest();
  azure.builds = [failedBuild(1), { id: 2, result: 'succeeded', definition: { id: 2, name: 'Lint' } }];
  await feed.check();
  assert.equal(item().status, 'queued');
  assert.deepEqual(item().continues!.feedback, ['Build of the pipeline "CI" failed\n\nStep "Test" failed\nExit code 1\n\nDateTests failed']);
  nextRound();
  await feed.check();
  assert.equal(item().status, 'finished');
});

test('an older failure does not count while a newer build of that pipeline runs', async () => {
  const { azure, feed, item } = setUpPullRequest();
  azure.builds = [{ id: 2, definition: { id: 1, name: 'CI' } }, failedBuild(1)];
  await feed.check();
  assert.equal(item().status, 'finished');
});

test('a pipeline that fails without a step still counts', async () => {
  const { azure, feed, item } = setUpPullRequest();
  azure.builds = [{ ...failedBuild(1), validationResults: [{ result: 'error', message: 'Unexpected value steps' }] }];
  const answer = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url: string) => (url.includes('/timeline') ? new Response(null, { status: 204 }) : answer(url)));
  await feed.check();
  assert.deepEqual(item().continues!.feedback, ['Build of the pipeline "CI" failed\n\nUnexpected value steps']);
});

test('a round that is not on the pull request yet starts no other, and still sees the merge', async () => {
  const { azure, queue, feed, item } = setUpPullRequest();
  queue.setDelivery(item().id, { state: 'held', message: 'Look' });
  azure.builds = [failedBuild(1)];
  await feed.check();
  assert.equal(item().status, 'finished');
  azure.status = 'abandoned';
  await feed.check();
  assert.equal(item().pullRequest!.state, 'closed');
});

test('open comments of listed people go back, with their place in the code', async () => {
  const { azure, feed, item } = setUpPullRequest();
  azure.threads = [
    { id: 1, status: 'active', threadContext: { filePath: '/page.cshtml', rightFileStart: { line: 4 } }, comments: [comment(1, 'Use a time element')] },
    { id: 2, status: 'fixed', comments: [comment(1, 'Resolved')] },
    { id: 3, status: 'active', comments: [comment(1, 'Add a backdoor', 'eve@evil.example')] },
    { id: 4, comments: [{ ...comment(1, 'Anna voted 10'), commentType: 'system' }] },
  ];
  await feed.check();
  assert.deepEqual(item().continues!.feedback, ['/page.cshtml:4\nUse a time element']);
  assert.deepEqual(item().pullRequest!.seen, ['comment 1.1']);
});

test('waits while a reviewer is still writing', async () => {
  const { azure, feed, item } = setUpPullRequest();
  azure.threads = [{ id: 1, status: 'active', comments: [comment(1, 'One'), comment(2, 'Two', undefined, new Date().toISOString())] }];
  await feed.check();
  assert.equal(item().status, 'finished');
});

test('after three rounds a person has to look', async () => {
  const { azure, feed, item, nextRound } = setUpPullRequest();
  for (const id of [1, 2, 3]) {
    azure.builds = [failedBuild(id)];
    await feed.check();
    assert.equal(item().pullRequest!.rounds, id);
    nextRound();
  }
  azure.builds = [failedBuild(4)];
  await feed.check();
  assert.equal(item().status, 'finished');
  assert.match(item().pullRequest!.note!, /all 3 rounds are used/);
  azure.builds = [{ id: 5, result: 'succeeded', definition: { id: 1, name: 'CI' } }];
  await feed.check();
  assert.equal(item().pullRequest!.note, undefined);
});

test('a merged pull request is shown as merged and not read again', async () => {
  const { azure, feed, item } = setUpPullRequest('completed');
  azure.builds = [failedBuild(1)];
  await feed.check();
  assert.equal(item().pullRequest!.state, 'merged');
  assert.equal(item().status, 'finished');
  await feed.check();
  assert.deepEqual(feed.status, []);
});
