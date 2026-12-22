import { codeHostOf, type CodeHost } from './code-host.ts';
import type { Config } from './config.ts';
import { SourceRepo } from './git.ts';
import type { RunResult } from './run.ts';
import { trackerOf } from './tracker.ts';

export interface Delivery {
  /** `held` waits for a person to look before anything is pushed. */
  state: 'sending' | 'opened' | 'held' | 'failed' | 'local';
  message?: string;
  url?: string;
  draft?: boolean;
  pullRequest?: OpenedPullRequest;
}

export interface OpenedPullRequest {
  id: number;
  branch: string;
}

export interface DeliverInput {
  config: Config;
  result: RunResult;
  runDir: string;
  title: string;
  workItem?: string;
  /** The pull request that an earlier round opened. */
  pullRequest?: OpenedPullRequest & { url: string };
  /** A person looked at a held result and wants it pushed. */
  approved: boolean;
}

// A push can start a pipeline, and a pipeline can read secrets that the run could not.
const PIPELINE_FILES = /(^|\/)(azure-pipelines[^/]*\.ya?ml$|\.azure-?pipelines\/|\.azuredevops\/|\.github\/workflows\/)/i;

/**
 * Opens a pull request with a finished run's commits, or puts a blocked run's question on its work
 * item. Undefined when there is nothing to show for it. Throws when it did not work.
 */
export async function deliver(input: DeliverInput, given?: CodeHost): Promise<Delivery | undefined> {
  const { result, config, workItem, pullRequest } = input;
  if (result.outcome === 'blocked' && workItem) await postQuestion(config, workItem, result.reason);
  if (result.outcome !== 'go' && result.outcome !== 'no-go') return undefined;
  if (!pullRequest && !result.commits.length) return undefined;
  const host = given ?? codeHostOf(config);
  if (!host) return { state: 'local', message: 'The repository has no HTTPS address in Azure Repos, so the commits stay in the run folder' };
  return push(input, host);
}

async function push(input: DeliverInput, host: CodeHost): Promise<Delivery> {
  const { config, result, runDir, title, workItem, pullRequest } = input;
  const source = new SourceRepo(runDir);

  if (!input.approved && result.commits.length) {
    const files = await source.changedFiles();
    const pipelines = files.filter((file) => PIPELINE_FILES.test(file));
    if (pipelines.length) {
      return { state: 'held', message: `Look before you push: this changes what a pipeline runs (${pipelines.join(', ')})` };
    }
  }

  if (pullRequest) {
    const state = await host.state(pullRequest.id);
    if (state !== 'open') return { state: 'local', message: `The pull request is ${state}, so what this run changed stays in its folder` };
    if (result.commits.length) await source.update(config.repo, pullRequest.branch);
    await host.comment(pullRequest.id, `${result.outcome === 'go' ? 'Go' : 'No-go'}: ${describe(result)}`);
    return { state: 'opened', url: pullRequest.url };
  }

  // Crew names the branch, and a name such as `release/1.0` can start a pipeline. The prefix stops that.
  const branch = await source.push(config.repo, `factory/${result.branch}`, runDir.slice(-8));
  const draft = result.outcome !== 'go' || result.skippedChecks.length > 0;
  const { id, url } = await host.open({
    branch, baseBranch: config.baseBranch, title, description: describe(result), draft, workItem,
  });
  return { state: 'opened', url, draft, pullRequest: { id, branch } };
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
  const text = `The factory needs an answer before it can go on:\n\n${question}\n\nAnswer it on the factory's site.`;
  try {
    await trackerOf(config)?.comment(workItem, text);
  } catch (error) {
    throw new Error(`The question is not on the work item. ${(error as Error).message}`);
  }
}
