import { convert } from 'html-to-text';
import { callAzure } from './azure-devops.ts';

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

const itemUrl = ({ organization, project }: Boards, path: string) =>
  `${organization}/${encodeURIComponent(project)}/_apis/wit/workitems/${path}`;

export async function fetchBrief(boards: Boards, id: string, token: string): Promise<string> {
  const item = await callAzure<{ fields: Record<string, unknown> }>(itemUrl(boards, `${id}?api-version=7.1`), token);
  return toBrief(id, item.fields);
}

/** Adds a comment to the work item's discussion. `text` is plain text. */
export async function addComment(boards: Boards, id: string, text: string, token: string): Promise<void> {
  const html = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('\n', '<br>');
  await callAzure(itemUrl(boards, `${id}/comments?api-version=7.1-preview.4`), token, { text: html });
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
