import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readSession } from '../src/outcome.ts';

const crew = { outcome: 'go', branch: 'fix/1-date', reason: 'Done', blocking: [], skippedChecks: [], proof: [{ file: 'a.png', caption: 'After' }] };
const success = { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 1.5, structured_output: crew };

function read(...lines: (object | string)[]) {
  const file = join(mkdtempSync(join(tmpdir(), 'factory-')), 'events.jsonl');
  writeFileSync(file, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n'));
  return readSession(file);
}

test('reads the result and the cost', () => {
  assert.deepEqual(read({ type: 'system' }, success), { usd: 1.5, crew });
});

test('an empty or cut-off log is an error', () => {
  assert.match(read().error!, /without a result/);
  assert.match(read({ type: 'system' }, '{"type":"resu').error!, /without a result/);
});

test('a session over its budget is an error that keeps the cost', () => {
  const session = read({ ...success, subtype: 'error_max_budget_usd', is_error: true });
  assert.match(session.error!, /error_max_budget_usd/);
  assert.equal(session.usd, 1.5);
  assert.equal(session.crew, undefined);
});

for (const [name, output] of Object.entries({
  'no result object': undefined,
  'an unknown outcome': { ...crew, outcome: 'done' },
  'a missing branch': { ...crew, branch: undefined },
  'a list of the wrong type': { ...crew, skippedChecks: 'none' },
})) {
  test(`${name} is an error`, () => {
    assert.match(read({ ...success, structured_output: output }).error!, /malformed/);
  });
}
