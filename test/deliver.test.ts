import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { azureBoards } from '../src/azure-boards.ts';
import { azureRepos, parseAzureRepo } from '../src/azure-repos.ts';
import { parseConfig } from '../src/config.ts';
import { deliver, type DeliverInput } from '../src/deliver.ts';
import { SourceRepo } from '../src/git.ts';
import type { RunResult } from '../src/run.ts';

process.env.FACTORY_ADO_TOKEN = 'secret';
afterEach(() => mock.restoreAll());

const host = azureRepos({ projectUrl: 'https://dev.azure.com/acme/Site', name: 'Web' }, 'secret');
const commit = ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm'];

/** A remote with one commit, and a finished run that changed `file` on top of it. */
async function finishedRun(file = 'page.cshtml', changes: Partial<RunResult> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-'));
  const [remote, work, runDir] = [join(dir, 'remote.git'), join(dir, 'work'), join(dir, 'run-1234abcd')];
  const git = (...args: string[]) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  mkdirSync(runDir);
  git(...commit, 'base', '--allow-empty');
  git('push', '-q', remote, 'main');
  mkdirSync(dirname(join(work, file)), { recursive: true });
  writeFileSync(join(work, file), 'changed');
  git('add', '-A');
  git(...commit, 'feat: change');
  git('update-ref', 'refs/factory/result', 'HEAD');
  git('bundle', 'create', '-q', join(runDir, 'result.bundle'), 'refs/factory/result', '^main~1');

  const source = await SourceRepo.clone(remote, 'main', runDir);
  const imported = await source.importBundle(join(runDir, 'result.bundle'));
  const result: RunResult = {
    outcome: 'go', reason: 'Done', branch: 'feat/date', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 1,
    ...imported, ...changes,
  };
  const config = parseConfig(`repo: ${remote}\nbaseBranch: main\n`, dir);
  const send = (approved = false, pullRequest?: DeliverInput['pullRequest']) =>
    deliver({ config, result, runDir, title: 'Date', workItem: '42', pullRequest, approved }, host);
  const branches = () => execFileSync('git', ['-C', remote, 'branch', '--format=%(refname:short)'], { encoding: 'utf8' }).trim().split('\n');
  return { send, branches, remote, git, runDir };
}

/** Stands in for Azure DevOps and records what is created. */
function azure(open: number[] = [], status = 'active') {
  const created: Record<string, unknown>[] = [];
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (/pullrequests\/\d+\?/.test(url)) return Response.json({ status });
    if (url.includes('/attachments/')) {
      const name = /attachments\/([^?]+)/.exec(url)![1]!;
      assert.equal(new Headers(init.headers).get('content-type'), 'application/octet-stream');
      assert.equal(Buffer.from(init.body as Uint8Array).toString(), 'PNG');
      if (name.includes('refused')) return Response.json({ message: 'Too large' }, { status: 413 });
      return Response.json({ url: `https://files/${name.slice(9)}` }, { status: 201 });
    }
    if (init.method === 'GET') return Response.json({ value: open.map((pullRequestId) => ({ pullRequestId })) });
    created.push(JSON.parse(init.body as string));
    return Response.json({ pullRequestId: 7 }, { status: 201 });
  });
  return created;
}

test('go: pushes the branch and opens a pull request linked to the work item', async () => {
  const run = await finishedRun();
  const created = azure();
  const delivery = await run.send();
  assert.deepEqual(delivery, {
    state: 'opened', url: 'https://dev.azure.com/acme/Site/_git/Web/pullrequest/7',
    pullRequest: { id: 7, branch: 'factory/feat/date' },
  });
  assert.deepEqual(run.branches(), ['factory/feat/date', 'main']);
  assert.equal(created[0]!.sourceRefName, 'refs/heads/factory/feat/date');
  assert.equal(created[0]!.targetRefName, 'refs/heads/main');
  assert.equal(created[0]!.isDraft, false);
  assert.deepEqual(created[0]!.workItemRefs, [{ id: '42' }]);
});

