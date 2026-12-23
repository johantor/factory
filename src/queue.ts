import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import type { Feedback, PullRequestState } from './code-host.ts';
import type { Delivery, OpenedPullRequest } from './deliver.ts';
import type { Answer, RunResult } from './run.ts';

export interface Item {
  id: string;
  repo: string;
  workItem?: string;
  title: string;
  brief: string;
  status: 'queued' | 'running' | 'finished';
  addedAt: string;
  finishedAt?: string;
  /** A plan that a person made with crew and approved. */
  plan?: string;
  /** Names the run's folder and containers. */
  runId?: string;
  /** Came from the repo's saved query. */
  fed?: boolean;
  /** How often the factory went down during this item. */
  interruptions: number;
  /** A new item runs this one again. */
  retried?: boolean;
  result?: RunResult;
  delivery?: Delivery;
  pullRequest?: PullRequest;
  /** The run to go on from, with the answers to its questions or the feedback on its pull request. */
  continues?: { runId: string; branch?: string; answers: Answer[]; feedback?: string[] };
}

export interface PullRequest extends OpenedPullRequest {
  url: string;
  state: PullRequestState;
  /** How often feedback sent it back to crew. */
  rounds: number;
  /** Keys of the feedback that crew got. */
  seen: string[];
  /** Why new feedback does not start another round. */
  note?: string;
}

export type NewItem = Pick<Item, 'repo' | 'workItem' | 'brief' | 'plan' | 'continues' | 'fed'>;

interface State {
  paused: boolean;
  /** How many items may run at the same time. */
  parallel: number;
  items: Item[];
  /** Per repo, the work items that are in its query and were queued before. */
  fed: Record<string, string[]>;
}

const MAX_INTERRUPTIONS = 3;
export const MAX_PARALLEL = 8;

/** A request that does not fit the queue's current state. */
export class QueueError extends Error {}

/** The work queue. Every change is on disk before the call returns, so a restart loses nothing. */
export class Queue {
  private readonly file: string;
  private readonly state: State;

  constructor(file: string) {
    this.file = file;
    // A damaged file throws here: starting empty would overwrite what is left of the queue.
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    this.state = { paused: false, parallel: 1, items: [], fed: {}, ...saved };
    for (const item of this.state.items) {
      if (item.delivery?.state !== 'sending') continue;
      item.delivery = { state: 'failed', message: 'The factory stopped while it was sending this' };
    }
  }

  get items(): readonly Item[] {
    return this.state.items;
  }

  get paused(): boolean {
    return this.state.paused;
  }

  get parallel(): number {
    return this.state.parallel;
  }

  get(id: string): Item {
    const item = this.state.items.find((candidate) => candidate.id === id);
    if (!item) throw new QueueError('This item is no longer in the queue');
    return item;
  }

  add(input: NewItem): Item {
    const item: Item = {
      ...input,
      id: randomBytes(6).toString('hex'),
      title: titleOf(input.brief),
      status: 'queued',
      addedAt: new Date().toISOString(),
      interruptions: 0,
    };
    this.state.items.push(item);
    this.markFed(item);
    this.save();
    return item;
  }

  /** Whether the query's item was queued before, or still has to run. */
  wasFed(repo: string, workItem: string): boolean {
    const isOpen = (item: Item) => item.repo === repo && item.workItem === workItem && item.status !== 'finished';
    return (this.state.fed[repo]?.includes(workItem) ?? false) || this.state.items.some(isOpen);
  }

  /** Remembers which of the items that the query finds were taken, and forgets those that left it after their run. */
  keepFed(repo: string, found: string[]): void {
    const open = this.state.items.filter((item) => item.repo === repo && item.status !== 'finished').map((item) => item.workItem ?? '');
    const kept = [...new Set([...found, ...open])].filter((id) => this.wasFed(repo, id));
    if (kept.join() === this.state.fed[repo]?.join()) return;
    this.state.fed[repo] = kept;
    this.save();
  }

  waiting(repo: string): number {
    return this.state.items.filter((item) => item.repo === repo && item.status === 'queued').length;
  }

  edit(id: string, brief: string): void {
    const item = this.queued(id);
    item.brief = brief;
    item.title = titleOf(brief);
    this.save();
  }

  /** Swaps a queued item with the queued item before (-1) or after (1) it. */
  move(id: string, by: -1 | 1): void {
    const item = this.queued(id);
    const queued = this.state.items.filter((candidate) => candidate.status === 'queued');
    const other = queued[queued.indexOf(item) + by];
    if (!other) return;
    const { items } = this.state;
    const [from, to] = [items.indexOf(item), items.indexOf(other)];
    items[from] = other;
    items[to] = item;
    this.save();
  }

  remove(id: string): void {
    const item = this.get(id);
    if (item.status === 'running') throw new QueueError('Stop the run before you remove it');
    if (item.delivery?.state === 'sending') throw new QueueError('Wait until this is sent');
    this.state.items.splice(this.state.items.indexOf(item), 1);
    this.save();
  }

