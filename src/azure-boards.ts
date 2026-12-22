import { convert } from 'html-to-text';
import { callAzure } from './azure-devops.ts';
import type { Tracker } from './tracker.ts';

export interface Boards {
  organization: string;
  project: string;
}

const TEXT_FIELDS: [field: string, heading: string][] = [
  ['System.Description', 'Description'],
  ['Microsoft.VSTS.Common.AcceptanceCriteria', 'Acceptance criteria'],
  ['Microsoft.VSTS.TCM.ReproSteps', 'Steps to reproduce'],
  ['Microsoft.VSTS.TCM.SystemInfo', 'System info'],
];

export function azureBoards({ organization, project }: Boards, token: string): Tracker {
  const api = `${organization}/${encodeURIComponent(project)}/_apis/wit`;
  return {
    async read(id) {
      const { fields } = await callAzure<{ fields: Record<string, unknown> }>(`${api}/workitems/${id}?api-version=7.1`, token);
      const changedBy = fields['System.ChangedBy'] as { uniqueName?: string } | undefined;
      return { brief: toBrief(id, fields), changedBy: changedBy?.uniqueName ?? '' };
    },
    async query(query) {
      const { workItems } = await callAzure<{ workItems?: { id: number }[] }>(`${api}/wiql/${query}?api-version=7.1`, token);
      if (!workItems) throw new Error('The query must be a flat list of work items, not a tree or links');
      return workItems.map(({ id }) => String(id));
    },
    async comment(id, text) {
      const html = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('\n', '<br>');
      await callAzure(`${api}/workitems/${id}/comments?api-version=7.1-preview.4`, token, { text: html });
    },
  };
}

export function toBrief(id: string, fields: Record<string, unknown>): string {
  const sections = TEXT_FIELDS.flatMap(([field, heading]) => {
    const text = toText(fields[field]);
    return text ? [`## ${heading}\n\n${text}`] : [];
  });
  const type = fields['System.WorkItemType'] ?? 'Work item';
  return [`# ${type} ${id}: ${fields['System.Title'] ?? ''}`, ...sections].join('\n\n') + '\n';
}

// A field holds HTML or, in newer work items, Markdown, whose line breaks a conversion would lose.
function toText(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (!/<\/?[a-z][^>]*>/i.test(value)) return value.trim();
  return convert(value, { wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }] }).trim();
}
