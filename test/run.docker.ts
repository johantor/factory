// Runs the factory against real containers, with a stand-in for Claude. Needs Docker.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { loadConfig, parseConfig, type Config } from '../src/config.ts';
import { SourceRepo } from '../src/git.ts';
import { MAX_PARALLEL } from '../src/queue.ts';
import { check, run, type Continuation } from '../src/run.ts';

const site = new URL('./site/', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'factory-docker-'));
const repo = join(dir, 'repo');
// As many as the factory allows. Each run takes two of the about 30 networks that Docker has room for.
const concurrency = { concurrency: MAX_PARALLEL };

// A program on this computer that a run must not reach.
const host = createServer((_, response) => response.end('host')).listen(0, '0.0.0.0');
let hostPort = 0;

const docker = (...args: string[]) => promisify(execFile)('docker', args);

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });
}

function config(extra = ''): Config {
  return parseConfig(`
repo: ${repo}
baseBranch: main
dockerfile: ${site}Dockerfile
services:
  store:
    image: nginx:alpine
    prepare: printf prepared > /usr/share/nginx/html/index.html
env: { HOST_PORT: "${hostPort}" }
secrets: [FEED_TOKEN]
files:
  - { from: ${dir}/data.txt, to: seed/data.txt }
${extra}`, dir);
}

/** A service on another Node than the base image's, whose only page asks the database. */
function nodeRepo(): string {
  const path = join(dir, 'node-repo');
  git('clone', '-q', repo, path);
  writeFileSync(join(path, 'server.mjs'), `import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
createServer((_, response) => {
  const answer = execFileSync('psql', [process.env.DATABASE_URL, '-Atc', 'SELECT current_database()'], { encoding: 'utf8' });
  response.writeHead(answer === 'api\\n' && process.version.startsWith('v26.') ? 200 : 500).end(answer);
}).listen(3000);
`);
  execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qam', 'Ask the database']);
  return path;
}

async function runOnce(name: string, settings: Config, options: { continues?: Continuation; pullRequestBranch?: string; plan?: string; stopAt?: string; stopWhileCreating?: boolean } = {}) {
  const id = `factory-test-${name}-${process.pid}`;
  const runDir = join(dir, name);
  const { continues, pullRequestBranch, plan } = options;
  const stop = new AbortController();
  const log = (line: string) => void (options.stopAt && line.includes(options.stopAt) && stop.abort());
  const running = run({ id, config: settings, brief: `scenario:${name}`, runDir, plan, continues, pullRequestBranch, log, signal: stop.signal });
  if (options.stopWhileCreating) {
    // The first container comes right after this network.
    let ended = false;
    void running.finally(() => { ended = true; });
    while (!ended && !(await docker('network', 'ls', '-q', '--filter', `name=${id}-out`)).stdout) await sleep(20);
    stop.abort();
  }
  const result = await running;
  const left = execFileSync('docker', ['ps', '-aq', '--filter', `label=factory.run=${id}`], { encoding: 'utf8' })
    + execFileSync('docker', ['network', 'ls', '-q', '--filter', `label=factory.run=${id}`], { encoding: 'utf8' });
  assert.equal(left, '', 'containers or networks were left behind');
  return { result, runDir };
}

after(() => host.close());

before(async () => {
  if (!host.listening) await once(host, 'listening');
  hostPort = (host.address() as AddressInfo).port;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-token';
  process.env.FACTORY_ADO_TOKEN = 'must-stay-outside';
  process.env.FACTORY_GITHUB_TOKEN = 'must-stay-outside';
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.FEED_TOKEN = 'feed-token-1';
  mkdirSync(join(repo, '.claude'), { recursive: true });
  cpSync(`${site}crew.md`, join(repo, '.claude/crew.md'));
  cpSync(`${site}server.mjs`, join(repo, 'server.mjs'));
  writeFileSync(join(dir, 'data.txt'), 'seeded');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'Initial site');
});

