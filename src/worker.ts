import type { Item, Queue } from './queue.ts';
import type { RunResult } from './run.ts';

export type RunItem = (item: Item, signal: AbortSignal) => Promise<RunResult>;

interface Current {
  abort: AbortController;
  stoppedByUser: boolean;
  done: Promise<void>;
}

/** Runs the queue's items, as many at a time as the queue allows. Each run has its own containers and network. */
export class Worker {
  private readonly queue: Queue;
  private readonly runItem: RunItem;
  private readonly current = new Map<string, Current>();
  private closing = false;

  constructor(queue: Queue, runItem: RunItem) {
    this.queue = queue;
    this.runItem = runItem;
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
      result = await this.runItem(item, run.abort.signal);
    } catch (error) {
      result = failure(error instanceof Error ? error.message : String(error));
    }
    if (this.closing && !run.stoppedByUser && result.outcome === 'failed') {
      this.queue.interrupted(item.id);
      return;
    }
    this.queue.finish(item.id, result, { pause: result.outcome === 'failed' && !run.stoppedByUser });
  }
}

function failure(reason: string): RunResult {
  return {
    outcome: 'failed', reason, commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 0,
  };
}
