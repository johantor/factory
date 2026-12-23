import { join } from 'node:path';
import { gitAuth } from './code-host.ts';
import { exec, tryExec } from './exec.ts';

/** What the run starts from: the base branch, or the pull request's branch in a later round. */
const START = 'refs/factory/start';
const RESULT = 'refs/factory/result';
const REMOTE = 'refs/factory/remote';

/** The branch that the remote itself names as its default. */
export async function defaultBranch(url: string): Promise<string> {
  const listed = await exec('git', ['ls-remote', '--symref', '--', url, 'HEAD'], { env: remoteEnv(url) });
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed)?.[1];
  if (!branch) throw new Error(`${url} has no default branch; is it empty?`);
  return branch;
}

/**
 * The factory's own copy of the repository: bare, and never written by the agent. The agent's
 * clone is never used on this computer, since its hooks and settings could run code here.
 */
export class SourceRepo {
  private readonly dir: string;

  /** Opens the copy that `clone` left in a run's folder. */
  constructor(runDir: string) {
    this.dir = join(runDir, 'source.git');
  }

  static async clone(url: string, branch: string, runDir: string, pullRequestBranch?: string): Promise<SourceRepo> {
    const repo = new SourceRepo(runDir);
    await exec('git', ['clone', '--quiet', '--bare', '--single-branch', '--branch', branch, '--', url, repo.dir], {
      env: remoteEnv(url),
    });
    if (pullRequestBranch) {
      const fetch = ['-C', repo.dir, 'fetch', '--quiet', '--no-tags', '--', url, `refs/heads/${pullRequestBranch}:${START}`];
      await exec('git', fetch, { env: remoteEnv(url) });
    } else {
      await repo.git('update-ref', START, `refs/heads/${branch}`);
    }
    return repo;
  }

  async createBundle(file: string, branch: string): Promise<void> {
    await this.git('bundle', 'create', '--quiet', file, `refs/heads/${branch}`, START);
  }

  start(): Promise<string> {
    return this.git('rev-parse', '--verify', START);
  }

  async files(): Promise<string[]> {
    return (await this.git('ls-tree', '-r', '--name-only', '-z', START)).split('\0').filter(Boolean);
  }

  read(path: string): Promise<string> {
    return this.git('show', `${START}:${path}`);
  }

  /** Reads the agent's commits as data and returns the new ones. */
  async importBundle(file: string): Promise<{ commits: string[]; stat: string }> {
    await this.git('-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', file, `+${RESULT}:${RESULT}`);
    // Fails when the histories are unrelated. The start can be ahead: a continued run keeps its old one.
    await this.git('merge-base', START, RESULT);
    const log = await this.git('log', '--format=%h %s', `${START}..${RESULT}`);
    const stat = await this.git('diff', '--no-ext-diff', '--no-textconv', '--stat', `${START}...${RESULT}`);
    return { commits: log ? log.split('\n') : [], stat };
  }

  async changedFiles(): Promise<string[]> {
    const names = await this.git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', `${START}...${RESULT}`);
    return names.split('\0').filter(Boolean);
  }

  /**
   * Pushes the result as a new branch and returns the name it got. An existing branch is never
   * changed: when `branch` is taken by other commits, `suffix` is added to the name.
   */
  async push(url: string, branch: string, suffix: string): Promise<string> {
    await this.git('check-ref-format', '--branch', branch);
    const result = await this.git('rev-parse', RESULT);
    const remote = { env: remoteEnv(url) };
    for (const name of [branch, `${branch}-${suffix}`]) {
      const ref = `refs/heads/${name}`;
      const listed = await exec('git', ['-C', this.dir, 'ls-remote', '--', url, ref], remote);
      const existing = listed.split('\n').find((line) => line.endsWith(`\t${ref}`))?.split('\t')[0];
      if (existing === result) return name;
      if (existing) continue;
      await exec('git', ['-C', this.dir, 'push', '--quiet', '--', url, `${RESULT}:${ref}`], remote);
      return name;
    }
    throw new Error(`The branches ${branch} and ${branch}-${suffix} already exist with other commits`);
  }

  /** Adds the result to the branch of an open pull request. Git refuses when that would drop commits. */
  async update(url: string, branch: string): Promise<void> {
    const push = ['-C', this.dir, 'push', '--quiet', '--', url, `${RESULT}:refs/heads/${branch}`];
    const result = await tryExec('git', push, { env: remoteEnv(url) });
    if (result.code === 0) return;
    if (/\(fetch first\)|\(non-fast-forward\)/.test(result.stderr)) {
      // An earlier try can have pushed them, with a person's commit on top since.
      await exec('git', ['-C', this.dir, 'fetch', '--quiet', '--no-tags', '--', url, `+refs/heads/${branch}:${REMOTE}`], { env: remoteEnv(url) });
      if ((await tryExec('git', ['-C', this.dir, 'merge-base', '--is-ancestor', RESULT, REMOTE])).code === 0) return;
      throw new Error(`${branch} got other commits during this run, or the run rewrote commits on it. Its own commits stay in the run folder`);
    }
    throw new Error(`The push to ${branch} failed\n${result.stderr.trim()}`);
  }

  private async git(...args: string[]): Promise<string> {
    return (await exec('git', ['-C', this.dir, ...args])).trimEnd();
  }
}

// Passed in the environment, so the token reaches neither the process list nor the clone's config.
function remoteEnv(url: string): Record<string, string> {
  const auth = URL.canParse(url) ? gitAuth(new URL(url)) : undefined;
  // Git gives up on a server that sends nothing for five minutes.
  const env = { GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1', GIT_HTTP_LOW_SPEED_TIME: '300' };
  if (!auth) return env;
  return {
    ...env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${new URL(url).origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: ${auth}`,
  };
}
