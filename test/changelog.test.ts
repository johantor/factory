import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const SCRIPT = join(import.meta.dirname, '../scripts/check-changelog.sh');

interface Change {
  source?: string;
  version?: string;
  lock?: string;
  /** The lock file holds the version a second time, for the root package. */
  lockRoot?: string;
  changelog?: string;
}

/** Runs the check on a branch that makes `change` to a repository at version 0.2.0. */
function check(change: Change) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args]);
  const write = ({ source = 'old', version = '0.2.0', lock = version, lockRoot = version, changelog = '' }: Change) => {
    writeFileSync(join(dir, 'src/a.ts'), source);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ version: lock, packages: { '': { version: lockRoot } } }));
    writeFileSync(join(dir, 'CHANGELOG.md'), `${changelog}## [0.2.0]\n\n## [0.1.0]\n`);
    git('add', '-A');
    git('commit', '-qm', 'x', '--allow-empty');
  };
  git('init', '-q');
  mkdirSync(join(dir, 'src'));
  write({});
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write(change);
  const { status, stdout, stderr } = spawnSync(SCRIPT, { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_BASE_REF: 'main' } });
  return `${status} ${stdout}${stderr}`;
}

test('a shipped change needs a new version and a new changelog entry', () => {
  const entry = '## [0.3.0]\n\n';
  assert.match(check({}), /^0 No shipped files/);
  assert.match(check({ source: 'new', version: '0.3.0', changelog: entry }), /^0 Version 0\.2\.0 -> 0\.3\.0/);
  assert.match(check({ source: 'new' }), /^1 .*still 0\.2\.0/);
  assert.match(check({ source: 'new', version: '0.3.0' }), /^1 .*no new entry/);
  assert.match(check({ source: 'new', version: '0.1.0' }), /^1 .*no new entry/);
  assert.match(check({ source: 'new', version: '0.3.0', lock: '0.2.0', changelog: entry }), /^1 .*package-lock/);
  assert.match(check({ source: 'new', version: '0.3.0', lockRoot: '0.2.0', changelog: entry }), /^1 .*package-lock/);
});

test('the release notes are the entry of that version only', () => {
  const notes = (version: string) => spawnSync(join(import.meta.dirname, '../scripts/release-notes.sh'), [version], { encoding: 'utf8' });
  assert.match(notes('0.1.0').stdout, /`claudeLogin`/);
  assert.doesNotMatch(notes('0.1.0').stdout, /`--lan`|## \[/);
  assert.equal(notes('0.1').status, 1);
});
