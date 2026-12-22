import type { PullRequestState } from './code-host.ts';
import type { Delivery } from './deliver.ts';
import { QueueError, type Item, type Queue } from './queue.ts';
import type { RunResult } from './run.ts';

export type RunItem = (item: Item, signal: AbortSignal) => Promise<RunResult>;
/** What happens with a run's result: a pull request, or a question on the work item. */
export type DeliverItem = (item: Item, result: RunResult, approved: boolean) => Promise<Delivery | undefined>;
/** Reads whether an item's pull request can still take commits. */
export type ReadState = (item: Item) => Promise<PullRequestState>;

interface Current {
  abort: AbortController;
  stoppedByUser: boolean;
  done: Promise<void>;
}

/** Runs the queue's items, as many at a time as the queue allows. Each run has its own containers and network. */
export class Worker {
  private readonly queue: Queue;
  private readonly runItem: RunItem;
  private readonly deliverItem: DeliverItem;
  private readonly readState: ReadState;
  private readonly current = new Map<string, Current>();
  private closing = false;

  constructor(
    queue: Queue, runItem: RunItem, deliverItem: DeliverItem = async () => undefined, readState: ReadState = async () => 'open',
  ) {
    this.queue = queue;
    this.runItem = runItem;
    this.deliverItem = deliverItem;
    this.readState = readState;
  }

  /** Starts items while there is room. Call it after every change to the queue. */
  wake(): void {
    while (!this.closing) {
      const item = this.queue.take();
      if (!item) return;
      const run: Current = { abort: new AbortController(), stoppedByUser: false, done: Promise.resolve() };
      this.current.set(item.id, run);
      run.done = this.process(item, run).finally(() => {
        this.current.delete(item.id);
        this.wake();
      });
    }
  }

  stop(id: string): void {
    const run = this.current.get(id);
    if (!run) return;
    run.stoppedByUser = true;
    run.abort.abort();
  }

  /** Delivers a finished item that was held or that failed to go out. */
  async deliver(id: string): Promise<void> {
    const item = this.queue.get(id);
    const state = item.delivery?.state;
    if (state !== 'held' && state !== 'failed') throw new QueueError('There is nothing to send, or it is on its way');
    this.queue.setDelivery(id, { state: 'sending' });
    // Only a held item was looked at: a failed one may never have reached the check that holds it.
    await this.send(item, state === 'held');
  }

  /** Stops the current runs, waits for their cleanup, and leaves their items in the queue. */
  async close(): Promise<void> {
    this.closing = true;
    const runs = [...this.current.values()];
    for (const run of runs) run.abort.abort();
    await Promise.all(runs.map((run) => run.done));
  }

  private async process(item: Item, run: Current): Promise<void> {
    let result: RunResult;
    try {
      const state = item.pullRequest ? await this.readState(item) : 'open';
      if (state !== 'open') {
        this.queue.finish(item.id, failure(`Did not run: its pull request was ${state} first`), { pause: false });
        this.queue.updatePullRequest(item.id, { state });
        return;
      }
      result = await this.runItem(item, run.abort.signal);
    } catch (error) {
      result = failure(error instanceof Error ? error.message : String(error));
    }
    if (this.closing && !run.stoppedByUser && result.outcome === 'failed') {
      this.queue.interrupted(item.id);
      return;
    }
    if (result.outcome === 'failed') {
      this.queue.finish(item.id, result, { pause: !run.stoppedByUser });
      return;
    }
    // On disk before anything is sent, so a crash from here on never repeats the run.
    this.queue.finish(item.id, result, { delivery: { state: 'sending' }, pause: false });
    await this.send(item, false);
  }

  private async send(item: Item, approved: boolean): Promise<void> {
    let delivery: Delivery | undefined;
    try {
      delivery = await this.deliverItem(item, item.result!, approved);
    } catch (error) {
      delivery = { state: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
    this.queue.setDelivery(item.id, delivery);
  }
}

function failure(reason: string): RunResult {
  return {
    outcome: 'failed', reason, commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 0,
  };
}