test('runs', concurrency, async (t) => {
  await Promise.all([
    t.test('go: brings the commits, the plan and the result out, and keeps the rest in', async () => {
      const { result, runDir } = await runOnce('go', config('pages: [/]'));
      assert.equal(result.outcome, 'go', result.reason);
      assert.equal(result.reason, 'claude-token secret no-remote files service proxy-refused no-direct-route');
      assert.match(result.commits.join(), /^\w+ feat: show the date$/);
      assert.match(result.stat, /server\.mjs/);
      assert.deepEqual(result.refusedRequests, ['refused example.com:443']);
      assert.equal(result.usd, 0.25);
      assert.equal(readFileSync(join(runDir, 'plan-date.md'), 'utf8'), 'feature: date\n');
      assert.equal(JSON.parse(readFileSync(join(runDir, 'result.json'), 'utf8')).outcome, 'go');
      assert.equal(git('branch', '--format=%(refname:short)').trim(), 'main');
    }),
    t.test('proof: brings the listed files out, without secrets', async () => {
      const { result, runDir } = await runOnce('proof', config());
      assert.equal(result.outcome, 'go', result.reason);
      assert.deepEqual(result.proof, [{ file: 'after.png', caption: 'The date on a phone' }, { file: 'request.txt', caption: 'The API with ***' }]);
      assert.deepEqual(readdirSync(join(runDir, 'proof')), ['after.png', 'request.txt']);
      assert.equal(readFileSync(join(runDir, 'proof/request.txt'), 'utf8'), 'GET /api/news 200, token ***\n');
    }),
    t.test('blocked: reported without a branch, on the API key alone when the repo asks for it', async () => {
      const { result } = await runOnce('blocked', config('claudeLogin: api-key'));
      assert.match(result.reason, /^api-key secret no-remote/);
      assert.equal(result.outcome, 'blocked');
      assert.equal(result.branch, undefined);
    }),
    t.test('a question: the answered run goes on from the same branch and plan', async () => {
      const first = await runOnce('question', config());
      assert.equal(first.result.outcome, 'blocked');
      const continues = { fromRunDir: first.runDir, branch: first.result.branch, answers: [{ question: 'Which colour?', answer: 'blue' }] };
      const [{ result }, again] = await Promise.all([
        // The page changes a file that the branch changed too.
        runOnce('answered', config('pages: [/dirty]'), { continues }),
        runOnce('blocked-again', config(), { continues }),
      ]);
      // It names no branch, and the next run still needs the commits.
      assert.equal(again.result.outcome, 'blocked', again.result.reason);
      assert.equal(again.result.branch, 'feat/date');
      assert.equal(again.result.commits.length, 1);
      assert.equal(result.outcome, 'go', result.reason);
      assert.match(result.reason, /continued$/);
      assert.deepEqual(result.commits.map((line) => line.slice(line.indexOf(' ') + 1)), ['feat: blue', 'feat: show the date']);
    }),
    t.test('a round goes on from the pull request, also after a person pushed to it', async () => {
      const remote = join(dir, 'remote.git');
      git('clone', '-q', '--bare', repo, remote);
      const settings = { ...config(), repo: remote };
      const first = await runOnce('first-round', settings);
      assert.equal(first.result.outcome, 'go', first.result.reason);
      const clone = join(dir, 'by-hand');
      const hand = (...args: string[]) => execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args]);
      await new SourceRepo(first.runDir).push(remote, 'factory/feat/date', 'x');
      execFileSync('git', ['clone', '-q', '-b', 'factory/feat/date', remote, clone]);
      writeFileSync(join(clone, 'by-hand'), '');
      hand('add', '-A');
      hand('commit', '-qm', 'fix: by hand');
      hand('push', '-q');
      const round = (name: string, feedback: string) => runOnce(name, settings, {
        continues: { fromRunDir: first.runDir, branch: 'feat/date', answers: [], feedback: [feedback] }, pullRequestBranch: 'factory/feat/date',
      });
      const [{ result }, idle] = await Promise.all([round('round', 'Make it blue'), round('round-idle', 'Nothing to do')]);
      assert.equal(result.outcome, 'go', result.reason);
      assert.match(result.reason, /continued$/);
      assert.deepEqual(result.commits.map((line) => line.slice(line.indexOf(' ') + 1)), ['feat: blue'], 'only the new commits');
      assert.equal(idle.result.outcome, 'go', idle.result.reason);
      assert.deepEqual(idle.result.commits, []);

      // A round that stops with a question holds a commit that the pull request does not have.
      const asked = await round('round-question', 'Which colour?');
      assert.equal(asked.result.outcome, 'blocked', asked.result.reason);
      assert.equal(asked.result.commits.length, 1);
      const answer = async (name: string) => (await runOnce(name, settings, {
        continues: { fromRunDir: asked.runDir, branch: 'feat/date', answers: [{ question: 'Which?', answer: 'Blue' }], feedback: ['Which colour?'] },
        pullRequestBranch: 'factory/feat/date',
      })).result;
      assert.match((await answer('round-question-a')).reason, /asked before$/, 'its commit and its proof are still there');
      writeFileSync(join(clone, 'by-hand-2'), '');
      hand('add', '-A');
      hand('commit', '-qm', 'fix: by hand again');
      hand('push', '-q');
      assert.match((await answer('round-question-b')).reason, /theirs before$/, 'the pull request wins');
    }),
    t.test('finished work survives a problem with its proof, but not a stop', async () => {
      mkdirSync(join(dir, 'broken-proof'));
      writeFileSync(join(dir, 'broken-proof/proof'), 'in the way');
      const { result } = await runOnce('broken-proof', config());
      assert.equal(result.outcome, 'go', result.reason);
      assert.deepEqual(result.skippedChecks, ['The proof could not be collected']);
      const stopped = await runOnce('stuck-proof', config(), { stopAt: 'Collecting the proof' });
      assert.deepEqual([stopped.result.outcome, stopped.result.reason], ['failed', 'Stopped by the user']);
    }),
    t.test('a plan that a person sent is where crew looks for it', async () => {
      const { result, runDir } = await runOnce('plan', config(), { plan: 'feature: Show the date!\n\n- id: s1\n  status: pending' });
      assert.match(result.reason, /planned/);
      assert.match(readFileSync(join(runDir, 'plan-show-the-date.md'), 'utf8'), /id: s1/);
    }),
    t.test('the Node example runs as it is, with its database', async () => {
      const example = join(dir, 'node-example');
      cpSync(new URL('../examples/node/', import.meta.url).pathname, example, { recursive: true });
      cpSync(`${site}claude`, join(example, 'claude'));
      const [standIn, real] = [readFileSync(`${site}Dockerfile`, 'utf8').replace('FROM factory-base\n', ''), join(example, 'Dockerfile')];
      appendFileSync(real, standIn);
      const { result } = await runOnce('node', { ...loadConfig(example), repo: nodeRepo() });
      assert.equal(result.outcome, 'go', result.reason);
      assert.match(result.stat, /server\.mjs/);
    }),
    t.test('a question before the first commit names no branch', async () => {
      const { result } = await runOnce('early-question', config());
      assert.equal(result.outcome, 'blocked', result.reason);
      assert.equal(result.branch, undefined);
    }),
    t.test('a file that would land in a folder stops the run', async () => {
      const { result } = await runOnce('folder', { ...config(), files: [{ from: join(dir, 'data.txt'), to: '.claude/' }] });
      assert.match(result.reason, /"\.claude" is a folder in the repository/);
    }),
    t.test('a file for a folder outside the repository is copied', async () => {
      const { result } = await runOnce('outside', { ...config(), files: [{ from: join(dir, 'data.txt'), to: '/opt/' }] });
      assert.equal(result.outcome, 'go', result.reason);
      assert.doesNotMatch(result.reason, /LEAKED/);
    }),
    t.test('a listed file that git sees stops the run', async () => {
      const { result } = await runOnce('tracked', { ...config(), files: [{ from: join(dir, 'data.txt'), to: 'server.mjs' }] });
      assert.equal(result.outcome, 'failed');
      assert.match(result.reason, /Crew could commit a file.*\n.*server\.mjs/s);
    }),
    t.test('a crash of Claude is reported in its own words', async () => {
      const { result } = await runOnce('crash', config());
      assert.equal(result.reason, 'Claude ended without a result\nInvalid login');
    }),
    t.test('go without commits: failed', async () => {
      const { result } = await runOnce('no-commits', config());
      assert.equal(result.outcome, 'failed');
      assert.match(result.reason, /no new commits/);
    }),
    t.test('a page that fails stops the run before crew starts', async () => {
      const { result, runDir } = await runOnce('page', config('pages: [/, /broken]'));
      assert.equal(result.outcome, 'failed');
      assert.match(result.reason, /200 \/\n500 \/broken/);
      assert.equal(existsSync(join(runDir, 'events.jsonl')), false);
    }),
    t.test('the time limit ends the run and keeps the plan', async () => {
      const { result, runDir } = await runOnce('hang', config('limits: { minutes: 0.75 }'));
      assert.equal(result.outcome, 'failed');
      assert.match(result.reason, /0\.75 minute limit/);
      assert.ok(existsSync(join(runDir, 'plan-date.md')));
    }),
    t.test('a check does what comes before crew, and nothing else', async () => {
      const lines: string[] = [];
      const id = `factory-test-check-${process.pid}`;
      const checkOnce = (name: string, pages: string) => {
        mkdirSync(join(dir, name));
        return check({ id: `${id}-${name}`, config: config(`pages: [${pages}]`), runDir: join(dir, name), log: (line) => lines.push(line), signal: new AbortController().signal });
      };
      await checkOnce('check', '/');
      assert.match(lines.join('\n'), /200 \/\n/);
      assert.equal(existsSync(join(dir, 'check/events.jsonl')), false);
      await assert.rejects(checkOnce('check-broken', '/broken'), /500 \/broken/);
      assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', `name=${id}`], { encoding: 'utf8' }), '');
    }),
    t.test('a stop during the start leaves nothing behind', async () => {
      const { result } = await runOnce('stop', config(), { stopWhileCreating: true });
      assert.equal(result.reason, 'Stopped by the user');
    }),
  ]);
});
