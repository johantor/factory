#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAccessKey } from './access.ts';
import { codeHostOf } from './code-host.ts';
import { CLAUDE_LOGINS, loadConfig, type Config } from './config.ts';
import { deliver } from './deliver.ts';
import { Feed } from './feed.ts';
import { init } from './init.ts';
import { Queue } from './queue.ts';
import { check, run, type RunResult } from './run.ts';
import { requireDocker, Sandbox } from './sandbox.ts';
import { createSite } from './server.ts';
import { trackerOf } from './tracker.ts';
import { Worker, type DeliverItem, type ReadState, type RunItem } from './worker.ts';

const USAGE = `usage: factory init <https address of a repository> [--name <name>]
       factory check <name>
       factory start [--lan]
       factory run <work item ID> --repo <folder with factory.yml>
       factory run --brief <file> --repo <folder with factory.yml>`;

const HOME = process.env.FACTORY_HOME ?? join(homedir(), '.factory');
const REPOS = join(HOME, 'repos');
const PORT = Number(process.env.FACTORY_PORT ?? 4700);

const runDir = (runId: string) => join(HOME, 'runs', runId);

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { repo: { type: 'string' }, brief: { type: 'string' }, lan: { type: 'boolean', default: false }, name: { type: 'string' } },
  });
  const [command, item, ...rest] = positionals;
  const plain = item && !rest.length && !values.repo && !values.brief && !values.lan;
  if (command === 'init' && plain) return initRepo(item, values.name);
  if (values.name) throw new Error(USAGE);
  if (command === 'check' && plain) return checkRepo(item);
  if (command === 'start' && !item && !values.repo && !values.brief) return start(values.lan);
  const oneTask = Boolean(item) !== Boolean(values.brief);
  if (command !== 'run' || !values.repo || !oneTask || rest.length || values.lan) throw new Error(USAGE);
  if (item && !/^\d+$/.test(item)) throw new Error(`"${item}" is not a work item ID`);
  return runOnce(values.repo, item, values.brief);
}

/** Drafts the settings of a repository and tries them. */
async function initRepo(address: string, name: string | undefined): Promise<number> {
  // Before the clone, so that a stop during it still removes the clone.
  const signal = stopSignal();
  await requireDocker();
  const repo = await init(address, name, REPOS);
  console.log(`Drafted ${join(REPOS, repo)}. Now \`check ${repo}\`: the first one downloads images, so it can take a while.`);
  return checkRepo(repo, signal);
}

/** Starts a repository's containers and loads its pages as a run would, without Claude. */
async function checkRepo(repo: string, signal = stopSignal()): Promise<number> {
  const dir = join(REPOS, repo);
  if (!existsSync(join(dir, 'factory.yml'))) throw new Error(`There is no ${join(dir, 'factory.yml')}; \`init\` makes one`);
  const config = loadConfig(dir);
  checkLogin(config);
  await requireDocker();
  const scratch = mkdtempSync(join(tmpdir(), 'factory-check-'));
  try {
    await check({ id: `factory-check-${randomBytes(4).toString('hex')}`, config, runDir: scratch, log: (line) => console.log(line), signal });
    if (!config.pages.length) console.log('No page was loaded, since `pages` is empty.');
    console.log(`\n${repo} is ready. Its tests and what the tokens may write were not tried.`);
    return 0;
  } catch (error) {
    if (signal.aborted) throw error;
    console.error(`\n${error instanceof Error ? error.message : error}`);
    console.error(`\nThe check failed. Edit ${join(dir, 'factory.yml')} or the Dockerfile beside it, then run \`check ${repo}\`.`);
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The first Ctrl+C stops what runs and cleans up; the second one ends the process. */
function stopSignal(): AbortSignal {
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => stop.abort());
  return stop.signal;
}

/** Serves the site and works through the queue until it is told to stop. */
async function start(lan: boolean): Promise<number> {
  mkdirSync(REPOS, { recursive: true, mode: 0o700 });
  const key = loadAccessKey(join(HOME, 'access-key'));
  const queue = new Queue(join(HOME, 'queue.json'));
  const worker = new Worker(queue, runItem, deliverItem, readState);
  const repos = () => readdirSync(REPOS).filter((name) => existsSync(join(REPOS, name, 'factory.yml'))).sort();
  const load = (repo: string) => loadConfig(join(REPOS, repo));
  const stopFeed = new AbortController();
  const feed = new Feed({ queue, repos, load, added: () => worker.wake(), stop: stopFeed.signal });
  const site = createSite({
    key,
    queue,
    worker,
    feed,
    runDir,
    repos,
    readBrief: (repo, workItem) => readWorkItem(load(repo), workItem),
  });

  // The port is also the lock: a second factory fails here, before it touches the first one's run.
  await new Promise<void>((resolve, reject) => {
    site.once('error', reject);
    site.listen(PORT, lan ? '0.0.0.0' : '127.0.0.1', resolve);
  });
  console.log('Open the factory with one of these links. Each one logs a browser in, so keep them private.');
  for (const host of ['localhost', ...(lan ? lanAddresses() : [])]) console.log(`  http://${host}:${PORT}/?key=${key}`);

  // A run that is still marked as running was cut off by a crash or a power cut.
  for (const item of queue.items.filter((candidate) => candidate.status === 'running')) {
    console.log(`"${item.title}" was cut off; it goes back in the queue`);
    await new Sandbox(item.runId!).remove();
    queue.interrupted(item.id);
  }
  worker.wake();
  const feeding = feed.run();

  await new Promise<void>((resolve) => {
    for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => resolve());
  });
  console.log('Stopping; an unfinished run goes back in the queue');
  site.close();
  site.closeAllConnections();
  stopFeed.abort();
  await Promise.all([worker.close(), feeding]);
  return 0;
}

