import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { CLAUDE_LOGINS, type Config } from './config.ts';
import { SourceRepo } from './git.ts';
import { readSession, RESULT_SCHEMA, type CrewResult } from './outcome.ts';
import { buildPrompt } from './prompt.ts';
import { collectProof, PROOF_DIR, type Proof } from './proof.ts';
import { Sandbox } from './sandbox.ts';

export interface RunResult {
  outcome: CrewResult['outcome'] | 'failed';
  reason: string;
  branch?: string;
  commits: string[];
  stat: string;
  blocking: string[];
  skippedChecks: string[];
  /** Files in the run folder's `proof` that show the work. */
  proof?: Proof[];
  refusedRequests: string[];
  minutes: number;
  /** What the usage costs at API prices, as Claude Code estimates it. */
  usd?: number;
}

/** An earlier run to go on from, and what a person or a build said since. */
export interface Continuation {
  fromRunDir: string;
  branch?: string;
  answers: Answer[];
  /** Failed builds and review comments on the pull request. */
  feedback?: string[];
}

export interface Answer {
  question: string;
  answer: string;
}

export interface RunInput {
  id: string;
  config: Config;
  brief: string;
  runDir: string;
  /** A plan that a person made with crew. Not used when the run continues another one, which has it already. */
  plan?: string;
  continues?: Continuation;
  /** The branch of the pull request that an earlier round opened. */
  pullRequestBranch?: string;
  log: (line: string) => void;
  /** Aborted when the user stops the run. */
  signal: AbortSignal;
}

