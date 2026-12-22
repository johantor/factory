import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../src/config.ts';
import { Sandbox } from '../src/sandbox.ts';

const dir = mkdtempSync(join(tmpdir(), 'factory-sandbox-'));
const { PATH } = process.env;

// Like Docker, it finishes what was asked for when the command that asked is killed.
const DOCKER = `#!/bin/sh
cd '${dir}/made'
for last; do :; done
case "$*" in
  'network create'*) (sleep 0.4; touch "$last") >/dev/null 2>&1 & wait ;;
  'network ls'*) ls ;;
  'network rm'*) shift 2; rm "$@" ;;
  'image inspect'*) exit 1 ;;
  'pull'*slow) sleep 0.5 ;;
  'run'*) touch "$last" ;;
  'exec'*) exit 1 ;;
esac
`;

before(() => {
  mkdirSync(join(dir, 'made'));
  writeFileSync(join(dir, 'docker'), DOCKER, { mode: 0o755 });
  process.env.PATH = `${dir}:${PATH}`;
});
after(() => {
  process.env.PATH = PATH;
  rmSync(dir, { recursive: true });
});

async function leftBehind(): Promise<string[]> {
  await sleep(700);
  return readdirSync(join(dir, 'made'));
}

test('a stop while Docker creates a network leaves none behind', async () => {
  const sandbox = new Sandbox('run', AbortSignal.timeout(200));
  await assert.rejects(sandbox.start({ services: [], allowHosts: [] } as unknown as Config));
  await sandbox.remove();
  assert.deepEqual(await leftBehind(), []);
});

test('Ctrl-C, which reaches every program in the terminal, leaves none behind either', async () => {
  const script = `
    import { Sandbox } from '${new URL('../src/sandbox.ts', import.meta.url)}';
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    const sandbox = new Sandbox('run', stop.signal);
    setTimeout(() => console.log('creating'), 200);
    await sandbox.start({ services: [], allowHosts: [] }).catch(() => {});
    await sandbox.remove();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  await once(child.stdout, 'data');
  process.kill(-child.pid!, 'SIGINT');
  assert.deepEqual(await once(child, 'exit'), [0, null]);
  assert.deepEqual(await leftBehind(), []);
});

test('a service that fails leaves nothing of a slower one behind', async () => {
  const services = [
    { name: 'broken', image: 'quick', env: {}, files: [], prepare: 'false' },
    { name: 'late', image: 'slow', env: {}, files: [] },
  ];
  const sandbox = new Sandbox('run');
  await assert.rejects(sandbox.start({ services, allowHosts: [] } as unknown as Config), /docker exec failed/);
  await sandbox.remove();
  assert.deepEqual((await leftBehind()).filter((name) => name !== 'quick'), []);
});
