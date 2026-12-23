/** What a finished item asks of a person, by the word that its card shows. */
export const NEED = {
  question: 'Question',
  approval: 'Waits for approval',
  unsent: 'Not sent',
  feedback: 'Needs a person',
  failed: 'Failed',
  'no-go': 'No-go',
};

/** What run.ts gives as the reason after Stop. The person who pressed it knows. */
const STOPPED = 'Stopped by the user';

/** @returns {keyof typeof NEED | undefined} Undefined when nobody has to do anything. */
export function needOf(item, items) {
  const { status, delivery, pullRequest, result } = item;
  if (status !== 'finished' || delivery?.state === 'sending') return undefined;
  if (pullRequest && pullRequest.state !== 'open') return undefined;
  const isOpen = !wasRunAgain(item, items);
  if (result.outcome === 'blocked' && isOpen) return 'question';
  if (delivery?.state === 'held') return 'approval';
  if (delivery?.state === 'failed') return 'unsent';
  if (pullRequest?.note) return 'feedback';
  if (result.outcome === 'failed' && isOpen && result.reason !== STOPPED) return 'failed';
  if (result.outcome === 'no-go' && isOpen) return 'no-go';
  return undefined;
}

/** Run again queues a copy and keeps the old item as history. */
function wasRunAgain({ repo, brief, finishedAt }, items) {
  return items.some((other) => other.repo === repo && other.brief === brief && other.addedAt > finishedAt);
}

/** A time as the distance from now, and past a day as the date. */
export function ago(time, now = Date.now()) {
  const minutes = Math.floor((now - Date.parse(time)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
