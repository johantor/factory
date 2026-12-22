import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutSecrets } from '../src/proof.ts';

test('takes secrets out as they are, and as JSON and a URL write them', () => {
  const secret = 'a"b\\c d';
  assert.equal(withoutSecrets(`${secret} ${JSON.stringify({ secret })} ?key=${encodeURIComponent(secret)}`, [secret, '']), '*** {"secret":"***"} ?key=***');
});

test('a secret that holds another one goes whole', () => {
  assert.equal(withoutSecrets('tok-abc-LONG and tok-abc', ['tok-abc', 'tok-abc-LONG']), '*** and ***');
});
