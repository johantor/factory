import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from './config.ts';
import type { Queue } from './queue.ts';
import { trackerOf } from './tracker.ts';

const CHECK_MS = 5 * 60_000;
/** A query that finds more is a mistake more often than a plan, and each item costs a run. */
const MAX_FOUND = 200;
/** The rest waits in the tracker, where its order can still change. */
const MAX_WAITING = 10;

export interface FeedStatus {
  repo: string;
  checkedAt: string;
  problem?: string;
}

export interface FeedOptions {
  queue: Queue;
  repos: () => string[];
  load: (repo: string) => Config;
  /** Called after items were added. */
  added: () => void;
  /** Ends every check, also one that the site started. */
  stop: AbortSignal;
}

/** Fills the queue from each repo's saved query. */
export class Feed {
  private readonly options: FeedOptions;
  private checking?: Promise<void>;
  status: FeedStatus[] = [];

  constructor(options: FeedOptions) {
    this.options = options;
  }

  async run(): Promise<void> {
    const { stop } = this.options;
    while (!stop.aborted) {
      await this.check().catch((error: Error) => console.error(`The check for new work failed: ${error.message}`));
      await sleep(CHECK_MS, undefined, { signal: stop }).catch(() => {});
    }
  }

  /** Checks every query now, or joins the check that is under way. */
  check(): Promise<void> {
    this.checking ??= this.checkAll().finally(() => (this.checking = undefined));
    return this.checking;
  }

  private async checkAll(): Promise<void> {
    const status: FeedStatus[] = [];
    for (const repo of this.options.repos()) {
      if (this.options.stop.aborted) return;
      const checkedAt = new Date().toISOString();
      const problems: string[] = [];
      try {
        const config = this.options.load(repo);
        if (!config.feed) continue;
        await this.fill(repo, config, config.feed.query, problems);
      } catch (error) {
        problems.push((error as Error).message);
      }
      status.push({ repo, checkedAt, problem: problems.join('\n') || undefined });
    }
    this.status = status;
    this.options.added();
  }

  /** Adds what a person should look at to `problems`. */
  private async fill(repo: string, config: Config, query: string, problems: string[]): Promise<void> {
    const { queue, stop } = this.options;
    const tracker = trackerOf(config)!;
    const found = await tracker.query(query);
    if (found.length > MAX_FOUND) throw new Error(`The query finds ${found.length} items; narrow it to ${MAX_FOUND} at most`);
    // An item that left the query and comes back is work again.
    queue.keepFed(repo, found);

    for (const id of found) {
      if (stop.aborted) return;
      if (queue.wasFed(repo, id)) continue;
      if (queue.waiting(repo) >= MAX_WAITING) {
        problems.push(`${MAX_WAITING} items are waiting, so the rest of the query was not looked at`);
        return;
      }
      const item = await tracker.read(id).catch((error: Error) => void problems.push(`${id} was not taken. ${error.message}`));
      if (!item) continue;
      const { brief, changedBy } = item;
      // While it was being read, the factory can have been stopped, or a person can have added it by hand.
      if (stop.aborted || queue.wasFed(repo, id)) continue;
      if (config.people.includes(changedBy.toLowerCase())) queue.add({ repo, workItem: id, brief, fed: true });
      else problems.push(`${id} was not taken: ${changedBy || 'an unknown person'} changed it last and is not under people`);
    }
  }
}
