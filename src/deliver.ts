import { addComment } from './azure-boards.ts';
import { openPullRequest, parseAzureRepo, type AzureRepo } from './azure-repos.ts';
import type { Config } from './config.ts';
import { SourceRepo } from './git.ts';
import type { RunResult } from './run.ts';

export interface Delivery {
  /** `held` waits for a person to look before anything is pushed. */
  state: 'opened' | 'held' | 'failed' | 'local';
  message?: string;
  url?: string;
  draft?: boolean;
}

export interface DeliverInput {
  config: Config;
  result: RunResult;
  runDir: string;
  title: string;
  workItem?: string;
  /** A person looked at a held result and wants it pushed. */
  approved: boolean;
}

// A push can start a pipeline, and a pipeline can read secrets that the run could not.
const PIPELINE_FILES = /(^|\/)(azure-pipelines[^/]*\.ya?ml$|\.azure-?pipelines\/|\.azuredevops\/|\.github\/workflows\/)/i;

/** Pushes the commits of a finished run and opens a pull request. Undefined when there is nothing to deliver. */
export async function deliver(input: DeliverInput, target = parseAzureRepo(input.config.repo)): Promise<Delivery | undefined> {
  const { result } = input;
  if ((result.outcome !== 'go' && result.outcome !== 'no-go') || !result.branch || !result.commits.length) return undefined;
  if (!target) return { state: 'local', message: 'The repository is not in Azure Repos, so the commits stay in the run folder' };
  try {
    return await push(input, result.branch, target);
  } catch (error) {
    return { state: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

async function push(input: DeliverInput, branch: string, target: AzureRepo): Promise<Delivery> {
  const { config, result, runDir, title, workItem } = input;
  const token = process.env.FACTORY_ADO_TOKEN;
  if (!token) throw new Error('Set FACTORY_ADO_TOKEN to push and open the pull request');
  const source = new SourceRepo(runDir);

  if (!input.approved) {
    const files = await source.changedFiles(await source.head(config.baseBranch));
    const pipelines = files.filter((file) => PIPELINE_FILES.test(file));
    if (pipelines.length) {
      return { state: 'held', message: `Look before you push: this changes what a pipeline runs (${pipelines.join(', ')})` };
    }
  }

  const suffix = runDir.slice(-8);
  // Crew names the branch. The base branch exists, so `push` would refuse it; this says why.
  if (branch === config.baseBranch) throw new Error(`Crew committed on ${branch}, the base branch`);
  const pushed = await source.push(config.repo, branch, suffix);
  const draft = result.outcome !== 'go' || result.skippedChecks.length > 0;
  const url = await openPullRequest(target, {
    branch: pushed, baseBranch: config.baseBranch, title, description: describe(result), draft, workItem,
  }, token);
  return { state: 'opened', url, draft };
}

function describe(result: RunResult): string {
  const list = (title: string, lines: string[]) => (lines.length ? [`## ${title}`, lines.map((line) => `- ${line}`).join('\n')] : []);
  return [
    result.reason,
    ...list('Blocking', result.blocking),
    ...list('Checks that did not run', result.skippedChecks),
    ...list('Commits', result.commits),
    'Made by the factory with crew. A person has not reviewed it yet.',
  ].join('\n\n');
}

/** Puts a blocked run's question on its work item. */
export async function postQuestion(config: Config, workItem: string, question: string): Promise<void> {
  const token = process.env.FACTORY_ADO_TOKEN;
  if (!config.azureBoards || !token) return;
  await addComment(config.azureBoards, workItem, `The factory needs an answer before it can go on:\n\n${question}\n\nAnswer it on the factory's site.`, token);
}
