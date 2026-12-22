import { convert } from 'html-to-text';

const TEXT_FIELDS: [field: string, heading: string][] = [
  ['System.Description', 'Description'],
  ['Microsoft.VSTS.Common.AcceptanceCriteria', 'Acceptance criteria'],
  ['Microsoft.VSTS.TCM.ReproSteps', 'Steps to reproduce'],
  ['Microsoft.VSTS.TCM.SystemInfo', 'System info'],
];

export async function fetchBrief(
  boards: { organization: string; project: string },
  id: string,
  token: string,
): Promise<string> {
  const url = `${boards.organization}/${encodeURIComponent(boards.project)}/_apis/wit/workitems/${id}?api-version=7.1`;
  const response = await fetch(url, {
    headers: { authorization: basicAuth(token), accept: 'application/json' },
    // Azure DevOps answers a bad token with a redirect to its sign-in page.
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200) {
    throw new Error(`Azure Boards answered ${response.status} for work item ${id}; check the ID, the project and FACTORY_ADO_TOKEN`);
  }
  const item = (await response.json()) as { fields: Record<string, unknown> };
  return toBrief(id, item.fields);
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

export function basicAuth(token: string): string {
  return `Basic ${Buffer.from(`:${token}`).toString('base64')}`;
}
