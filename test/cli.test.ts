import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'factory-cli-'));
const repo = join(dir, 'api');
const home = join(dir, 'home');
const scratch = join(dir, 'tmp');
after(() => rmSync(dir, { recursive: true }));

// A Docker that starts nothing: its build fails, or takes too long.
const DOCKER = `#!/bin/sh
case "$1" in
  version) echo "\${DOCKER_VERSION:-29.1.0}" ;;
  build) [ -z "$SLOW" ] || exec sleep 20; echo 'the build broke' >&2; exit 1 ;;
esac
`;

before(() => {
  for (const path of [join(repo, '.claude'), join(dir, 'bin'), scratch]) mkdirSync(path, { recursive: true });
  writeFileSync(join(dir, 'bin/docker'), DOCKER, { mode: 0o755 });
  writeFileSync(join(repo, '.claude/crew.md'), '---\nrunUrl: http://localhost:3000\n---\n');
  writeFileSync(join(repo, 'package.json'), '{}');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'Initial']]) {
    spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args]);
  }
});

function factory(args: string[], env: Record<string, string> = {}) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { PATH: `${dir}/bin:${process.env.PATH}`, HOME: dir, TMPDIR: scratch, FACTORY_HOME: home, FACTORY_BASE_IMAGE: 'base', CLAUDE_CODE_OAUTH_TOKEN: 'x', ...env },
  });
  return { status, stdout, stderr };
}

test('init drafts, checks, and says what to edit when the check fails', () => {
  const { status, stdout, stderr } = factory(['init', repo, '--name', 'site']);
  assert.equal(status, 1);
  assert.match(stdout, /Drafted .*repos\/site/);
  assert.match(stderr, /the build broke[^]*Edit .*repos\/site\/factory\.yml[^]*`check site`/);
  assert.deepEqual(readdirSync(scratch), []);
});

test('a check says when it ran out of time', () => {
  mkdirSync(join(home, 'repos/slow'), { recursive: true });
  writeFileSync(join(home, 'repos/slow/factory.yml'), `repo: ${repo}\nbaseBranch: main\nlimits: { minutes: 0.02 }\n`);
  const { status, stderr } = factory(['check', 'slow'], { SLOW: '1' });
  assert.equal(status, 1);
  assert.match(stderr, /Stopped at the 0\.02 minute limit/);
});

test('what no edit can fix ends before the check', () => {
  const noLogin = factory(['check', 'site'], { CLAUDE_CODE_OAUTH_TOKEN: '' });
  assert.equal(noLogin.status, 2);
  assert.match(noLogin.stderr, /^Set CLAUDE_CODE_OAUTH_TOKEN/);
  assert.doesNotMatch(noLogin.stderr, /Edit/);

  const oldDocker = factory(['init', repo], { DOCKER_VERSION: '27.5.1' });
  assert.equal(oldDocker.status, 2);
  assert.match(oldDocker.stderr, /Docker is version 27\.5\.1/);
  assert.equal(existsSync(join(home, 'repos/api')), false);
});

test('refuses arguments that do not belong to the command', () => {
  for (const args of [['init'], ['init', repo, 'more'], ['check'], ['check', 'site', '--name', 'x'], ['start', '--name', 'x'], ['init', repo, '--lan']]) {
    const { status, stderr } = factory(args);
    assert.equal(status, 2, args.join(' '));
    assert.match(stderr, /^usage:/);
  }
});
