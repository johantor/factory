import { randomBytes } from 'node:crypto';
import { callAzure, isAzureHost } from './azure-devops.ts';
import type { CodeHost, Feedback } from './code-host.ts';

export interface AzureRepo {
  /** The project's address, such as `https://dev.azure.com/acme/Site`. */
  projectUrl: string;
  name: string;
}

interface Thread {
  id: number;
  isDeleted?: boolean;
  status?: string;
  threadContext?: { filePath?: string; rightFileStart?: { line: number } } | null;
  comments: { id: number; content?: string; commentType: string; isDeleted?: boolean; publishedDate: string; author: { uniqueName?: string } }[];
}

interface Build {
  id: number;
  /** Not there while it runs. */
  result?: string;
  definition: { id: number; name: string };
  /** What is wrong with the pipeline's own YAML, which fails without a single step. */
  validationResults?: { result: string; message: string }[];
}

interface TimelineRecord {
  type: string;
  name: string;
  result?: string;
  issues?: { type: string; message: string }[];
  log?: { id: number };
}

const MAX_DESCRIPTION = 4000;
const LOG_LINES = 60;
const STATES = { active: 'open', completed: 'merged', abandoned: 'closed' } as const;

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

export function azureRepos({ projectUrl, name }: AzureRepo, token: string): CodeHost {
  const repo = encodeURIComponent(name);
  const api = `${projectUrl}/_apis/git/repositories/${repo}/pullrequests`;

  async function comments(id: number): Promise<Feedback[]> {
    const { value } = await callAzure<{ value: Thread[] }>(`${api}/${id}/threads?api-version=7.1`, token);
    const open = value.filter((thread) => !thread.isDeleted && ['active', 'pending'].includes(thread.status ?? ''));
    return open.flatMap((thread) => {
      const { filePath, rightFileStart } = thread.threadContext ?? {};
      const place = filePath ? `${filePath}${rightFileStart ? `:${rightFileStart.line}` : ''}\n` : '';
      return thread.comments
        .filter((comment) => comment.commentType === 'text' && !comment.isDeleted && comment.content)
        .map((comment) => ({
          key: `comment ${thread.id}.${comment.id}`,
          text: place + comment.content,
          by: comment.author.uniqueName ?? '',
          at: comment.publishedDate,
        }));
    });
  }

  /**
   * The newest build of each pipeline for the pull request, when it failed. While a newer one runs, an
   * older failure says nothing about the code as it is now.
   */
  async function failedBuilds(id: number, seen: string[]): Promise<Feedback[]> {
    const search = new URLSearchParams({
      branchName: `refs/pull/${id}/merge`, queryOrder: 'queueTimeDescending', $top: '100', 'api-version': '7.1',
    });
    const builds = `${projectUrl}/_apis/build/builds`;
    const { value } = await callAzure<{ value: Build[] }>(`${builds}?${search}`, token);
    const newest = value.filter((build, index) => value.findIndex(({ definition }) => definition.id === build.definition.id) === index);
    const failed = newest.filter((build) => build.result === 'failed' && !seen.includes(`build ${build.id}`));
    return Promise.all(failed.map(async (build) => {
      const timeline = await callAzure<{ records: TimelineRecord[] } | undefined>(`${builds}/${build.id}/timeline?api-version=7.1`, token);
      const tasks = (timeline?.records ?? []).filter((record) => record.type === 'Task' && record.result === 'failed');
      const parts = await Promise.all(tasks.map(async (task) => {
        const errors = (task.issues ?? []).filter((issue) => issue.type === 'error').map((issue) => issue.message);
        const log = task.log && await callAzure<{ value: string[] }>(`${builds}/${build.id}/logs/${task.log.id}?api-version=7.1`, token);
        return [`Step "${task.name}" failed`, ...errors, '', ...(log?.value ?? []).slice(-LOG_LINES)].join('\n');
      }));
      const invalid = (build.validationResults ?? []).filter(({ result }) => result === 'error').map(({ message }) => message);
      return { key: `build ${build.id}`, text: [`Build of the pipeline "${build.definition.name}" failed`, ...invalid, ...parts].join('\n\n') };
    }));
  }

  return {
    async open(request) {
      const source = `refs/heads/${request.branch}`;
      const search = new URLSearchParams({
        'searchCriteria.sourceRefName': source, 'searchCriteria.status': 'active', 'api-version': '7.1',
      });
      const open = await callAzure<{ value: { pullRequestId: number }[] }>(`${api}?${search}`, token);
      const { pullRequestId: id } = open.value[0] ?? await callAzure<{ pullRequestId: number }>(`${api}?api-version=7.1`, token, {
        sourceRefName: source,
        targetRefName: `refs/heads/${request.baseBranch}`,
        title: request.title,
        description: request.description.slice(0, MAX_DESCRIPTION),
        isDraft: request.draft,
        workItemRefs: request.workItem ? [{ id: request.workItem }] : [],
      });
      return { id, url: `${projectUrl}/_git/${repo}/pullrequest/${id}` };
    },
    async comment(id, content) {
      // Closed, so it neither blocks a policy on open comments nor counts as feedback.
      await callAzure(`${api}/${id}/threads?api-version=7.1`, token, { comments: [{ content, commentType: 'text' }], status: 'closed' });
    },
    async attach(id, file, content) {
      // A name can be used once per pull request, and each round can have an `after.png`.
      const unique = `${randomBytes(4).toString('hex')}-${file}`;
      const { url } = await callAzure<{ url: string }>(`${api}/${id}/attachments/${encodeURIComponent(unique)}?api-version=7.1`, token, content);
      return url;
    },
    async state(id) {
      const { status } = await callAzure<{ status: keyof typeof STATES }>(`${api}/${id}?api-version=7.1`, token);
      return STATES[status];
    },
    async feedback(id, seen) {
      const found = await Promise.all([failedBuilds(id, seen), comments(id)]);
      return found.flat().filter(({ key }) => !seen.includes(key));
    },
  };
}
