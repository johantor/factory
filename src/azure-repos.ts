import { callAzure, isAzureHost } from './azure-devops.ts';

export interface AzureRepo {
  /** The project's address, such as `https://dev.azure.com/acme/Site`. */
  projectUrl: string;
  name: string;
}

export interface PullRequest {
  branch: string;
  baseBranch: string;
  title: string;
  description: string;
  draft: boolean;
  workItem?: string;
}

const MAX_DESCRIPTION = 4000;

/** Reads the repository out of its clone address. Undefined when it is not in Azure Repos. */
export function parseAzureRepo(cloneUrl: string): AzureRepo | undefined {
  if (!URL.canParse(cloneUrl) || !isAzureHost(new URL(cloneUrl))) return undefined;
  const { origin, hostname, pathname } = new URL(cloneUrl);
  const match = /^(.*)\/_git\/([^/]+)\/?$/.exec(pathname);
  if (!match) return undefined;
  const [, parent = '', name = ''] = match;
  // A repository with its project's name can have an address that leaves the project out.
  const short = parent.split('/').length <= (hostname === 'dev.azure.com' ? 2 : 1);
  return { projectUrl: origin + parent + (short ? `/${name}` : ''), name: decodeURIComponent(name) };
}

/** Opens a pull request, or finds the one that is already open for the branch. Returns its address. */
export async function openPullRequest(repo: AzureRepo, request: PullRequest, token: string): Promise<string> {
  const name = encodeURIComponent(repo.name);
  const api = `${repo.projectUrl}/_apis/git/repositories/${name}/pullrequests`;
  const source = `refs/heads/${request.branch}`;
  const search = new URLSearchParams({
    'searchCriteria.sourceRefName': source, 'searchCriteria.status': 'active', 'api-version': '7.1',
  });
  const open = await callAzure<{ value: { pullRequestId: number }[] }>(`${api}?${search}`, token);
  const found = open.value[0] ?? await callAzure<{ pullRequestId: number }>(`${api}?api-version=7.1`, token, {
    sourceRefName: source,
    targetRefName: `refs/heads/${request.baseBranch}`,
    title: request.title,
    description: request.description.slice(0, MAX_DESCRIPTION),
    isDraft: request.draft,
    workItemRefs: request.workItem ? [{ id: request.workItem }] : [],
  });
  return `${repo.projectUrl}/_git/${name}/pullrequest/${found.pullRequestId}`;
}
