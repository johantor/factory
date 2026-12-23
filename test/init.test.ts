import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { loadConfig, parseConfig } from '../src/config.ts';
import { draft, init } from '../src/init.ts';

const dir = mkdtempSync(join(tmpdir(), 'factory-init-test-'));
const repos = join(dir, 'repos');
after(() => rmSync(dir, { recursive: true }));
beforeEach(() => {
  delete process.env.FACTORY_ADO_TOKEN;
  delete process.env.FACTORY_GITHUB_TOKEN;
});

const CREW = '---\nrunCommand: npm start\nrunUrl: http://localhost:3000\n---\n';

function repository(name: string, files: Record<string, string>): string {
  const path = join(dir, name);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args]);
  git('init', '-q', '-b', 'develop');
  git('add', '-A');
  git('commit', '-qm', 'Initial');
  return path;
}

const project = (target: string) => `<Project><PropertyGroup>${target}</PropertyGroup></Project>`;

test('drafts a folder that the factory can load, from the default branch', async () => {
  const url = repository('api', { '.claude/crew.md': CREW, 'package.json': '{}' });
  assert.equal(await init(url, undefined, repos), 'api');
  const config = loadConfig(join(repos, 'api'));
  assert.deepEqual([config.repo, config.baseBranch, config.pages], [url, 'develop', ['/']]);
  assert.match(readFileSync(config.dockerfile, 'utf8'), /node:26/);

  await assert.rejects(init(url, undefined, repos), /exists already/);
  assert.equal(await init(url, 'second', repos), 'second');
  assert.deepEqual(readdirSync(repos).sort(), ['api', 'second']);
});

test('takes .NET before Node, and leaves the pages out when crew has no address', async () => {
  const url = repository('Site.Web', {
    '.claude/crew.md': '---\nrunUrl: none\n---\n', 'client/package.json': '{}',
    'src/Site.csproj': project('<TargetFrameworks>net48;net10.0</TargetFrameworks>'),
  });
  const config = loadConfig(join(repos, await init(url, undefined, repos)));
  assert.match(readFileSync(config.dockerfile, 'utf8'), /dotnet/);
  assert.deepEqual(config.pages, []);
});

test('refuses what a run could not work with, and leaves nothing behind', async () => {
  const crew = { '.claude/crew.md': CREW };
  const cases: [string, Record<string, string>, RegExp][] = [
    ['no-crew', { 'package.json': '{}' }, /develop has no \.claude\/crew\.md/],
    ['old', { ...crew, 'Old.csproj': project('<TargetFrameworkVersion>v4.8</TargetFrameworkVersion>'), 'package.json': '{}' }, /\.NET Framework/],
    ['old-sdk', { ...crew, 'Old.csproj': project('<TargetFramework>net472</TargetFramework>') }, /\.NET Framework/],
    ['go', { ...crew, 'go.mod': '' }, /no example for this stack/],
  ];
  for (const [name, files, reason] of cases) {
    await assert.rejects(init(repository(name, files), undefined, repos), reason);
    assert.equal(existsSync(join(repos, name)), false);
  }
  await assert.rejects(init(join(dir, 'api'), '../out', repos), /cannot be a folder name/);
  assert.ok(readdirSync(repos).every((name) => !name.startsWith('.')));
});

test('refuses an address before it reaches the network', async () => {
  await assert.rejects(init('git@github.com:acme/api.git', undefined, repos), /https:\/\/ address/);
  await assert.rejects(init('https://me:secret@github.com/acme/api', undefined, repos), (error: Error) => /password/.test(error.message) && !/secret/.test(error.message));
  await assert.rejects(init('https://github.com/acme/other', undefined, repos), /Set FACTORY_GITHUB_TOKEN/);
  await assert.rejects(init('https://acme@dev.azure.com/acme/Site/_git/Other', undefined, repos), /Set FACTORY_ADO_TOKEN/);
});

test('every draft is valid, with the work items of its own host', () => {
  for (const stack of ['dotnet', 'node'] as const) {
    const of = (url: string) => parseConfig(draft({ url, branch: 'main', stack, hasSite: true }), dir);
    const azure = of('https://dev.azure.com/acme/My%20Site/_git/Web');
    assert.deepEqual(azure.azureBoards, { organization: 'https://dev.azure.com/acme', project: 'My Site' });
    assert.equal(azure.githubIssues, false);
    assert.deepEqual(of('https://acme.visualstudio.com/_git/Site').azureBoards, { organization: 'https://acme.visualstudio.com', project: 'Site' });
    const gitHub = of('https://github.com/acme/api');
    assert.deepEqual([gitHub.githubIssues, gitHub.azureBoards], [true, undefined]);
    const other = of('/srv/git/api');
    assert.deepEqual([other.githubIssues, other.azureBoards], [false, undefined]);
    assert.ok(azure.services.length && azure.allowHosts.length);
  }
});
