import { azureBoards } from './azure-boards.ts';
import type { Config } from './config.ts';
import { parseGitHubRepo } from './github.ts';
import { gitHubIssues } from './github-issues.ts';

/** Where work items live. Only the files named after a product know about that product. */
export interface Tracker {
  read(id: string): Promise<WorkItem>;
  /** The IDs of the items that `feed` in factory.yml finds, in order: by a saved query or a label. */
  query(query: string): Promise<string[]>;
  /** Adds a comment to the item. `text` is plain text. */
  comment(id: string, text: string): Promise<void>;
}

export interface WorkItem {
  /** The text crew gets. */
  brief: string;
  /** Sign-in name of the person who last changed the item, and so left this text. */
  changedBy: string;
}

/** The repo's tracker. Undefined when factory.yml names none. */
export function trackerOf(config: Config): Tracker | undefined {
  if (config.githubIssues) {
    const token = process.env.FACTORY_GITHUB_TOKEN;
    if (!token) throw new Error('Set FACTORY_GITHUB_TOKEN to a GitHub token for the repository and its issues');
    return gitHubIssues(parseGitHubRepo(config.repo)!, token);
  }
  if (!config.azureBoards) return undefined;
  const token = process.env.FACTORY_ADO_TOKEN;
  if (!token) throw new Error('Set FACTORY_ADO_TOKEN to an Azure DevOps token for its work items and code');
  return azureBoards(config.azureBoards, token);
}
