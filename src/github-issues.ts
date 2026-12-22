import { callGitHub, queryGitHub, type GitHubRepo } from './github.ts';
import { harmless } from './markdown.ts';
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

const MAX_PAGES = 5;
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
      // Nobody sees an HTML comment on the page, so nobody approves it.
      const body = issue.body.replace(/<!--[^]*?(-->|$)/g, '').trim();
      return { brief: `# Issue ${id}: ${issue.title}\n\n${body}`.trim() + '\n', changedBy: lastChangedBy(issue) };
    },
    async query(label) {
      const ids: string[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const search = new URLSearchParams({ labels: label, sort: 'created', direction: 'asc', per_page: '100', page: String(page) });
        // GitHub lists pull requests as issues too.
        const found = await callGitHub<{ number: number; pull_request?: object }[]>(`${api}?${search}`, token);
        ids.push(...found.filter((issue) => !issue.pull_request).map(({ number }) => String(number)));
        if (found.length < 100) return ids;
      }
      throw new Error(`More than ${MAX_PAGES * 100} open issues and pull requests have the label ${label}`);
    },
    async comment(id, text) {
      await callGitHub(`${api}/${id}/comments`, token, { body: harmless(text) });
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
