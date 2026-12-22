import { callGitHub, queryGitHub, withoutMentions, type GitHubRepo } from './github.ts';
import type { Tracker } from './tracker.ts';

interface Person {
  login: string;
}

interface Issue {
  title: string;
  body: string;
  author: Person | null;
  editor: Person | null;
  lastEditedAt: string | null;
  timelineItems: { nodes: { actor: Person | null; createdAt: string }[] };
}

const ISSUE = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      title body author { login } editor { login } lastEditedAt
      timelineItems(last: 1, itemTypes: RENAMED_TITLE_EVENT) { nodes { ... on RenamedTitleEvent { actor { login } createdAt } } }
    }
  }
}`;

export function gitHubIssues(repo: GitHubRepo, token: string): Tracker {
  const api = `/repos/${repo.owner}/${repo.name}/issues`;
  return {
    async read(id) {
      const { repository } = await queryGitHub<{ repository: { issue: Issue } }>(ISSUE, { ...repo, number: Number(id) }, token);
      const { issue } = repository;
      return { brief: `# Issue ${id}: ${issue.title}\n\n${issue.body.trim()}`.trim() + '\n', changedBy: lastChangedBy(issue) };
    },
    async query(label) {
      const search = new URLSearchParams({ labels: label, sort: 'created', direction: 'asc', per_page: '100' });
      // GitHub lists pull requests as issues too.
      const found = await callGitHub<{ number: number; pull_request?: object }[]>(`${api}?${search}`, token);
      return found.filter((issue) => !issue.pull_request).map(({ number }) => String(number));
    },
    async comment(id, text) {
      await callGitHub(`${api}/${id}/comments`, token, { body: withoutMentions(text) });
    },
  };
}

/** Who left the issue's text as it is. The one who opened it can change it at any time, also after someone else did. */
function lastChangedBy({ author, editor, lastEditedAt, timelineItems }: Issue): string {
  const renamed = timelineItems.nodes[0];
  const isTitleNewer = renamed && (!lastEditedAt || renamed.createdAt > lastEditedAt);
  const person = isTitleNewer ? renamed.actor : lastEditedAt ? editor : author;
  return person?.login ?? '';
}
