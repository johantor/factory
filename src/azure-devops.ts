/** Calls the Azure DevOps API and throws with its own message when it refuses. */
export async function callAzure<T>(url: string, token: string, body?: object | Uint8Array): Promise<T> {
  const isFile = body instanceof Uint8Array;
  const type = isFile ? 'application/octet-stream' : 'application/json';
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: basicAuth(token), accept: 'application/json', ...(body && { 'content-type': type }) },
    body: isFile ? new Uint8Array(body) : body && JSON.stringify(body),
    // Azure DevOps answers a bad token with a redirect to its sign-in page.
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 204) return undefined as T;
  if (response.ok && response.status !== 203) return (await response.json()) as T;
  const answer = await response.json().catch(() => ({}));
  const detail = (answer as { message?: string }).message ?? 'check FACTORY_ADO_TOKEN and what it may do';
  throw new Error(`Azure DevOps answered ${response.status}: ${detail}`);
}

export function basicAuth(token: string): string {
  return `Basic ${Buffer.from(`:${token}`).toString('base64')}`;
}

export function isAzureHost(url: URL): boolean {
  return url.protocol === 'https:' && (url.hostname === 'dev.azure.com' || url.hostname.endsWith('.visualstudio.com'));
}