  /** Queues a finished item's brief again. The finished one stays as history, unless it has a pull request to go on with. */
  retry(id: string): Item {
    const item = this.get(id);
    const { repo, workItem, brief, plan, continues, pullRequest, status, delivery } = item;
    if (status !== 'finished') throw new QueueError('This item has not finished yet');
    if (!pullRequest) return this.addAgain(item, { repo, workItem, brief, plan, continues });
    if (pullRequest.state !== 'open' || delivery?.state === 'opened') return this.addAgain(item, { repo, workItem, brief, plan });
    // An unfinished round stays on its own item: two items must not work on one pull request.
    if (delivery?.state === 'sending') throw new QueueError('Wait until this is sent');
    this.goOn(item, continues);
    return item;
  }

  private addAgain(old: Item, input: NewItem): Item {
    old.retried = true;
    return this.add(input);
  }

  /** Queues a blocked item again, first in line, to go on from where it stopped. */
  answer(id: string, answer: string): void {
    const item = this.get(id);
    const { runId, result, continues } = item;
    if (item.status !== 'finished' || result?.outcome !== 'blocked' || !runId) throw new QueueError('This item has no open question');
    if (item.delivery?.state === 'sending') throw new QueueError('Wait until the question is on the work item');
    this.goOn(item, {
      runId,
      branch: result.branch,
      answers: [...(continues?.answers ?? []), { question: result.reason, answer }],
      feedback: continues?.feedback,
    });
  }

  /** Queues a delivered item again, first in line, to work through feedback on its pull request. */
  startRound(id: string, feedback: Feedback[]): void {
    const item = this.get(id);
    const { runId, result, pullRequest } = item;
    if (!pullRequest || !runId) throw new QueueError('This item has no pull request');
    pullRequest.rounds += 1;
    pullRequest.note = undefined;
    pullRequest.seen.push(...feedback.map(({ key }) => key));
    this.goOn(item, { runId, branch: result?.branch, answers: [], feedback: feedback.map(({ text }) => text) });
  }

  updatePullRequest(id: string, change: Partial<Pick<PullRequest, 'state' | 'note'>>): void {
    Object.assign(this.get(id).pullRequest!, change);
    this.save();
  }

  /** Also for an item added by hand: the query may find it as well. */
  private markFed({ repo, workItem }: Item): void {
    const fed = (this.state.fed[repo] ??= []);
    if (workItem && !fed.includes(workItem)) fed.push(workItem);
  }

  private goOn(item: Item, continues: Item['continues']): void {
    item.retried = undefined;
    this.markFed(item);
    item.continues = continues;
    item.status = 'queued';
    item.result = undefined;
    item.delivery = undefined;
    item.finishedAt = undefined;
    const { items } = this.state;
    items.splice(items.indexOf(item), 1);
    const first = items.findIndex((candidate) => candidate.status === 'queued');
    items.splice(first === -1 ? items.length : first, 0, item);
    this.save();
  }

  setDelivery(id: string, delivery: Delivery | undefined): void {
    const item = this.get(id);
    item.delivery = delivery;
    if (delivery?.pullRequest) item.pullRequest = { ...delivery.pullRequest, url: delivery.url!, state: 'open', rounds: 0, seen: [] };
    this.save();
  }

  setPaused(paused: boolean): void {
    this.state.paused = paused;
    this.save();
  }

  /** A lower number lets the current runs finish; it only holds back new ones. */
  setParallel(parallel: number): void {
    if (!Number.isInteger(parallel) || parallel < 1 || parallel > MAX_PARALLEL) {
      throw new QueueError(`Runs at the same time: choose 1 to ${MAX_PARALLEL}`);
    }
    this.state.parallel = parallel;
    this.save();
  }

  /** Marks the first queued item as running, if there is room for it. */
  take(): Item | undefined {
    const item = this.state.items.find((candidate) => candidate.status === 'queued');
    const running = this.state.items.filter((candidate) => candidate.status === 'running').length;
    if (this.paused || !item || running >= this.parallel) return undefined;
    item.status = 'running';
    item.runId = `factory-${item.workItem ?? 'task'}-${randomBytes(4).toString('hex')}`;
    this.save();
    return item;
  }

  /**
   * A failed run pauses the queue: a used-up plan or a broken image would otherwise fail every
   * item after it as well.
   */
  finish(id: string, result: RunResult, options: { pause: boolean; delivery?: Delivery }): void {
    const item = this.get(id);
    item.status = 'finished';
    item.finishedAt = new Date().toISOString();
    item.result = result;
    item.delivery = options.delivery;
    if (options.pause) this.state.paused = true;
    this.save();
  }

  /** Puts a run that the factory's own stop or crash cut off back in its place, up to a limit. */
  interrupted(id: string): void {
    const item = this.get(id);
    item.interruptions += 1;
    item.status = 'queued';
    if (item.interruptions >= MAX_INTERRUPTIONS) this.state.paused = true;
    this.save();
  }

  private queued(id: string): Item {
    const item = this.get(id);
    if (item.status !== 'queued') throw new QueueError('This item has already started');
    return item;
  }

  private save(): void {
    const temporary = `${this.file}.tmp`;
    const handle = openSync(temporary, 'w', 0o600);
    try {
      writeSync(handle, JSON.stringify(this.state, null, 2));
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(temporary, this.file);
  }
}

function titleOf(brief: string): string {
  const line = brief.split('\n').find((candidate) => candidate.trim()) ?? '';
  return line.replace(/^#+\s*/, '').trim().slice(0, 120);
}
