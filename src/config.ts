import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { parseGitHubRepo } from './github.ts';

export interface FileCopy {
  /** Absolute path on this computer. */
  from: string;
  /** Path in the container; relative to the checkout for the agent's own files. */
  to: string;
}

export interface Service {
  name: string;
  image: string;
  env: Record<string, string>;
  files: FileCopy[];
  /** Shell command that exits 0 once the service accepts work. */
  ready?: string;
  /** Shell command that loads the data, run once after `ready`. */
  prepare?: string;
}

export interface Config {
  repo: string;
  baseBranch: string;
  claudeLogin: keyof typeof CLAUDE_LOGINS;
  azureBoards?: { organization: string; project: string };
  /** True when the work items are the repository's own GitHub issues. */
  githubIssues: boolean;
  /** Sign-in names, in lower case, of those whose work items and comments may start a run. */
  people: string[];
  /** What fills the queue: the ID of a saved query in Azure Boards, or a label on GitHub issues. */
  feed?: { query: string };
  /** Absolute path of the Dockerfile; its folder is the build context. */
  dockerfile: string;
  services: Service[];
  env: Record<string, string>;
  /** Variables of the factory's own environment that the agent gets, by name. */
  secrets: string[];
  files: FileCopy[];
  pages: string[];
  allowHosts: string[];
  limits: {
    minutes: number;
    memory: string;
    usd: number;
    /** How often feedback may send a pull request back to crew. */
    rounds: number;
  };
}

type Fields = Record<string, unknown>;

/** The variable that holds each kind of Claude login. A run gets only the one its repo names. */
export const CLAUDE_LOGINS = {
  subscription: 'CLAUDE_CODE_OAUTH_TOKEN',
  'api-key': 'ANTHROPIC_API_KEY',
} as const;

const CREDENTIALS = [...Object.values(CLAUDE_LOGINS), 'ANTHROPIC_AUTH_TOKEN', 'FACTORY_ADO_TOKEN', 'FACTORY_GITHUB_TOKEN'];
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export function loadConfig(repoDir: string): Config {
  const file = join(resolve(repoDir), 'factory.yml');
  if (!existsSync(file)) throw new Error(`No factory.yml in ${resolve(repoDir)}`);
  return parseConfig(readFileSync(file, 'utf8'), dirname(file));
}

export function parseConfig(text: string, dir: string): Config {
  const root = fields(parse(text), 'factory.yml', [
    'repo', 'baseBranch', 'azureBoards', 'dockerfile', 'services', 'env', 'secrets', 'files', 'pages', 'allowHosts', 'limits',
    'claudeLogin', 'people', 'feed', 'githubIssues',
  ]);
  const boards = root.azureBoards === undefined
    ? undefined
    : fields(root.azureBoards, 'azureBoards', ['organization', 'project']);
  const githubIssues = root.githubIssues ?? false;
  if (typeof githubIssues !== 'boolean') throw new Error('githubIssues: expected true or false');
  if (githubIssues && boards) throw new Error('githubIssues: leave out azureBoards, since work items come from one place');
  if (githubIssues && !parseGitHubRepo(string(root.repo, 'repo'))) throw new Error('githubIssues: needs a repo at https://github.com/');
  const people = list(root.people, 'people').map((person) => person.toLowerCase());
  const feed = root.feed === undefined ? undefined : fields(root.feed, 'feed', [githubIssues ? 'label' : 'query']);
  if (feed && !boards && !githubIssues) throw new Error('feed: needs azureBoards or githubIssues');
  if (feed && !people.length) throw new Error('feed: list under people whose changes to a work item may start a run');
  const query = feed && (githubIssues ? string(feed.label, 'feed.label') : string(feed.query, 'feed.query'));
  if (query && !githubIssues && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(query)) {
    throw new Error('feed.query: expected the ID of a saved query, from its address in Azure Boards');
  }
  const limits = fields(root.limits ?? {}, 'limits', ['minutes', 'memory', 'usd', 'rounds']);

  const env = strings(root.env, 'env');
  const secrets = list(root.secrets, 'secrets');
  const credential = CREDENTIALS.find((name) => name in env || secrets.includes(name));
  if (credential) throw new Error(`${credential} does not belong in env or secrets: claudeLogin picks the Claude login, and the tokens for Azure DevOps and GitHub stay outside the run`);
  const invalid = secrets.find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  if (invalid) throw new Error('secrets: list the names of environment variables, not their values');
  const claudeLogin = root.claudeLogin ?? 'subscription';
  if (claudeLogin !== 'subscription' && claudeLogin !== 'api-key') throw new Error('claudeLogin: expected subscription or api-key');

  return {
    repo: string(root.repo, 'repo'),
    baseBranch: string(root.baseBranch, 'baseBranch'),
    claudeLogin,
    azureBoards: boards && {
      organization: httpsUrl(boards.organization, 'azureBoards.organization'),
      project: string(boards.project, 'azureBoards.project'),
    },
    githubIssues,
    people,
    feed: query ? { query } : undefined,
    dockerfile: resolve(dir, string(root.dockerfile ?? 'Dockerfile', 'dockerfile')),
    services: Object.entries(fields(root.services ?? {}, 'services')).map(([name, value]) => service(name, value, dir)),
    env,
    secrets,
    files: files(root.files, 'files', dir),
    pages: list(root.pages, 'pages').map((page) => {
      if (!page.startsWith('/')) throw new Error(`pages: "${page}" must start with /`);
      return page;
    }),
    allowHosts: list(root.allowHosts, 'allowHosts').map((host) => {
      if (!HOST.test(host)) throw new Error(`allowHosts: "${host}" is not an exact lowercase host name`);
      return host;
    }),
    limits: {
      minutes: positive(limits.minutes ?? 120, 'limits.minutes'),
      memory: string(limits.memory ?? '8g', 'limits.memory'),
      usd: positive(limits.usd ?? 10, 'limits.usd'),
      rounds: count(limits.rounds ?? 3, 'limits.rounds'),
    },
  };
}

