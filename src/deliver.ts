import { addComment } from './azure-boards.ts';
import { openPullRequest, parseAzureRepo, type AzureRepo } from './azure-repos.ts';
import type { Config } from './config.ts';
import { SourceRepo } from './git.ts';
import type { RunResult } from './run.ts';

export interface Delivery {
  /** `held` waits for a person to look before anything is pushed. */
  state: 'sending' | 'opened' | 'held' | 'failed' | 'local';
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

/**
 * Opens a pull request with a finished run's commits, or puts a blocked run's question on its work
 * item. Undefined when there is nothing to show for it. Throws when it did not work.
 */
export async function deliver(input: DeliverInput, target = parseAzureRepo(input.config.repo)): Promise<Delivery | undefined> {
  const { result, config, workItem } = input;
  if (result.outcome === 'blocked' && workItem) await postQuestion(config, workItem, result.reason);
  if ((result.outcome !== 'go' && result.outcome !== 'no-go') || !result.branch || !result.commits.length) return undefined;
  if (!target) return { state: 'local', message: 'The repository has no HTTPS address in Azure Repos, so the commits stay in the run folder' };
  return push(input, result.branch, target);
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

  // Crew names the branch, and a name such as `release/1.0` can start a pipeline. The prefix stops that.
  const pushed = await source.push(config.repo, `factory/${branch}`, runDir.slice(-8));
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
async function postQuestion(config: Config, workItem: string, question: string): Promise<void> {
  const token = process.env.FACTORY_ADO_TOKEN;
  if (!config.azureBoards || !token) return;
  const text = `The factory needs an answer before it can go on:\n\n${question}\n\nAnswer it on the factory's site.`;
  await addComment(config.azureBoards, workItem, text, token).catch((error: Error) => {
    throw new Error(`The question is not on the work item. ${error.message}`);
  });
}
