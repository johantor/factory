import { setTimeout as sleep } from 'node:timers/promises';
import { codeHostOf } from './code-host.ts';
import type { Config } from './config.ts';
import type { Item, Queue } from './queue.ts';
import { trackerOf } from './tracker.ts';

const CHECK_MS = 5 * 60_000;
/** A query that finds more is a mistake more often than a plan, and each item costs a run. */
const MAX_FOUND = 200;
/** The rest waits in the tracker, where its order can still change. */
const MAX_WAITING = 10;
/** A reviewer who is still writing gets one round for all of it. */
const QUIET_MS = 10 * 60_000;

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

/** Finds work: what each repo's saved query lists, and feedback on the pull requests that are open. */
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

  /** Checks everything now, or joins the check that is under way. */
  check(): Promise<void> {
    this.checking ??= this.checkAll().finally(() => (this.checking = undefined));
    return this.checking;
  }

  private async checkAll(): Promise<void> {
    const status: FeedStatus[] = [];
    for (const repo of this.options.repos()) {
      if (this.options.stop.aborted) return;
      const checkedAt = new Date().toISOString();
      const open = this.options.queue.items.filter((item) => item.repo === repo && hasOpenPullRequest(item));
      const problems: string[] = [];
      const report = (error: Error) => void problems.push(error.message);
      try {
        const config = this.options.load(repo);
        if (!config.feed && !open.length) continue;
        for (const item of open) await this.readFeedback(item, config).catch(report);
        if (config.feed) await this.fill(repo, config, config.feed.query, problems);
      } catch (error) {
        report(error as Error);
      }
      status.push({ repo, checkedAt, problem: problems.join('\n') || undefined });
    }
    this.status = status;
    this.options.added();
  }

  /** Sends the pull request back to crew when a build failed or a reviewer commented. */
  private async readFeedback(item: Item, config: Config): Promise<void> {
    const { queue, stop } = this.options;
    if (stop.aborted) return;
    const host = codeHostOf(config);
    const { id, pullRequest } = item;
    if (!host || !pullRequest) return;
    const state = await host.state(pullRequest.id);
    // A round that is not on the pull request yet has to go there, or be answered, first.
    const isDelivered = item.delivery?.state === 'opened';
    const feedback = state === 'open' && isDelivered ? await host.feedback(pullRequest.id, pullRequest.seen) : [];
    // While the answer was on its way, the factory can have been stopped, or a person can have removed it.
    if (stop.aborted || !queue.items.some((candidate) => candidate.id === id && hasOpenPullRequest(candidate))) return;
    if (state !== 'open') return queue.updatePullRequest(id, { state, note: undefined });

    const counts = feedback.filter(({ by }) => by === undefined || config.people.includes(by.toLowerCase()));
    if (!counts.length && pullRequest.note) queue.updatePullRequest(id, { note: undefined });
    if (!counts.length || counts.some(({ at }) => at && Date.now() - Date.parse(at) < QUIET_MS)) return;
    const { rounds } = config.limits;
    if (pullRequest.rounds < rounds) return queue.startRound(id, counts);
    const note = rounds ? `There is new feedback, and all ${rounds} rounds are used` : 'There is new feedback';
    if (pullRequest.note !== note) queue.updatePullRequest(id, { note });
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

function hasOpenPullRequest(item: Item): boolean {
  return item.status === 'finished' && item.pullRequest?.state === 'open';
}