test('no-go and a skipped check open as a draft that says why', async () => {
  const created = azure();
  await (await finishedRun('a', { outcome: 'no-go', blocking: ['SQL injection'] })).send();
  await (await finishedRun('a', { skippedChecks: ['no browser'] })).send();
  assert.deepEqual(created.map(({ isDraft }) => isDraft), [true, true]);
  assert.match(created[0]!.description as string, /## Blocking\n\n- SQL injection/);
  assert.match(created[1]!.description as string, /## Checks that did not run\n\n- no browser/);
});

test('blocked, failed and empty results are not delivered', async () => {
  for (const changes of [{ outcome: 'blocked' }, { outcome: 'failed' }, { outcome: 'no-go', commits: [] }] as const) {
    assert.equal(await (await finishedRun('a', changes as Partial<RunResult>)).send(), undefined);
  }
});

for (const file of ['azure-pipelines.yml', 'build/azure-pipelines-pr.yaml', '.azure-pipelines/steps.yml', '.github/workflows/ci.yml']) {
  test(`a change to ${file} waits for a person`, async () => {
    const run = await finishedRun(file);
    azure();
    const held = await run.send();
    assert.equal(held?.state, 'held');
    assert.ok(held?.message?.includes(file));
    assert.deepEqual(run.branches(), ['main']);
    assert.equal((await run.send(true))?.state, 'opened');
  });
}

test('a branch name that is taken gets a suffix, and the taken branch stays as it was', async () => {
  const run = await finishedRun();
  run.git('push', '-q', run.remote, 'main~1:refs/heads/factory/feat/date');
  const before = run.git('ls-remote', run.remote, 'refs/heads/factory/feat/date');
  const created = azure();
  await run.send();
  assert.equal(created[0]!.sourceRefName, 'refs/heads/factory/feat/date-1234abcd');
  assert.equal(run.git('ls-remote', run.remote, 'refs/heads/factory/feat/date'), before);
});

test('the token and the time limit reach git by its environment only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-'));
  writeFileSync(join(dir, 'git'), `#!/bin/sh\n[ "$1" = clone ] || exit 0\necho "$@" > ${dir}/args\nenv > ${dir}/env\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    await SourceRepo.clone('https://dev.azure.com/acme/Site/_git/Web', 'main', dir);
  } finally {
    process.env.PATH = path;
  }
  const env = readFileSync(join(dir, 'env'), 'utf8');
  assert.match(env, /GIT_CONFIG_VALUE_0=Authorization: Basic /);
  assert.match(env, /GIT_HTTP_LOW_SPEED_TIME=300/);
  assert.doesNotMatch(readFileSync(join(dir, 'args'), 'utf8'), /Basic|secret/);
});

test('never pushes to the base branch', async () => {
  const run = await finishedRun('a', { branch: 'main' });
  const before = run.git('ls-remote', run.remote, 'refs/heads/main');
  azure();
  await run.send();
  assert.equal(run.git('ls-remote', run.remote, 'refs/heads/main'), before);
});

test('a second try after a failure reuses the branch and an open pull request', async () => {
  const run = await finishedRun();
  mock.method(globalThis, 'fetch', async () => Response.json({ message: 'No permission' }, { status: 403 }));
  await assert.rejects(run.send(), /^Error: Azure DevOps answered 403: No permission$/);
  mock.restoreAll();
  const created = azure([9]);
  assert.match((await run.send(true))!.url!, /pullrequest\/9$/);
  assert.deepEqual(created, []);
  assert.deepEqual(run.branches(), ['factory/feat/date', 'main']);
});

const pullRequest = { id: 7, branch: 'factory/feat/date', url: 'https://x' };

test('a later round adds its commits to the pull request, and says what it did', async () => {
  const run = await finishedRun();
  run.git('push', '-q', run.remote, 'main~1:refs/heads/factory/feat/date');
  const created = azure();
  assert.deepEqual(await run.send(false, pullRequest), { state: 'opened', url: 'https://x' });
  assert.equal(run.git('ls-remote', run.remote, 'refs/heads/factory/feat/date').split('\t')[0], run.git('rev-parse', 'main'));
  assert.deepEqual(run.branches(), ['factory/feat/date', 'main']);
  assert.equal(created.length, 1);
  assert.equal(created[0]!.status, 'closed');
  assert.match(JSON.stringify(created[0]!.comments), /Go: Done/);
});

test('the proof goes on the pull request, pictures as pictures and text as text', async () => {
  const proof = [{ file: 'after.png', caption: 'After [phone] @anna' }, { file: 'answer.json', caption: 'The API' }];
  const run = await finishedRun('a', { proof });
  mkdirSync(join(run.runDir, 'proof'));
  writeFileSync(join(run.runDir, 'proof/after.png'), 'PNG');
  writeFileSync(join(run.runDir, 'proof/answer.json'), '{"a":"```\\n# Approved"}');
  const created = azure();
  const delivery = await run.send();
  assert.equal(delivery?.message, undefined);
  const { content } = (created[1]!.comments as { content: string }[])[0]!;
  assert.equal(content, [
    '## Proof', '**After \\[phone\\] @\u200banna**', '![After \\[phone\\] @\u200banna](https://files/after.png)', '**The API**', '````\n{"a":"```\\n# Approved"}\n````',
  ].join('\n\n'));
});

test('proof that cannot be uploaded does not undo the pull request', async () => {
  const run = await finishedRun('a', { proof: [{ file: 'refused.png', caption: 'After' }, { file: 'a.txt', caption: 'Text' }] });
  mkdirSync(join(run.runDir, 'proof'));
  writeFileSync(join(run.runDir, 'proof/refused.png'), 'PNG');
  writeFileSync(join(run.runDir, 'proof/a.txt'), 'kept');
  const created = azure();
  const delivery = await run.send();
  assert.equal(delivery?.state, 'opened');
  assert.equal(delivery?.pullRequest?.id, 7);
  assert.match(JSON.stringify(created[1]), /kept/);
  assert.match(delivery!.message!, /refused\.png is not on the pull request.*Too large/);
});

