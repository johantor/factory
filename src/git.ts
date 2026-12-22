import { join } from 'node:path';
import { basicAuth } from './azure-boards.ts';
import { exec } from './exec.ts';

/**
 * The factory's own copy of the repository: bare, and never written by the agent. The agent's
 * clone is never used on this computer, since its hooks and settings could run code here.
 */
export class SourceRepo {
  private readonly dir: string;

  private constructor(dir: string) {
    this.dir = dir;
  }

  static async clone(url: string, branch: string, runDir: string): Promise<SourceRepo> {
    const dir = join(runDir, 'source.git');
    await exec('git', ['clone', '--quiet', '--bare', '--single-branch', '--branch', branch, '--', url, dir], {
      env: { GIT_TERMINAL_PROMPT: '0', ...auth(url) },
    });
    return new SourceRepo(dir);
  }

  async createBundle(file: string, branch: string): Promise<void> {
    await this.git('bundle', 'create', '--quiet', file, `refs/heads/${branch}`);
  }

  head(branch: string): Promise<string> {
    return this.git('rev-parse', '--verify', `refs/heads/${branch}`);
  }

  /** Reads the agent's commits as data and returns those that are new since `base`. */
  async importBundle(file: string, base: string): Promise<{ commits: string[]; stat: string }> {
    await this.git('-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', file, '+refs/factory/result:refs/factory/result');
    await this.git('merge-base', '--is-ancestor', base, 'refs/factory/result');
    const range = `${base}..refs/factory/result`;
    const log = await this.git('log', '--format=%h %s', range);
    const stat = await this.git('diff', '--no-ext-diff', '--no-textconv', '--stat', range);
    return { commits: log ? log.split('\n') : [], stat };
  }

  private async git(...args: string[]): Promise<string> {
    return (await exec('git', ['-C', this.dir, ...args])).trimEnd();
  }
}

// Passed in the environment, so the token reaches neither the process list nor the clone's config.
function auth(url: string): Record<string, string> {
  const token = process.env.FACTORY_ADO_TOKEN;
  if (!token || !URL.canParse(url)) return {};
  const { protocol, hostname, origin } = new URL(url);
  const isAzure = hostname === 'dev.azure.com' || hostname.endsWith('.visualstudio.com');
  if (protocol !== 'https:' || !isAzure) return {};
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: ${basicAuth(token)}`,
  };
}
