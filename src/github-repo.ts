import type { CodeHost, Feedback } from './code-host.ts';
import { callGitHub, queryGitHub, readGitHubText, type GitHubRepo } from './github.ts';

interface Pull {
  number: number;
  html_url: string;
  state: 'open' | 'closed';
  merged_at: string | null;
  head: { sha: string };
}

interface WorkflowRun {
  id: number;
  run_attempt: number;
  workflow_id: number;
  /** A workflow can run for the push and for the pull request, with different results. */
  event: string;
  name: string | null;
  /** Null while it runs. */
  conclusion: string | null;
}

interface Remark {
  id: string;
  body: string;
  isMinimized: boolean;
  createdAt: string;
  /** Only a review and a comment on a line have it. */
  state?: string;
  author: { login: string } | null;
  /** Anyone who may write to the repository can change someone else's comment. */
  editor: { login: string } | null;
}

interface Remarks {
  comments: { nodes: Remark[] };
  reviews: { nodes: Remark[] };
  reviewThreads: { nodes: { isResolved: boolean; path: string; line: number | null; comments: { nodes: Remark[] } }[] };
}

const REMARK = 'id body isMinimized createdAt author { login } editor { login }';
const REMARKS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(last: 100) { nodes { ${REMARK} } }
      reviews(last: 100) { nodes { ${REMARK} state } }
      reviewThreads(last: 100) { nodes { isResolved path line comments(last: 50) { nodes { ${REMARK} state } } } }
    }
  }
}`;
/** Marks the factory's own comments, since its token can belong to someone under `people`. */
const OWN = '<!-- factory -->';
/** A review that approves, one that no longer counts, and one that is not sent yet: the token can belong to its author. */
const IGNORED = ['APPROVED', 'DISMISSED', 'PENDING'];
const FAILED = ['failure', 'timed_out', 'startup_failure'];
const LOG_LINES = 60;
/** GitHub refuses a text above 65,536 characters. */
const MAX_BODY = 65_000;

/** `linkTo` writes a work item so that GitHub links the pull request to it. */
export function gitHubRepo(repo: GitHubRepo, token: string, linkTo: (workItem: string) => string): CodeHost {
  const api = `/repos/${repo.owner}/${repo.name}`;

  async function remarks(id: number): Promise<Feedback[]> {
    const { repository } = await queryGitHub<{ repository: { pullRequest: Remarks } }>(REMARKS, { ...repo, number: id }, token);
    const { comments, reviews, reviewThreads } = repository.pullRequest;
    const toFeedback = (remark: Remark, place = ''): Feedback[] => {
      if (!remark.body.trim() || remark.isMinimized || remark.body.startsWith(OWN)) return [];
      if (IGNORED.includes(remark.state ?? '')) return [];
      return [{ key: `comment ${remark.id}`, text: place + remark.body, by: (remark.editor ?? remark.author)?.login ?? '', at: remark.createdAt }];
    };
    return [
      ...[...comments.nodes, ...reviews.nodes].flatMap((remark) => toFeedback(remark)),
      ...reviewThreads.nodes.filter((thread) => !thread.isResolved).flatMap(({ path, line, comments: { nodes } }) =>
        nodes.flatMap((remark) => toFeedback(remark, `${path}${line ? `:${line}` : ''}\n`))),
    ];
  }

  /** The newest run of each workflow on the pull request's last commit, when it failed. */
  async function failedRuns(id: number, seen: string[]): Promise<Feedback[]> {
    const { head } = await callGitHub<Pull>(`${api}/pulls/${id}`, token);
    const { workflow_runs: runs } = await callGitHub<{ workflow_runs: WorkflowRun[] }>(`${api}/actions/runs?head_sha=${head.sha}&per_page=100`, token);
    const newest = runs.filter((run) => !runs.some((other) => other.workflow_id === run.workflow_id && other.event === run.event && other.id > run.id));
    const keyOf = (run: WorkflowRun) => `run ${run.id}.${run.run_attempt}`;
    const failed = newest.filter((run) => FAILED.includes(run.conclusion ?? '') && !seen.includes(keyOf(run)));
    return Promise.all(failed.map(async (run) => {
      const { jobs } = await callGitHub<{ jobs: { id: number; name: string; conclusion: string | null }[] }>(`${api}/actions/runs/${run.id}/jobs?per_page=100`, token);
      const parts = await Promise.all(jobs.filter((job) => FAILED.includes(job.conclusion ?? '')).map(async (job) => {
        const log = await readGitHubText(`${api}/actions/jobs/${job.id}/logs`, token).catch((error: Error) => {
          // A job that never got a runner has no log. Anything else can work at the next check.
          if (/answered (404|410)/.test(error.message)) return '';
          throw error;
        });
        return `Job "${job.name}" failed\n\n${endOfFailure(log)}`.trim();
      }));
      return { key: keyOf(run), text: [`Workflow "${run.name}" failed`, ...parts].join('\n\n') };
    }));
  }

  return {
    async open(request) {
      const search = new URLSearchParams({ head: `${repo.owner}:${request.branch}`, state: 'open' });
      const [existing] = await callGitHub<Pull[]>(`${api}/pulls?${search}`, token);
      const pull = {
        head: request.branch,
        base: request.baseBranch,
        title: request.title,
        body: shorten(request.description) + (request.workItem ? `\n\n${linkTo(request.workItem)}` : ''),
        draft: request.draft,
      };
      const { number, html_url: url } = existing ?? await callGitHub<Pull>(`${api}/pulls`, token, pull).catch((error: Error) => {
        // A private repository has no drafts on GitHub's free plan.
        if (!request.draft || !/draft pull requests are not supported/i.test(error.message)) throw error;
        return callGitHub<Pull>(`${api}/pulls`, token, { ...pull, title: `Draft: ${request.title}`, draft: false });
      });
      return { id: number, url };
    },
    async comment(id, text) {
      await callGitHub(`${api}/issues/${id}/comments`, token, { body: `${OWN}\n${shorten(text)}` });
    },
    async attach(id, file, content) {
      // The API takes no attachments. A commit under a ref of its own is on no branch and starts no workflow.
      const blob = await callGitHub<{ sha: string }>(`${api}/git/blobs`, token, { content: Buffer.from(content).toString('base64'), encoding: 'base64' });
      const tree = await callGitHub<{ sha: string }>(`${api}/git/trees`, token, { tree: [{ path: file, mode: '100644', type: 'blob', sha: blob.sha }] });
      const { sha } = await callGitHub<{ sha: string }>(`${api}/git/commits`, token, { message: `Proof for pull request ${id}`, tree: tree.sha, parents: [] });
      await callGitHub(`${api}/git/refs`, token, { ref: `refs/factory/proof/${id}/${sha}`, sha });
      return `https://github.com/${repo.owner}/${repo.name}/blob/${sha}/${encodeURIComponent(file)}?raw=true`;
    },
    async state(id) {
      const { state, merged_at: mergedAt } = await callGitHub<Pull>(`${api}/pulls/${id}`, token);
      return mergedAt ? 'merged' : state;
    },
    async feedback(id, seen) {
      const found = await Promise.all([failedRuns(id, seen), remarks(id)]);
      return found.flat().filter(({ key }) => !seen.includes(key));
    },
  };
}

/** The lines that end in the last error. After it come only the steps that clean up. */
function endOfFailure(log: string): string {
  const lines = log.trimEnd().split(/\r?\n/).map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, ''));
  const end = lines.findLastIndex((line) => line.startsWith('##[error]')) + 1 || lines.length;
  return lines.slice(Math.max(0, end - LOG_LINES), end).join('\n');
}

function shorten(text: string): string {
  return text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}\n\n… cut, the rest is in the run folder` : text;
}
