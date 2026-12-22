import { basicAuth, isAzureHost } from './azure-devops.ts';
import { azureRepos, parseAzureRepo } from './azure-repos.ts';
import type { Config } from './config.ts';
import { gitHubAuth, parseGitHubRepo } from './github.ts';
import { gitHubRepo } from './github-repo.ts';

/** Where pull requests live. Only the files named after a product know about that product. */
export interface CodeHost {
  /** Opens a pull request, or finds the one that is already open for the branch. */
  open(request: NewPullRequest): Promise<{ id: number; url: string }>;
  /** `text` is Markdown. */
  comment(id: number, text: string): Promise<void>;
  /** Uploads a picture and returns the address that a comment can show it by. */
  attach(id: number, name: string, content: Uint8Array): Promise<string>;
  state(id: number): Promise<PullRequestState>;
  /** `seen` holds the keys of feedback that was read before; it is left out. */
  feedback(id: number, seen: string[]): Promise<Feedback[]>;
}

export type PullRequestState = 'open' | 'merged' | 'closed';

export interface NewPullRequest {
  branch: string;
  baseBranch: string;
  title: string;
  description: string;
  draft: boolean;
  workItem?: string;
}

/** One failed build, or one comment that is not resolved. */
export interface Feedback {
  key: string;
  text: string;
  /** For a comment: who wrote it, by their sign-in name, and when. A build has neither. */
  by?: string;
  at?: string;
}

/** The repo's code host. Undefined when its address belongs to none that the factory knows. */
export function codeHostOf(config: Config): CodeHost | undefined {
  const onGitHub = parseGitHubRepo(config.repo);
  if (onGitHub) {
    const token = process.env.FACTORY_GITHUB_TOKEN;
    if (!token) throw new Error('Set FACTORY_GITHUB_TOKEN to push and open pull requests');
    // Azure Boards reads `AB#12` in a pull request when it is connected to the repository.
    return gitHubRepo(onGitHub, token, (workItem) => (config.githubIssues ? `Closes #${workItem}` : `AB#${workItem}`));
  }
  const repo = parseAzureRepo(config.repo);
  if (!repo) return undefined;
  const token = process.env.FACTORY_ADO_TOKEN;
  if (!token) throw new Error('Set FACTORY_ADO_TOKEN to push and open pull requests');
  return azureRepos(repo, token);
}

/** The header that git sends to a repository's address. Undefined when the factory has no token for it. */
export function gitAuth(url: URL): string | undefined {
  const { FACTORY_ADO_TOKEN: azure, FACTORY_GITHUB_TOKEN: gitHub } = process.env;
  if (azure && isAzureHost(url)) return basicAuth(azure);
  if (gitHub && url.origin === 'https://github.com') return gitHubAuth(gitHub);
  return undefined;
}
