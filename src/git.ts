import { join } from 'node:path';
import { basicAuth, isAzureHost } from './azure-devops.ts';
import { exec } from './exec.ts';

const RESULT = 'refs/factory/result';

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

  static async clone(url: string, branch: string, runDir: string): Promise<SourceRepo> {
    const repo = new SourceRepo(runDir);
    await exec('git', ['clone', '--quiet', '--bare', '--single-branch', '--branch', branch, '--', url, repo.dir], {
      env: remoteEnv(url),
    });
    return repo;
  }

  async createBundle(file: string, branch: string): Promise<void> {
    await this.git('bundle', 'create', '--quiet', file, `refs/heads/${branch}`);
  }

  head(branch: string): Promise<string> {
    return this.git('rev-parse', '--verify', `refs/heads/${branch}`);
  }

  /** Reads the agent's commits as data and returns those that `base` does not have. */
  async importBundle(file: string, base: string): Promise<{ commits: string[]; stat: string }> {
    await this.git('-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', file, `+${RESULT}:${RESULT}`);
    // Fails when the histories are unrelated. `base` can be ahead: a continued run keeps its old start.
    await this.git('merge-base', base, RESULT);
    const log = await this.git('log', '--format=%h %s', `${base}..${RESULT}`);
    const stat = await this.git('diff', '--no-ext-diff', '--no-textconv', '--stat', `${base}...${RESULT}`);
    return { commits: log ? log.split('\n') : [], stat };
  }

  async changedFiles(base: string): Promise<string[]> {
    const names = await this.git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', `${base}...${RESULT}`);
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

  private async git(...args: string[]): Promise<string> {
    return (await exec('git', ['-C', this.dir, ...args])).trimEnd();
  }
}

// Passed in the environment, so the token reaches neither the process list nor the clone's config.
function remoteEnv(url: string): Record<string, string> {
  const token = process.env.FACTORY_ADO_TOKEN;
  // Git gives up on a server that sends nothing for five minutes.
  const env = { GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1', GIT_HTTP_LOW_SPEED_TIME: '300' };
  if (!token || !URL.canParse(url) || !isAzureHost(new URL(url))) return env;
  return {
    ...env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${new URL(url).origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: ${basicAuth(token)}`,
  };
}
