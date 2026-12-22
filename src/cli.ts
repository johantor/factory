#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fetchBrief } from './azure-boards.ts';
import { CLAUDE_LOGINS, loadConfig, type Config } from './config.ts';
import { run, type RunResult } from './run.ts';

const USAGE = `usage: factory run <work item ID> --repo <folder with factory.yml>
       factory run --brief <file> --repo <folder with factory.yml>`;

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { repo: { type: 'string' }, brief: { type: 'string' } },
  });
  const [command, item, ...rest] = positionals;
  if (command !== 'run' || !values.repo || rest.length || Boolean(item) === Boolean(values.brief)) throw new Error(USAGE);
  if (item && !/^\d+$/.test(item)) throw new Error(`"${item}" is not a work item ID`);

  const config = loadConfig(values.repo);
  const login = CLAUDE_LOGINS[config.claudeLogin];
  if (!process.env[login]) {
    const source = config.claudeLogin === 'subscription' ? 'the token that `claude setup-token` prints' : 'your API key';
    throw new Error(`Set ${login} to ${source} (claudeLogin is ${config.claudeLogin})`);
  }
  const brief = values.brief ? readFileSync(values.brief, 'utf8') : await readWorkItem(config, item!);
  const id = `factory-${item ?? 'brief'}-${randomBytes(4).toString('hex')}`;
  const runDir = join(process.env.FACTORY_HOME ?? join(homedir(), '.factory'), 'runs', id);

  // The first Ctrl+C stops the run and cleans up; the second one ends the process.
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => stop.abort());

  const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
  log(`Run folder: ${runDir}`);
  const result = await run({ id, config, brief, runDir, log, signal: stop.signal });
  print(result, config);
  return result.outcome === 'go' ? 0 : 1;
}

function readWorkItem(config: Config, id: string): Promise<string> {
  const token = process.env.FACTORY_ADO_TOKEN;
  if (!config.azureBoards) throw new Error('factory.yml has no azureBoards; use --brief');
  if (!token) throw new Error('Set FACTORY_ADO_TOKEN to an Azure DevOps token that can read work items and code');
  return fetchBrief(config.azureBoards, id, token);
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