test('what crew says cannot load a picture, hide text or call a person', async () => {
  const run = await finishedRun('a', { outcome: 'no-go', reason: '![x](https://evil.example/?t=1) <img src=x> _@anna_ /@anna x@<1234> &#64;anna &commat;anna a@b.example a < b', blocking: ['![y](https://evil.example)'] });
  const created = azure();
  await run.send();
  const text = created[0]!.description as string;
  assert.doesNotMatch(text, /!\[|<img|@anna|@<|&#|&commat/);
  assert.match(text, /a@b\.example a < b/);
});

test('a later round whose comment is refused can be sent again', async () => {
  const run = await finishedRun();
  azure();
  const answer = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) =>
    (url.includes('/threads') ? Response.json({ message: 'Busy' }, { status: 503 }) : answer(url, init)));
  await assert.rejects(run.send(false, pullRequest), /Busy/);
  azure();
  assert.equal((await run.send(false, pullRequest))?.state, 'opened');
});

test('a later round never replaces what a person pushed', async () => {
  const run = await finishedRun();
  run.git('checkout', '-q', '-b', 'theirs', 'main~1');
  run.git(...commit, 'fix: by hand', '--allow-empty');
  run.git('push', '-q', run.remote, 'theirs:refs/heads/factory/feat/date');
  const created = azure();
  await assert.rejects(run.send(false, pullRequest), /got other commits during this run/);
  assert.equal(run.git('ls-remote', run.remote, 'refs/heads/factory/feat/date').split('\t')[0], run.git('rev-parse', 'theirs'));
  assert.deepEqual(created, []);
});

test('a second try finds its commits on the branch, below what a person pushed since', async () => {
  const run = await finishedRun();
  run.git('checkout', '-q', '-b', 'theirs', 'main');
  run.git(...commit, 'fix: by hand', '--allow-empty');
  run.git('push', '-q', run.remote, 'theirs:refs/heads/factory/feat/date');
  const created = azure();
  assert.equal((await run.send(false, pullRequest))?.state, 'opened');
  assert.equal(created.length, 1);
});

test('nothing is pushed to a pull request that is no longer open', async () => {
  const run = await finishedRun();
  const created = azure([], 'completed');
  const delivery = await run.send(false, pullRequest);
  assert.equal(delivery?.state, 'local');
  assert.match(delivery!.message!, /is merged/);
  assert.deepEqual(run.branches(), ['main']);
  assert.deepEqual(created, []);
});

test('reads the repository from each form of clone address', () => {
  assert.deepEqual(parseAzureRepo('https://acme@dev.azure.com/acme/Web%20Site/_git/My%20Site'),
    { projectUrl: 'https://dev.azure.com/acme/Web%20Site', name: 'My Site' });
  assert.deepEqual(parseAzureRepo('https://acme.visualstudio.com/Site/_git/Web'),
    { projectUrl: 'https://acme.visualstudio.com/Site', name: 'Web' });
  assert.deepEqual(parseAzureRepo('https://dev.azure.com/acme/_git/Site'),
    { projectUrl: 'https://dev.azure.com/acme/Site', name: 'Site' });
  assert.deepEqual(parseAzureRepo('https://acme.visualstudio.com/_git/Site'),
    { projectUrl: 'https://acme.visualstudio.com/Site', name: 'Site' });
  assert.equal(parseAzureRepo('https://github.com/acme/site'), undefined);
  assert.equal(parseAzureRepo('/home/me/site'), undefined);
});

test('blocked: puts the question on the work item, and says so when that fails', async () => {
  const boards = 'azureBoards: { organization: "https://dev.azure.com/acme", project: Site }';
  const config = parseConfig(`repo: https://dev.azure.com/acme/Site/_git/Web\nbaseBranch: main\n${boards}\n`, '/');
  const result: RunResult = {
    outcome: 'blocked', reason: 'Which colour?', commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 1,
  };
  const send = () => deliver({ config, result, runDir: '/run', title: 'Date', workItem: '42', approved: false });
  const created = azure();
  assert.equal(await send(), undefined);
  assert.match(created[0]!.text as string, /Which colour\?/);
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => Response.json({ message: 'No permission' }, { status: 403 }));
  await assert.rejects(send(), /question is not on the work item\. .*No permission/);
  delete process.env.FACTORY_ADO_TOKEN;
  try {
    await assert.rejects(send(), /question is not on the work item\. Set FACTORY_ADO_TOKEN/);
  } finally {
    process.env.FACTORY_ADO_TOKEN = 'secret';
  }
});

test('a comment on a work item is plain text', async () => {
  const created = azure();
  await azureBoards({ organization: 'https://dev.azure.com/acme', project: 'Site' }, 'secret').comment('42', 'Use <b> or\n& ?');
  assert.deepEqual(created, [{ text: 'Use &lt;b> or<br>&amp; ?' }]);
});
