import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ago, needOf } from '../src/site/status.js';

const finished = (outcome: string, more: object = {}) => ({
  repo: 'site', brief: 'A', status: 'finished', addedAt: '2026-01-01T10:00:00Z', finishedAt: '2026-01-01T11:00:00Z',
  result: { outcome, reason: 'Because' }, ...more,
});
const need = (item: object, ...others: object[]) => needOf(item, [item, ...others]);
const open = { state: 'open' };

test('a person is needed for a question, an approval and everything that went wrong', () => {
  assert.equal(need(finished('blocked')), 'question');
  assert.equal(need(finished('blocked', { delivery: { state: 'failed' } })), 'question');
  assert.equal(need(finished('go', { delivery: { state: 'held' } })), 'approval');
  assert.equal(need(finished('go', { delivery: { state: 'failed' } })), 'unsent');
  assert.equal(need(finished('go', { delivery: { state: 'opened' }, pullRequest: { ...open, note: 'All 3 rounds are used' } })), 'feedback');
  assert.equal(need(finished('failed')), 'failed');
  assert.equal(need(finished('no-go', { delivery: { state: 'opened' }, pullRequest: open })), 'no-go');
});

test('nobody is needed for work that goes on or is over', () => {
  assert.equal(need({ status: 'queued' }), undefined);
  assert.equal(need({ status: 'running' }), undefined);
  assert.equal(need(finished('go', { delivery: { state: 'opened' }, pullRequest: open })), undefined);
  assert.equal(need(finished('no-go', { delivery: { state: 'sending' } })), undefined);
  assert.equal(need(finished('no-go', { pullRequest: { state: 'merged' } })), undefined);
});

test('a run that a person stopped asks nothing, with the reason that run.ts gives', () => {
  const reason = 'Stopped by the user';
  assert.ok(readFileSync(new URL('../src/run.ts', import.meta.url), 'utf8').includes(`'${reason}'`));
  assert.equal(need(finished('failed', { result: { outcome: 'failed', reason } })), undefined);
});

test('a failed run that was queued again asks nothing, but a result that waits for approval still does', () => {
  const again = { repo: 'site', brief: 'A', status: 'queued', addedAt: '2026-01-01T12:00:00Z' };
  assert.equal(need(finished('failed'), again), undefined);
  assert.equal(need(finished('failed'), { ...again, repo: 'api' }), 'failed');
  assert.equal(need(finished('failed'), { ...again, addedAt: '2026-01-01T09:00:00Z' }), 'failed');
  assert.equal(need(finished('go', { delivery: { state: 'held' } }), again), 'approval');
});

test('says how long ago a run finished', () => {
  const now = Date.parse('2026-01-02T12:00:00Z');
  assert.equal(ago('2026-01-02T11:59:40Z', now), 'just now');
  assert.equal(ago('2026-01-02T11:01:00Z', now), '59 min ago');
  assert.equal(ago('2026-01-01T12:01:00Z', now), '23 h ago');
  assert.match(ago('2025-12-24T12:00:00Z', now), /24/);
});