const runItem: RunItem = (item, signal) => {
  const config = loadConfig(join(REPOS, item.repo));
  checkLogin(config);
  console.log(`Running "${item.title}" in ${runDir(item.runId!)}`);
  const continues = item.continues && { ...item.continues, fromRunDir: runDir(item.continues.runId) };
  return run({ id: item.runId!, config, brief: item.brief, plan: item.plan, runDir: runDir(item.runId!), continues, pullRequestBranch: item.pullRequest?.branch, log: () => {}, signal });
};

const deliverItem: DeliverItem = async (item, result, approved) => {
  const { repo, runId, title, workItem, pullRequest } = item;
  return deliver({ config: loadConfig(join(REPOS, repo)), result, runDir: runDir(runId!), title, workItem, pullRequest, approved });
};

const readState: ReadState = async ({ repo, pullRequest }) => {
  const host = codeHostOf(loadConfig(join(REPOS, repo)));
  if (!host) throw new Error('factory.yml names another repository now, so this pull request is out of reach');
  return host.state(pullRequest!.id);
};

function lanAddresses(): string[] {
  return Object.entries(networkInterfaces())
    .filter(([name]) => !/^(docker|br-|veth)/.test(name))
    .flatMap(([, addresses]) => addresses ?? [])
    .filter((address) => address.family === 'IPv4' && !address.internal)
    .map((address) => address.address);
}

async function runOnce(repo: string, item: string | undefined, briefFile: string | undefined): Promise<number> {
  const config = loadConfig(repo);
  checkLogin(config);
  const brief = briefFile ? readFileSync(briefFile, 'utf8') : await readWorkItem(config, item!);
  const id = `factory-${item ?? 'task'}-${randomBytes(4).toString('hex')}`;

  console.log(`Run folder: ${runDir(id)}`);
  const result = await run({ id, config, brief, runDir: runDir(id), log: (line) => console.log(line), signal: stopSignal() });
  print(result, config);
  return result.outcome === 'go' ? 0 : 1;
}

function checkLogin({ claudeLogin }: Config): void {
  const name = CLAUDE_LOGINS[claudeLogin];
  if (process.env[name]) return;
  const source = claudeLogin === 'subscription' ? 'the token that `claude setup-token` prints' : 'your API key';
  throw new Error(`Set ${name} to ${source} (claudeLogin is ${claudeLogin})`);
}

async function readWorkItem(config: Config, id: string): Promise<string> {
  const tracker = trackerOf(config);
  if (!tracker) throw new Error('factory.yml has neither azureBoards nor githubIssues, so there are no work items to read');
  return (await tracker.read(id)).brief;
}

function print(result: RunResult, config: Config): void {
  const section = (title: string, lines: string[]) => {
    if (lines.length) console.log(`\n${title}\n${lines.map((line) => `  ${line}`).join('\n')}`);
  };
  console.log(`\n${result.outcome.toUpperCase()}: ${result.reason}`);
  section(`Commits on ${result.branch}`, result.commits);
  section('Changed files', result.stat.split('\n').filter(Boolean));
  section('Blocking', result.blocking);
  section('Checks that did not run', result.skippedChecks);
  section('Network requests that did not get out', result.refusedRequests);
  const usd = result.usd === undefined ? 'usage unknown' : `$${result.usd.toFixed(2)} at API prices`;
  console.log(`\n${result.minutes} min, ${usd}, ${config.claudeLogin === 'subscription' ? 'on your Claude subscription' : 'billed to your API key'}`);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  },
);
