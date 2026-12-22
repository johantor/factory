import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDE_LOGINS, type Config } from './config.ts';
import { SourceRepo } from './git.ts';
import { readSession, RESULT_SCHEMA, type CrewResult } from './outcome.ts';
import { buildPrompt } from './prompt.ts';
import { Sandbox } from './sandbox.ts';

export interface RunResult {
  outcome: CrewResult['outcome'] | 'failed';
  reason: string;
  branch?: string;
  commits: string[];
  stat: string;
  blocking: string[];
  skippedChecks: string[];
  refusedRequests: string[];
  minutes: number;
  /** What the usage costs at API prices, as Claude Code estimates it. */
  usd?: number;
}

export interface RunInput {
  id: string;
  config: Config;
  brief: string;
  runDir: string;
  log: (line: string) => void;
  /** Aborted when the user stops the run. */
  signal: AbortSignal;
}

const PLAN_REFRESH_MS = 10_000;
const TOOLS = [
  'Agent', 'Skill', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'TodoWrite', 'ToolSearch', 'SendMessage',
  'Bash', 'mcp__playwright',
];

/** Takes one work item through crew in a container. Everything worth keeping ends up in `runDir`. */
export async function run(options: RunInput): Promise<RunResult> {
  const { id, config, runDir } = options;
  const started = Date.now();
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(runDir, 'brief.md'), options.brief);
  const log = (line: string) => {
    const stamped = `${new Date().toISOString().slice(11, 19)} ${line}`;
    appendFileSync(join(runDir, 'run.log'), `${stamped}\n`);
    options.log(stamped);
  };
  const input = { ...options, log };

  const timeLimit = AbortSignal.timeout(config.limits.minutes * 60_000);
  const sandbox = new Sandbox(id, AbortSignal.any([input.signal, timeLimit]));
  const result: RunResult = {
    outcome: 'failed', reason: '', commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 0,
  };
  try {
    await runInSandbox(input, sandbox, result);
  } catch (error) {
    result.outcome = 'failed';
    if (input.signal.aborted) result.reason = 'Stopped by the user';
    else if (timeLimit.aborted) result.reason = `Stopped at the ${config.limits.minutes} minute limit`;
    else result.reason = error instanceof Error ? error.message : String(error);
  } finally {
    result.refusedRequests = await sandbox.refusedRequests();
    log('Removing the containers');
    await sandbox.remove();
    result.minutes = Math.round((Date.now() - started) / 6000) / 10;
    writeFileSync(join(runDir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  }
  return result;
}

async function runInSandbox(input: RunInput, sandbox: Sandbox, result: RunResult): Promise<void> {
  const { config, runDir, log } = input;

  log(`Cloning ${config.baseBranch}`);
  const source = await SourceRepo.clone(config.repo, config.baseBranch, runDir);
  const base = await source.head(config.baseBranch);
  const bundle = join(runDir, 'source.bundle');
  await source.createBundle(bundle, config.baseBranch);

  log('Building the image');
  await sandbox.build(config);
  log('Starting the containers');
  await sandbox.start(config);
  await checkOut(sandbox, bundle, config);

  if (config.pages.length) {
    log(`Checking ${config.pages.length} page(s) before crew starts`);
    log(await sandbox.mustAgent(['bash', '/opt/factory/check-pages.sh', ...config.pages]));
  }

  log('Running crew');
  const session = await runCrew(input, sandbox);
  result.usd = session.usd;
  if (!session.crew) throw new Error(session.error);
  const { outcome, branch, reason, blocking, skippedChecks } = session.crew;
  Object.assign(result, { reason, blocking, skippedChecks });

  if (branch) {
    log(`Collecting the commits on ${branch}`);
    result.branch = branch;
    const file = join(runDir, 'result.bundle');
    if (await exportCommits(sandbox, base, branch, file)) Object.assign(result, await source.importBundle(file, base));
  }
  // Crew's word is not enough: a `go` has to come with commits.
  if (outcome === 'go' && result.commits.length === 0) throw new Error('Crew reported go, but there are no new commits');
  result.outcome = outcome;
}

async function checkOut(sandbox: Sandbox, bundle: string, config: Config): Promise<void> {
  await sandbox.copyToAgent([{ from: bundle, to: '/tmp/source.bundle' }]);
  await sandbox.mustAgent(['git', 'clone', '--quiet', '--branch', config.baseBranch, '/tmp/source.bundle', '/work']);
  await sandbox.mustAgent(['git', 'remote', 'remove', 'origin']);
  await sandbox.mustAgent(['git', 'config', '--global', 'user.name', 'factory']);
  await sandbox.mustAgent(['git', 'config', '--global', 'user.email', 'factory@localhost']);
  if ((await sandbox.agent(['test', '-f', '.claude/crew.md'])).code !== 0) {
    throw new Error(`${config.baseBranch} has no .claude/crew.md; run /crew:init in the repository and commit it`);
  }
  await sandbox.copyToAgent(config.files);
}

async function runCrew(input: RunInput, sandbox: Sandbox) {
  const { id, config, runDir } = input;
  const events = join(runDir, 'events.jsonl');
  // Without the signal: after a stop or at the time limit, the plan is what is left to look at.
  const outside = new Sandbox(id);
  let saving = Promise.resolve();
  const refresh = setInterval(() => {
    saving = saving.then(() => savePlans(outside, runDir)).catch(() => {});
  }, PLAN_REFRESH_MS);
  try {
    const claude = await sandbox.agent(claudeCommand(config), {
      input: buildPrompt(input.brief, config.baseBranch),
      // Never both: Claude Code would pick the API key, which is billed per token.
      passEnv: [CLAUDE_LOGINS[config.claudeLogin]],
      stdoutFile: events,
    });
    writeFileSync(join(runDir, 'claude.err'), claude.stderr);
  } finally {
    clearInterval(refresh);
    await saving;
    await savePlans(outside, runDir);
  }
  return readSession(events);
}

function claudeCommand(config: Config): string[] {
  return [
    // A headless session otherwise waits 10 minutes at most for background workers.
    'env', 'CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0',
    'claude', '--print', '--agent', 'crew:lead', '--plugin-dir', '/opt/crew/plugin',
    '--permission-mode', 'acceptEdits', '--allowedTools', TOOLS.join(','),
    '--mcp-config', '/opt/factory/mcp.json', '--strict-mcp-config',
    '--max-budget-usd', String(config.limits.usd),
    '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(RESULT_SCHEMA),
  ];
}

/** Writes the branch's new commits to a bundle. False when there are none. */
async function exportCommits(sandbox: Sandbox, base: string, branch: string, file: string): Promise<boolean> {
  const head = await sandbox.mustAgent(['git', 'rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}`]);
  if ((await sandbox.mustAgent(['git', 'rev-list', '--count', `${base}..${head}`])) === '0') return false;
  // A fixed name, so the branch name, which the agent chose, never becomes a ref on this computer.
  await sandbox.mustAgent(['git', 'update-ref', 'refs/factory/result', head]);
  const command = ['git', 'bundle', 'create', '--quiet', '-', 'refs/factory/result', `^${base}`];
  const created = await sandbox.agent(command, { stdoutFile: file });
  if (created.code !== 0) throw new Error(`The commits could not be exported\n${created.stderr}`);
  return true;
}

/** Copies crew's plan files out one by one, so nothing the agent made is unpacked on this computer. */
async function savePlans(sandbox: Sandbox, runDir: string): Promise<void> {
  const find = `dir="$(sed -n 's/^planDirectory:[[:space:]]*//p' .claude/crew.md | head -n 1 | tr -d '\\r')"
case "$dir" in ''|unset|none) dir=.crew/plans ;; esac
find "$dir" -maxdepth 1 -type f -name 'plan-*.md'`;
  const found = await sandbox.agent(['bash', '-c', find]);
  for (const path of found.stdout.split('\n').filter(Boolean)) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (/^plan-[\w.-]+\.md$/.test(name)) await sandbox.agent(['cat', '--', path], { stdoutFile: join(runDir, name) });
  }
}