function service(name: string, value: unknown, dir: string): Service {
  const at = `services.${name}`;
  // The name becomes a host name on the run's network, and `egress` is the factory's own proxy.
  if (!/^[a-z][a-z0-9-]*$/.test(name) || name === 'egress') throw new Error(`${at}: not a usable service name`);
  const input = fields(value, at, ['image', 'env', 'files', 'ready', 'prepare']);
  return {
    name,
    image: string(input.image, `${at}.image`),
    env: strings(input.env, `${at}.env`),
    files: files(input.files, `${at}.files`, dir),
    ready: input.ready === undefined ? undefined : string(input.ready, `${at}.ready`),
    prepare: input.prepare === undefined ? undefined : string(input.prepare, `${at}.prepare`),
  };
}

function fields(value: unknown, at: string, known?: string[]): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${at}: expected a mapping`);
  const unknown = known && Object.keys(value).find((key) => !known.includes(key));
  if (unknown) throw new Error(`${at}: unknown key "${unknown}"`);
  return value as Fields;
}

function string(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${at}: expected text`);
  return value;
}

function httpsUrl(value: unknown, at: string): string {
  const text = string(value, at);
  if (!URL.canParse(text) || new URL(text).protocol !== 'https:') throw new Error(`${at}: expected an https URL`);
  return text.replace(/\/+$/, '');
}

function positive(value: unknown, at: string): number {
  if (typeof value !== 'number' || !(value > 0)) throw new Error(`${at}: expected a number above 0`);
  return value;
}

function count(value: unknown, at: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) throw new Error(`${at}: expected a whole number, 0 or more`);
  return value as number;
}

function list(value: unknown, at: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${at}: expected a list`);
  return value.map((item, index) => string(item, `${at}[${index}]`));
}

function strings(value: unknown, at: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields(value ?? {}, at)).map(([key, item]) => {
      if (typeof item !== 'string') throw new Error(`${at}.${key}: expected text; put the value in quotes`);
      return [key, item];
    }),
  );
}

function files(value: unknown, at: string, dir: string): FileCopy[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${at}: expected a list`);
  return value.map((item, index) => {
    const input = fields(item, `${at}[${index}]`, ['from', 'to']);
    return {
      from: resolve(dir, string(input.from, `${at}[${index}].from`)),
      to: string(input.to, `${at}[${index}].to`),
    };
  });
}
