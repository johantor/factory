export interface GitHubRepo {
  owner: string;
  name: string;
}

const API = 'https://api.github.com';

/** Reads the repository out of its clone address. Undefined when it is not on github.com. */
export function parseGitHubRepo(cloneUrl: string): GitHubRepo | undefined {
  const [, owner, name] = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(cloneUrl) ?? [];
  return owner && name ? { owner, name } : undefined;
}

/** Calls the REST API and throws with its own message when it refuses. */
export async function callGitHub<T>(path: string, token: string, body?: object): Promise<T> {
  return (await (await request(path, token, body)).json()) as T;
}

/** For the few things that the REST API does not tell, such as who changed an issue last. */
export async function queryGitHub<T>(query: string, variables: object, token: string): Promise<T> {
  const answer = await callGitHub<{ data?: T; errors?: { message: string }[] }>('/graphql', token, { query, variables });
  if (answer.errors?.length || !answer.data) throw new Error(`GitHub answered: ${answer.errors?.[0]?.message ?? 'no data'}`);
  return answer.data;
}

export async function readGitHubText(path: string, token: string): Promise<string> {
  return (await request(path, token)).text();
}

/** Keeps `@name` from notifying a stranger. In code it does not, and there the text has to stay exact. */
export function withoutMentions(markdown: string): string {
  return markdown.replace(/(`+)[^]*?\1|@(?=[a-z\d])/gi, (found) => (found === '@' ? '@\u200b' : found));
}

export function gitHubAuth(token: string): string {
  return `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

async function request(path: string, token: string, body?: object): Promise<Response> {
  const response = await fetch(API + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
      'user-agent': 'factory', ...(body && { 'content-type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.ok) return response;
  const { message, errors } = (await response.json().catch(() => ({}))) as { message?: string; errors?: { message?: string }[] };
  const details = [message ?? 'check FACTORY_GITHUB_TOKEN and what it may do', ...(errors ?? []).flatMap((error) => error.message ?? [])];
  throw new Error(`GitHub answered ${response.status}: ${details.join('. ')}`);
}
