import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Queue } from '../src/queue.ts';
import type { RunResult } from '../src/run.ts';
import { Worker, type RunItem } from '../src/worker.ts';

const newFile = () => join(mkdtempSync(join(tmpdir(), 'factory-')), 'queue.json');
const task = (brief: string) => ({ repo: 'site', brief });
const titles = (queue: Queue) => queue.items.map((item) => `${item.title} ${item.status}`);
const result = (outcome: RunResult['outcome']): RunResult => ({
  outcome, reason: '', commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 1,
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Runs until the test finishes it, or until it is aborted. */
function manualRuns() {
  const started: string[] = [];
  let finish: (outcome: RunResult['outcome']) => void = () => {};
  const runItem: RunItem = (item, signal) => new Promise((resolve) => {
    started.push(item.title);
    finish = (outcome) => resolve(result(outcome));
    signal.addEventListener('abort', () => resolve(result('failed')));
  });
  return { started, runItem, finish: async (outcome: RunResult['outcome']) => { finish(outcome); await settle(); } };
}

test('add, edit, move and remove survive a restart', () => {
  const file = newFile();
  const queue = new Queue(file);
  const [a, b, c] = ['# A', 'B', 'C'].map((brief) => queue.add(task(brief)));
  queue.move(c!.id, -1);
  queue.edit(a!.id, 'A2\nmore');
  queue.remove(b!.id);
  queue.setPaused(true);

  const restarted = new Queue(file);
  assert.deepEqual(titles(restarted), ['A2 queued', 'C queued']);
  assert.equal(restarted.items[0]!.brief, 'A2\nmore');
  assert.equal(restarted.paused, true);
});

test('moving past either end changes nothing', () => {
  const queue = new Queue(newFile());
  const [a, b] = ['A', 'B'].map((brief) => queue.add(task(brief)));
  queue.move(a!.id, -1);
  queue.move(b!.id, 1);
  assert.deepEqual(titles(queue), ['A queued', 'B queued']);
});

test('a started item can be neither edited nor removed', () => {
  const queue = new Queue(newFile());
  const { id } = queue.add(task('A'));
  queue.take();
  assert.throws(() => queue.edit(id, 'B'), /already started/);
  assert.throws(() => queue.remove(id), /Stop the run/);
});

test('a damaged queue file is refused and left as it is', () => {
  const file = newFile();
  writeFileSync(file, '{"items": [');
  assert.throws(() => new Queue(file));
  assert.equal(readFileSync(file, 'utf8'), '{"items": [');
});

test('runs the items one at a time, in order', async () => {
  const queue = new Queue(newFile());
  const runs = manualRuns();
  const worker = new Worker(queue, runs.runItem);
  for (const brief of ['A', 'B']) queue.add(task(brief));
  worker.wake();
  worker.wake();
  assert.deepEqual(runs.started, ['A']);
  await runs.finish('go');
  assert.deepEqual(runs.started, ['A', 'B']);
  await runs.finish('blocked');
  assert.deepEqual(titles(queue), ['A finished', 'B finished']);
});

test('runs as many at a time as the setting says, and keeps the setting', async () => {
  const file = newFile();
  const queue = new Queue(file);
  const runs = manualRuns();
  const worker = new Worker(queue, runs.runItem);
  const [a, b] = ['A', 'B', 'C', 'D'].map((brief) => queue.add(task(brief)));
  queue.setParallel(2);
  worker.wake();
  assert.deepEqual(runs.started, ['A', 'B']);

  queue.setParallel(1);
  worker.stop(a!.id);
  await settle();
  assert.deepEqual(titles(queue), ['A finished', 'B running', 'C queued', 'D queued']);

  queue.setParallel(3);
  worker.wake();
  assert.deepEqual(runs.started, ['A', 'B', 'C', 'D']);
  worker.stop(b!.id);
  await worker.close();
  assert.deepEqual(titles(new Queue(file)), ['A finished', 'B finished', 'C queued', 'D queued']);
  assert.equal(new Queue(file).parallel, 3);
});

test('a queue saved before the setting existed runs one at a time', () => {
  const file = newFile();
  writeFileSync(file, '{"paused": false, "items": []}');
  assert.equal(new Queue(file).parallel, 1);
});

test('refuses a number of runs out of range', () => {
  const queue = new Queue(newFile());
  for (const parallel of [0, 9, 1.5, NaN]) assert.throws(() => queue.setParallel(parallel), /choose 1 to 8/);
});

test('a failed run pauses the queue, a stopped one does not', async () => {
  const queue = new Queue(newFile());
  const runs = manualRuns();
  const worker = new Worker(queue, runs.runItem);
  const [a] = ['A', 'B', 'C'].map((brief) => queue.add(task(brief)));
  worker.wake();
  worker.stop(a!.id);
  await settle();
  assert.deepEqual(runs.started, ['A', 'B']);
  await runs.finish('failed');
  assert.equal(queue.paused, true);
  assert.deepEqual(titles(queue), ['A finished', 'B finished', 'C queued']);
});

test('an error before the run starts is that item\'s result', async () => {
  const queue = new Queue(newFile());
  const { id } = queue.add(task('A'));
  new Worker(queue, () => { throw new Error('no token'); }).wake();
  await settle();
  assert.equal(queue.get(id).result?.reason, 'no token');
});

test('an item that was run again counts as new when it goes on itself', () => {
  const file = newFile();
  const queue = new Queue(file);
  const { id } = queue.add(task('A'));
  queue.take();
  queue.finish(id, result('blocked'), { pause: false });
  queue.remove(queue.retry(id).id);
  assert.equal(new Queue(file).get(id).retried, true);
  queue.answer(id, 'Blue');
  assert.equal(new Queue(file).get(id).retried, undefined);
});

test('an answer puts a blocked item first in line, with every answer so far', async () => {
  const file = newFile();
  const queue = new Queue(file);
  const { id } = queue.add(task('A'));
  assert.throws(() => queue.answer(id, 'x'), /no open question/);
  const ask = (reason: string) => {
    queue.take();
    queue.finish(id, { ...result('blocked'), reason, branch: 'feat/a' }, { pause: false });
    return queue.get(id).runId;
  };
  ask('Colour?');
  queue.add(task('B'));
  queue.answer(id, 'Blue');
  const secondRun = ask('Size?');
  queue.setDelivery(id, { state: 'sending' });
  assert.throws(() => queue.answer(id, 'Large'), /Wait until the question/);
  queue.setDelivery(id, { state: 'failed', message: 'x' });
  queue.answer(id, 'Large');
  assert.equal(queue.get(id).delivery, undefined);
  assert.deepEqual(titles(new Queue(file)), ['A queued', 'B queued']);
  assert.deepEqual(new Queue(file).get(id).continues, {
    runId: secondRun, branch: 'feat/a',
    answers: [{ question: 'Colour?', answer: 'Blue' }, { question: 'Size?', answer: 'Large' }],
  });
});

test('a round goes on from the last run, first in line, and a failed one keeps its pull request', () => {
  const file = newFile();
  const queue = new Queue(file);
  const { id } = queue.add(task('A'));
  const { runId } = queue.take()!;
  queue.finish(id, { ...result('go'), branch: 'feat/a' }, { pause: false });
  queue.setDelivery(id, { state: 'opened', url: 'https://x', pullRequest: { id: 7, branch: 'factory/a' } });
  queue.add(task('B'));
  queue.startRound(id, [{ key: 'build 1', text: 'Tests failed' }]);
  assert.deepEqual(titles(new Queue(file)), ['A queued', 'B queued']);
  const { continues, pullRequest } = new Queue(file).get(id);
  assert.deepEqual(continues, { runId, branch: 'feat/a', answers: [], feedback: ['Tests failed'] });
  assert.deepEqual(pullRequest, { id: 7, branch: 'factory/a', url: 'https://x', state: 'open', rounds: 1, seen: ['build 1'] });

  queue.take();
  queue.finish(id, result('failed'), { pause: false });
  assert.equal(queue.retry(id).id, id, 'two items must not work on one pull request');
  assert.deepEqual(titles(queue), ['A queued', 'B queued']);
  assert.deepEqual(new Queue(file).get(id).pullRequest, pullRequest);
  assert.deepEqual(queue.get(id).continues, continues);

  for (const change of [
    () => queue.setDelivery(id, { state: 'opened', url: 'https://x' }),
    () => { queue.setDelivery(id, undefined); queue.updatePullRequest(id, { state: 'closed' }); },
  ]) {
    queue.take();
    queue.finish(id, result('failed'), { pause: false });
    change();
    const fresh = queue.retry(id);
    assert.notEqual(fresh.id, id);
    assert.equal(queue.get(id).retried, true);
    assert.equal(fresh.pullRequest, undefined);
    queue.remove(fresh.id);
    if (queue.get(id).pullRequest!.state === 'open') queue.startRound(id, []);
  }
});

test('a round does not run when its pull request was merged first, and the queue goes on', async () => {
  const queue = new Queue(newFile());
  const { id } = queue.add(task('A'));
  queue.take();
  queue.finish(id, result('go'), { pause: false });
  queue.setDelivery(id, { state: 'opened', url: 'https://x', pullRequest: { id: 7, branch: 'factory/a' } });
  queue.startRound(id, []);
  const runs = manualRuns();
  new Worker(queue, runs.runItem, undefined, async () => 'merged').wake();
  await settle();
  assert.deepEqual(runs.started, []);
  assert.equal(queue.get(id).pullRequest!.state, 'merged');
  assert.match(queue.get(id).result!.reason, /was merged first/);
  assert.equal(queue.paused, false);
});

test('a held result is approved by a person, one try at a time', async () => {
  const queue = new Queue(newFile());
  const { id } = queue.add(task('A'));
  const calls: boolean[] = [];
  const worker = new Worker(queue, async () => result('go'), async (_, __, approved) => {
    calls.push(approved);
    return approved ? { state: 'opened', url: 'https://x' } : { state: 'held', message: 'look' };
  });
  worker.wake();
  await settle();
  assert.equal(queue.get(id).delivery?.state, 'held');
  const first = worker.deliver(id);
  assert.throws(() => queue.remove(id), /Wait until this is sent/);
  await assert.rejects(worker.deliver(id), /on its way/);
  await first;
  assert.equal(queue.get(id).delivery?.state, 'opened');
  await assert.rejects(worker.deliver(id), /nothing to send/);
  assert.deepEqual(calls, [false, true]);
});

test('a failed run has nothing to send', async () => {
  const queue = new Queue(newFile());
  const { id } = queue.add(task('A'));
  new Worker(queue, async () => result('failed'), () => { throw new Error('must not be called'); }).wake();
  await settle();
  assert.equal(queue.get(id).status, 'finished');
  assert.equal(queue.get(id).delivery, undefined);
});

test('a second try after a failure is not an approval', async () => {
  const queue = new Queue(newFile());
  const { id } = queue.add(task('A'));
  const calls: boolean[] = [];
  const worker = new Worker(queue, async () => result('go'), async (_, __, approved) => {
    calls.push(approved);
    if (calls.length === 1) throw new Error('no token');
    return { state: 'held', message: 'look' };
  });
  worker.wake();
  await settle();
  assert.deepEqual(queue.get(id).delivery, { state: 'failed', message: 'no token' });
  await worker.deliver(id);
  assert.equal(queue.get(id).delivery?.state, 'held');
  assert.deepEqual(calls, [false, false]);
});

test('a crash while sending keeps the result, and it can be sent again', async () => {
  const file = newFile();
  const queue = new Queue(file);
  const { id } = queue.add(task('A'));
  new Worker(queue, async () => result('go'), () => new Promise(() => {})).wake();
  await settle();
  const restarted = new Queue(file).get(id);
  assert.equal(restarted.status, 'finished');
  assert.equal(restarted.result?.outcome, 'go');
  assert.equal(restarted.delivery?.state, 'failed');
});

test('closing the factory puts the run back in its place', async () => {
  const file = newFile();
  const queue = new Queue(file);
  const runs = manualRuns();
  const worker = new Worker(queue, runs.runItem);
  for (const brief of ['A', 'B']) queue.add(task(brief));
  worker.wake();
  await worker.close();
  assert.deepEqual(titles(new Queue(file)), ['A queued', 'B queued']);
  assert.deepEqual(runs.started, ['A']);
});

test('an item that is cut off three times pauses the queue', () => {
  const queue = new Queue(newFile());
  const { id } = queue.add(task('A'));
  for (let time = 1; time <= 3; time += 1) {
    assert.equal(queue.paused, false);
    assert.ok(queue.take());
    queue.interrupted(id);
  }
  assert.equal(queue.paused, true);
});

test('running an item again keeps the plan that came with it', () => {
  const queue = new Queue(newFile());
  const { id } = queue.add({ ...task('A'), plan: 'feature: a' });
  queue.take();
  queue.finish(id, result('failed'), { pause: false });
  assert.equal(queue.retry(id).plan, 'feature: a');
});
