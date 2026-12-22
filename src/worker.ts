import type { Item, Queue } from './queue.ts';
import type { RunResult } from './run.ts';

export type RunItem = (item: Item, signal: AbortSignal) => Promise<RunResult>;

/** Takes the queue's items one at a time: two runs of one project would share its database and port. */
export class Worker {
  private readonly queue: Queue;
  private readonly runItem: RunItem;
  private current?: { id: string; abort: AbortController; done: Promise<void> };
  private stoppedByUser = false;
  private closing = false;

  constructor(queue: Queue, runItem: RunItem) {
    this.queue = queue;
    this.runItem = runItem;
  }

  /** Starts the next item if nothing runs. Call it after every change to the queue. */
  wake(): void {
    if (this.current || this.closing) return;
    const item = this.queue.take();
    if (!item) return;
    this.stoppedByUser = false;
    const abort = new AbortController();
    const done = this.process(item, abort.signal).finally(() => {
      this.current = undefined;
      this.wake();
    });
    this.current = { id: item.id, abort, done };
  }

  stop(id: string): void {
    if (this.current?.id !== id) return;
    this.stoppedByUser = true;
    this.current.abort.abort();
  }

  /** Stops the current run, waits for its cleanup, and leaves its item in the queue. */
  async close(): Promise<void> {
    this.closing = true;
    this.current?.abort.abort();
    await this.current?.done;
  }

  private async process(item: Item, signal: AbortSignal): Promise<void> {
    let result: RunResult;
    try {
      result = await this.runItem(item, signal);
    } catch (error) {
      result = failure(error instanceof Error ? error.message : String(error));
    }
    if (this.closing && !this.stoppedByUser && result.outcome === 'failed') {
      this.queue.interrupted(item.id);
      return;
    }
    this.queue.finish(item.id, result, { pause: result.outcome === 'failed' && !this.stoppedByUser });
  }
}

function failure(reason: string): RunResult {
  return {
    outcome: 'failed', reason, commits: [], stat: '', blocking: [], skippedChecks: [], refusedRequests: [], minutes: 0,
  };
}
