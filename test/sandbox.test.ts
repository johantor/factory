import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../src/config.ts';
import { Sandbox } from '../src/sandbox.ts';

const dir = mkdtempSync(join(tmpdir(), 'factory-sandbox-'));
const { PATH } = process.env;
after(() => {
  process.env.PATH = PATH;
  rmSync(dir, { recursive: true });
});

// Like Docker, it finishes what was asked for when the command that asked is killed.
const DOCKER = `#!/bin/sh
cd '${dir}/networks'
case "$1 $2" in
  'network create') for name; do :; done; (sleep 0.4; touch "$name") >/dev/null 2>&1 & wait ;;
  'network ls') ls ;;
  'network rm') shift 2; rm "$@" ;;
esac
`;

test('a stop while Docker creates a network leaves none behind', async () => {
  mkdirSync(join(dir, 'networks'));
  writeFileSync(join(dir, 'docker'), DOCKER, { mode: 0o755 });
  process.env.PATH = `${dir}:${PATH}`;
  const sandbox = new Sandbox('run', AbortSignal.timeout(200));
  await assert.rejects(sandbox.start({ services: [], allowHosts: [] } as unknown as Config));
  await sandbox.remove();
  await sleep(600);
  assert.deepEqual(readdirSync(join(dir, 'networks')), []);
});
