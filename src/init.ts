import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isScalar, parseDocument, type Scalar, type YAMLMap } from 'yaml';
import { parseAzureRepo } from './azure-repos.ts';
import { gitAuth } from './code-host.ts';
import { defaultBranch, SourceRepo } from './git.ts';
import { parseGitHubRepo } from './github.ts';

export type Stack = 'dotnet' | 'node';

const EXAMPLES = fileURLToPath(new URL('../examples/', import.meta.url));
const DOTNET_PROJECT = /\.(cs|vb|fs)proj$|(^|\/)Directory\.Build\.props$/;

/** Drafts a repository's folder under `reposDir` from the example for its stack, and returns its name. */
export async function init(address: string, name: string | undefined, reposDir: string): Promise<string> {
  const url = cleanAddress(address);
  const folder = name ?? nameOf(url);
  if (!/^[A-Za-z0-9][\w.-]*$/.test(folder)) throw new Error(`"${folder}" cannot be a folder name; pick one with --name`);
  const target = join(reposDir, folder);
  if (existsSync(target)) throw new Error(`${target} exists already. Edit it and run \`check ${folder}\`, or pick another --name`);
  requireToken(url);

  const scratch = mkdtempSync(join(tmpdir(), 'factory-init-'));
  try {
    const branch = await defaultBranch(url);
    const source = await SourceRepo.clone(url, branch, scratch);
    const files = await source.files();
    if (!files.includes('.claude/crew.md')) {
      throw new Error(`${branch} has no .claude/crew.md; run /crew:init in the repository and commit it`);
    }
    const stack = await detectStack(source, files);
    // As crew's site runner reads it: without an address there is no page to load.
    const runUrl = /^runUrl:[ \t]*(.*?)\s*$/m.exec(await source.read('.claude/crew.md'))?.[1] ?? '';

    // Moved into place whole, so that a failure leaves no half-made folder for `start` to find.
    mkdirSync(reposDir, { recursive: true, mode: 0o700 });
    const made = mkdtempSync(join(reposDir, '.init-'));
    try {
      cpSync(join(EXAMPLES, stack, 'Dockerfile'), join(made, 'Dockerfile'));
      writeFileSync(join(made, 'factory.yml'), draft({ url, branch, stack, hasSite: runUrl.startsWith('http') }));
      renameSync(made, target);
    } catch (error) {
      rmSync(made, { recursive: true, force: true });
      throw error;
    }
    return folder;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The example's `factory.yml`, comments included, with what the repository itself tells filled in. */
export function draft({ url, branch, stack, hasSite }: { url: string; branch: string; stack: Stack; hasSite: boolean }): string {
  const doc = parseDocument(readFileSync(join(EXAMPLES, stack, 'factory.yml'), 'utf8'));
  doc.set('repo', url);
  doc.set('baseBranch', branch);

  const root = doc.contents as YAMLMap;
  // In place of the example's own first lines, which say to copy it.
  (root.items[0]!.key as Scalar).commentBefore = ` Drafted by \`factory init\` from examples/${stack}. Look at services and env first.`;
  const tracker = root.items.findIndex(({ key }) => isScalar(key) && (key.value === 'azureBoards' || key.value === 'githubIssues'));
  const entry = (key: string, value: unknown) => {
    const pair = doc.createPair(key, value);
    (pair.key as Scalar).spaceBefore = true;
    return pair;
  };
  const azure = parseAzureRepo(url);
  if (azure) {
    const cut = azure.projectUrl.lastIndexOf('/');
    const boards = { organization: azure.projectUrl.slice(0, cut), project: decodeURIComponent(azure.projectUrl.slice(cut + 1)) };
    root.items[tracker] = entry('azureBoards', boards);
  } else if (parseGitHubRepo(url)) {
    root.items[tracker] = entry('githubIssues', true);
  } else {
    root.items.splice(tracker, 1);
  }
  if (!hasSite) doc.delete('pages');
  return doc.toString({ lineWidth: 0 });
}

async function detectStack(source: SourceRepo, files: string[]): Promise<Stack> {
  const projects = files.filter((file) => DOTNET_PROJECT.test(file));
  if (projects.length) {
    const targets = (await Promise.all(projects.map((file) => source.read(file)))).flatMap(targetFrameworks);
    // One project for both is fine: the container builds its modern half.
    if (targets.some((target) => /^(v|net)[1-4]/.test(target)) && !targets.some((target) => /^net(coreapp)?\d+\.\d/.test(target))) {
      throw new Error('This is a .NET Framework project. It needs Windows, and the factory runs Linux containers');
    }
    return 'dotnet';
  }
  if (files.some((file) => /(^|\/)package\.json$/.test(file))) return 'node';
  throw new Error('There is no example for this stack. Copy examples/node to a folder in ~/.factory/repos and edit its Dockerfile');
}

/** Old projects say `v4.8`, newer ones `net48` or `net10.0`. */
function targetFrameworks(project: string): string[] {
  return [...project.matchAll(/<TargetFramework(?:s|Version)?>([^<]*)</g)].flatMap(([, value = '']) => value.split(';').map((item) => item.trim()));
}

/** The address as it can be saved: Azure DevOps puts a user name in the one it offers for a clone. */
function cleanAddress(address: string): string {
  if (/^(ssh:|git:|[^/]+@[^/]+:)/.test(address)) throw new Error('Use the https:// address: the factory pushes with its own token, not with your SSH key');
  if (!URL.canParse(address)) return address;
  const url = new URL(address);
  if (url.password) throw new Error('The address holds a password, which would be saved in factory.yml. Leave it out and set the token as the README says');
  url.username = '';
  return url.href;
}

function nameOf(url: string): string {
  const last = url.replace(/\/+$/, '').split('/').at(-1)!.replace(/\.git$/, '');
  return decodeURIComponent(last).replace(/[^\w.-]+/g, '-');
}

function requireToken(url: string): void {
  if (URL.canParse(url) && gitAuth(new URL(url))) return;
  if (parseAzureRepo(url)) throw new Error('Set FACTORY_ADO_TOKEN first; the README says what it needs');
  if (parseGitHubRepo(url)) throw new Error('Set FACTORY_GITHUB_TOKEN first; the README says what it needs');
}