const PLAN_FILE = /^plan-[\w.-]+\.md$/;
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

  const { signal, explain } = limited(input.signal, config.limits.minutes);
  const sandbox = new Sandbox(id, signal);
  const result: RunResult = {
    outcome: 'failed', reason: '', commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 0,
  };
  try {
    await runInSandbox(input, sandbox, result);
  } catch (error) {
    result.outcome = 'failed';
    result.reason = explain(error);
  } finally {
    result.refusedRequests = await sandbox.refusedRequests();
    log('Removing the containers');
    await sandbox.remove();
    result.minutes = Math.round((Date.now() - started) / 6000) / 10;
    writeFileSync(join(runDir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  }
  return result;
}

/** Ends at a stop or at the time limit, and says afterwards which of them caused an error. */
function limited(stop: AbortSignal, minutes: number): { signal: AbortSignal; explain: (error: unknown) => string } {
  const timeLimit = AbortSignal.timeout(minutes * 60_000);
  const explain = (error: unknown) => {
    if (stop.aborted) return 'Stopped by the user';
    if (timeLimit.aborted) return `Stopped at the ${minutes} minute limit`;
    return error instanceof Error ? error.message : String(error);
  };
  return { signal: AbortSignal.any([stop, timeLimit]), explain };
}

async function runInSandbox(input: RunInput, sandbox: Sandbox, result: RunResult): Promise<void> {
  const { config, runDir, log } = input;

  const { source, start } = await prepare(input, sandbox);
  await sandbox.mustAgent(['mkdir', '-p', PROOF_DIR]);
  // After the page check: the branch can hold work that is half done.
  let plan: string | undefined;
  if (!input.continues && input.plan) plan = await placePlan(sandbox, input.plan, runDir);
  if (input.continues) await restore(sandbox, input.continues, input.pullRequestBranch !== undefined);

  log('Running crew');
  const session = await runCrew(input, sandbox, plan);
  result.usd = session.usd;
  if (!session.crew) throw new Error(session.error);
  const { outcome, reason, blocking, skippedChecks } = session.crew;
  // A run that stops early may not name the branch it went on with, and the next one needs its commits.
  const branch = session.crew.branch ?? input.continues?.branch;
  Object.assign(result, { reason, blocking, skippedChecks });

  if (branch) {
    log(`Collecting the commits on ${branch}`);
    const file = join(runDir, 'result.bundle');
    // Named only with its commits: a run that continues this one looks for both.
    if (await exportCommits(sandbox, start, branch, file)) {
      Object.assign(result, { branch, ...(await source.importBundle(file)) });
    }
  }
  // The pull request holds its commits, so a later round can end without new ones.
  if (input.pullRequestBranch) result.branch = branch;
  // Crew's word is not enough: otherwise a `go` has to come with commits.
  else if (outcome === 'go' && result.commits.length === 0) throw new Error('Crew reported go, but there are no new commits');
  // After the commits: finished work must not be lost to a problem with its proof.
  if (session.crew.proof.length) {
    log('Collecting the proof');
    const secrets = [CLAUDE_LOGINS[config.claudeLogin], ...config.secrets].map((name) => process.env[name] ?? '');
    result.proof = await collectProof(sandbox, session.crew.proof, runDir, secrets, log).catch((error: Error) => {
      input.signal.throwIfAborted();
      // The pull request can be public, and the message can name a folder on this computer.
      log(`The proof could not be collected: ${error.message}`);
      result.skippedChecks.push('The proof could not be collected');
      return undefined;
    });
  }
  result.outcome = outcome;
}

/** Everything before crew starts: the clone, the image, the services, the checkout and the pages. */
async function prepare(input: Pick<RunInput, 'config' | 'runDir' | 'log' | 'pullRequestBranch'>, sandbox: Sandbox) {
  const { config, runDir, log } = input;
  log(`Cloning ${config.baseBranch}`);
  const source = await SourceRepo.clone(config.repo, config.baseBranch, runDir, input.pullRequestBranch);
  const start = await source.start();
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
  return { source, start };
}

/** Does what a run does before crew starts, and throws when that fails. It costs no Claude usage. */
export async function check(input: Pick<RunInput, 'id' | 'config' | 'runDir' | 'log' | 'signal'>): Promise<void> {
  const { id, config, log } = input;
  const { signal, explain } = limited(input.signal, config.limits.minutes);
  const sandbox = new Sandbox(id, signal);
  try {
    await prepare(input, sandbox);
  } catch (error) {
    throw new Error(explain(error));
  } finally {
    for (const line of await sandbox.refusedRequests()) log(`Network: ${line}`);
    log('Removing the containers');
    await sandbox.remove();
  }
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
  const inCheckout = config.files.map(({ to }) => posix.relative('/work', posix.resolve('/work', to))).filter((path) => !path.startsWith('../'));
  for (const path of inCheckout) {
    // Docker would put the file inside the folder, and git would then ignore all of the folder.
    const folder = (await sandbox.agent(['test', '-d', `/work/${path}`])).code === 0;
    if (folder) throw new Error(`files: "${path || '.'}" is a folder in the repository; give the full path of the file`);
  }
  await sandbox.copyToAgent(config.files);
  await keepOutOfGit(sandbox, inCheckout);
}

/** Such files can hold keys, so crew must not be able to commit them by accident. */
async function keepOutOfGit(sandbox: Sandbox, paths: string[]): Promise<void> {
  if (!paths.length) return;
  const lines = paths.map((path) => `/${path.replace(/[\\*?[\]]/g, '\\$&')}\n`).join('');
  await sandbox.agent(['tee', '-a', '.git/info/exclude'], { input: lines });
  // Git ignores the list for a file it tracks, and for one that a .gitignore takes back in.
  const seen = await sandbox.mustAgent(['git', '--literal-pathspecs', 'status', '--porcelain', '--', ...paths]);
  if (seen) throw new Error(`Crew could commit a file that factory.yml lists under files. Take it out of git and ignore it:\n${seen}`);
}

/** Puts a plan where crew keeps its own, and returns its path. The site shows its steps from the run folder. */
async function placePlan(sandbox: Sandbox, plan: string, runDir: string): Promise<string> {
  const feature = /^[\s\-*#>`]*feature[*`]*:[\s*`]*([^`*\n]*)/m.exec(plan)?.[1] ?? '';
  const name = `plan-${feature.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'sent'}.md`;
  writeFileSync(join(runDir, name), `${plan}\n`);
  const path = posix.join(await planDirectory(sandbox), name);
  await sandbox.copyToAgent([{ from: join(runDir, name), to: path }]);
  return path;
}

/** Brings back the branch, the plan and the proof of the run that this one continues. */
async function restore(sandbox: Sandbox, { fromRunDir, branch }: Continuation, hasPullRequest: boolean): Promise<void> {
  const bundle = join(fromRunDir, 'result.bundle');
  const heads: string[] = [];
  if (hasPullRequest) {
    await sandbox.mustAgent(['git', 'fetch', '--quiet', '/tmp/source.bundle', 'refs/factory/start']);
    heads.push(await sandbox.mustAgent(['git', 'rev-parse', 'FETCH_HEAD']));
  }
  if (branch && existsSync(bundle)) {
    await sandbox.copyToAgent([{ from: bundle, to: '/tmp/result.bundle' }]);
    // Its first commit can be missing when a person rewrote the pull request's branch.
    const fetched = await sandbox.agent(['git', 'fetch', '--quiet', '/tmp/result.bundle', 'refs/factory/result']);
    if (fetched.code === 0) heads.push(await sandbox.mustAgent(['git', 'rev-parse', 'FETCH_HEAD']));
    else if (!hasPullRequest) throw new Error(`The earlier commits could not be read\n${fetched.stderr}`);
  }
  // The earlier run can be ahead of the pull request, when it stopped with a question, or behind it,
  // when a person pushed. A push has to build on the pull request, so that one wins.
  const [first, second] = heads;
  const ahead = first && second && (await sandbox.agent(['git', 'merge-base', '--is-ancestor', first, second])).code === 0;
  const head = ahead ? second : first;
  if (branch && head) {
    // Forced, since the site that the page check started can have changed files.
    await sandbox.mustAgent(['git', 'checkout', '--quiet', '--force', '-B', branch, head, '--']);
  }
  const plans = existsSync(fromRunDir) ? readdirSync(fromRunDir).filter((name) => PLAN_FILE.test(name)) : [];
  const dir = await planDirectory(sandbox);
  await sandbox.copyToAgent(plans.map((name) => ({ from: join(fromRunDir, name), to: posix.join(dir, name) })));
  // A picture from before the change cannot be taken again.
  const proof = join(fromRunDir, 'proof');
  if (existsSync(proof)) await sandbox.copyToAgent(readdirSync(proof).map((name) => ({ from: join(proof, name), to: PROOF_DIR })));
}

async function runCrew(input: RunInput, sandbox: Sandbox, plan?: string) {
  const { id, config, runDir } = input;
  const events = join(runDir, 'events.jsonl');
  // Without the signal: after a stop or at the time limit, the plan is what is left to look at.
  const outside = new Sandbox(id);
  let saving = Promise.resolve();
  const refresh = setInterval(() => {
    saving = saving.then(() => savePlans(outside, runDir)).catch(() => {});
  }, PLAN_REFRESH_MS);
  let stderr = '';
  try {
    const claude = await sandbox.agent(claudeCommand(config), {
      input: buildPrompt(input.brief, config.baseBranch, input.continues, plan),
      // Never both: Claude Code would pick the API key, which is billed per token.
      passEnv: [CLAUDE_LOGINS[config.claudeLogin]],
      stdoutFile: events,
    });
    stderr = claude.stderr.trim();
    writeFileSync(join(runDir, 'claude.err'), stderr);
  } finally {
    clearInterval(refresh);
    await saving;
    await savePlans(outside, runDir);
  }
  const session = readSession(events);
  if (session.error && stderr) session.error += `\n${stderr.slice(-1000)}`;
  return session;
}

function claudeCommand(config: Config): string[] {
  return [
    // A headless session otherwise waits 10 minutes at most for background workers.
    'env', 'CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0',
    'claude', '--print', '--agent', 'crew:lead', '--plugin-dir', '/opt/crew/plugin',
    '--add-dir', PROOF_DIR, '--permission-mode', 'acceptEdits', '--allowedTools', TOOLS.join(','),
    '--mcp-config', '/opt/factory/mcp.json', '--strict-mcp-config',
    '--max-budget-usd', String(config.limits.usd),
    '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(RESULT_SCHEMA),
  ];
}

/** Writes the branch's new commits to a bundle. False when there are none. */
async function exportCommits(sandbox: Sandbox, start: string, branch: string, file: string): Promise<boolean> {
  const head = await sandbox.mustAgent(['git', 'rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}`]);
  if ((await sandbox.mustAgent(['git', 'rev-list', '--count', `${start}..${head}`])) === '0') return false;
  // A fixed name, so the branch name, which the agent chose, never becomes a ref on this computer.
  await sandbox.mustAgent(['git', 'update-ref', 'refs/factory/result', head]);
  const command = ['git', 'bundle', 'create', '--quiet', '-', 'refs/factory/result', `^${start}`];
  const created = await sandbox.agent(command, { stdoutFile: file });
  if (created.code !== 0) throw new Error(`The commits could not be exported\n${created.stderr}`);
  return true;
}

/** Copies crew's plan files out one by one, so nothing the agent made is unpacked on this computer. */
async function savePlans(sandbox: Sandbox, runDir: string): Promise<void> {
  const dir = await planDirectory(sandbox);
  const found = await sandbox.agent(['find', dir, '-maxdepth', '1', '-type', 'f', '-name', 'plan-*.md']);
  for (const path of found.stdout.split('\n').filter(Boolean)) {
    const name = posix.basename(path);
    if (PLAN_FILE.test(name)) await sandbox.agent(['cat', '--', path], { stdoutFile: join(runDir, name) });
  }
}

/** Where crew keeps its plans: the `planDirectory` slot, or crew's own default. */
async function planDirectory(sandbox: Sandbox): Promise<string> {
  const { stdout } = await sandbox.agent(['sed', '-n', 's/^planDirectory:[[:space:]]*//p', '.claude/crew.md']);
  const dir = stdout.split('\n')[0]?.trim() ?? '';
  return posix.resolve('/work', ['', 'unset', 'none'].includes(dir) ? '.crew/plans' : dir);
}
