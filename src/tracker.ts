import { azureBoards } from './azure-boards.ts';
import type { Config } from './config.ts';

/** Where work items live. Only the files named after a product know about that product. */
export interface Tracker {
  read(id: string): Promise<WorkItem>;
  /** The IDs that a saved query finds, in its order. */
  query(query: string): Promise<string[]>;
  /** Adds a comment to the item. `text` is plain text. */
  comment(id: string, text: string): Promise<void>;
}

export interface WorkItem {
  /** The text crew gets. */
  brief: string;
  /** Sign-in address of the person who last changed the item, and so left this text. */
  changedBy: string;
}

/** The repo's tracker. Undefined when factory.yml names none. */
export function trackerOf(config: Config): Tracker | undefined {
  if (!config.azureBoards) return undefined;
  const token = process.env.FACTORY_ADO_TOKEN;
  if (!token) throw new Error('Set FACTORY_ADO_TOKEN to an Azure DevOps token for its work items and code');
  return azureBoards(config.azureBoards, token);
}
