import { patchChildren } from './patch.js';
import { ago, NEED, needOf } from './status.js';

const REFRESH_MS = 2000;
const TOAST_MS = 3000;
const STATUS = { pending: 'Waiting', 'in-progress': 'Working', done: 'Done', blocked: 'Blocked' };
const OUTCOME = { go: 'Go', 'no-go': 'No-go', blocked: 'Blocked', failed: 'Failed' };
const PULL_REQUEST = { open: 'Pull request', merged: 'Merged pull request', closed: 'Closed pull request' };

const $ = (id) => document.getElementById(id);
const form = $('add').elements;
/** Items whose details are open. By item, since a card moves to another column. */
const opened = new Set();
/** The same for the folds inside them. */
const openFolds = new Set();
/** What the page shows now. */
let last;
let drawn = '';
let asked = 0;
let answered = 0;

/** Builds an element. Text only ever goes in as text, since briefs and crew's output are untrusted. */
function el(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== false) element.setAttribute(name, value);
  }
  element.append(...children.filter(Boolean));
  return element;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body && { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  }).catch(() => {
    throw new Error('The factory does not answer. Is it running?');
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function showProblem(message = '') {
  $('problem').hidden = !message;
  $('problem').querySelector('span').textContent = message;
}

function toast(message) {
  $('toast').textContent = message;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($('toast').textContent = ''), TOAST_MS);
}

/** Runs what a control does, shows its error next to it, and draws the new state. */
async function act(control, work) {
  // Not `disabled`: that would take the focus away.
  if (control.getAttribute('aria-busy') === 'true') return;
  control.setAttribute('aria-busy', 'true');
  // The page behind an open dialog is out of reach, its messages too.
  const dialog = control.closest('dialog');
  const show = (message = '') => (dialog?.open ? (dialog.querySelector('.problem').textContent = message) : showProblem(message));
  try {
    await work();
    show();
  } catch (error) {
    show(error.message);
  } finally {
    control.removeAttribute('aria-busy');
  }
  await refresh();
}

/* Cards. Each button names its action; one listener on the page runs it, so a redraw can keep the button. */

function button(action, iconName, label, item, { style = '', iconOnly = false, off = false, expanded, controls } = {}) {
  return el('button', {
    type: 'button', class: `button ${style}${iconOnly ? ' round' : ''}`, 'data-action': action, 'data-key': action,
    'aria-label': item ? `${label}: ${item.title}` : undefined, title: iconOnly && label,
    'aria-disabled': off && 'true', 'aria-expanded': expanded, 'aria-controls': controls,
  }, icon(iconName), !iconOnly && label);
}

/** The count stays out of the key: it changes while the fold is open. */
function fold(item, title, count, ...content) {
  return el('details', { 'data-key': title, open: openFolds.has(`${item.id} ${title}`) && '' },
    el('summary', {}, count === undefined ? title : `${title} (${count})`), ...content);
}

function text(item, title, value, count) {
  // Focusable, so that the keyboard can scroll it.
  return value && fold(item, title, count, el('pre', { tabindex: 0 }, value));
}

/** The button for the details, and the details while they are open. */
function more(item, ...parts) {
  const isOpen = opened.has(item.id);
  const id = `more-${item.id}`;
  return [
    button('more', 'chevron', 'Details', item, { iconOnly: true, expanded: String(isOpen), controls: isOpen ? id : undefined }),
    isOpen && el('div', { class: 'more', id, 'data-key': 'more' }, ...parts),
  ];
}

function card(item, state, { label, badge, time, body, actions, icons, panel }) {
  return el('li', { class: 'card', 'data-state': state, 'data-id': item.id, 'data-key': item.id },
    label && el('p', { class: 'card-head', 'data-key': 'head' },
      el('span', { class: 'dot', 'data-key': 'dot' }), el('strong', {}, label), badge && el('span', { class: 'badge', 'data-key': 'badge' }, badge),
      time && el('span', { class: 'time', 'data-key': 'time' }, time)),
    el('h3', {}, item.title),
    ...body,
    el('div', { class: 'actions', 'data-key': 'actions' }, ...actions, el('div', { class: 'icons', 'data-key': 'icons' }, ...icons)),
    panel);
}

function chip(iconName, value, name) {
  return value && el('span', { class: `chip ${iconName}`, 'data-key': iconName }, icon(iconName), name && el('span', { class: 'sr-only', 'data-key': 'name' }, name), el('span', {}, value));
}

function chips(item, ...parts) {
  return el('p', { class: 'chips', 'data-key': 'chips' }, chip('folder', item.repo), chip('ticket', item.workItem, 'work item '), ...parts);
}

function facts(...parts) {
  const known = parts.filter(Boolean);
  return known.length > 0 && el('p', { class: 'facts', 'data-key': 'facts' }, known.join('. '));
}

const steps = (item) => item.progress?.steps ?? [];
const statusOf = (step) => step.status ?? 'pending';

/** One part of the bar for each step, and a line for each step that crew works on. */
function progress(item) {
  const all = steps(item);
  if (!all.length) return undefined;
  const count = all.filter((step) => step.status === 'done').length;
  const now = all.filter((step) => ['in-progress', 'blocked'].includes(step.status));
  return el('div', { class: 'progress', 'data-key': 'progress' },
    el('p', {}, `${count} of ${all.length} steps done`),
    el('div', { class: 'segments', 'aria-hidden': 'true' }, ...all.map((step) => el('i', { class: statusOf(step) }))),
    ...now.map((step) => el('p', { class: `worker ${step.status}`, 'data-key': step.id },
      el('span', { class: 'dot' }), el('strong', {}, step.id), el('span', { class: 'mono', 'data-key': 'worker' }, step.status === 'blocked' ? 'blocked' : step.worker ?? ''))));
}

function stepList(item) {
  const all = steps(item);
  return all.length > 0 && fold(item, 'Steps', all.length, el('ol', { class: 'steps' },
    ...all.map((step) => el('li', {}, el('span', {}, step.id), el('span', { class: `status ${statusOf(step)}`, 'data-key': 'status' }, STATUS[statusOf(step)])))));
}

function pullRequestOf({ pullRequest, delivery }) {
  // Before 0.6.0 only the delivery had the address.
  return pullRequest ?? (delivery?.url && { url: delivery.url, state: 'open' });
}

function pullRequestLink(item) {
  const request = pullRequestOf(item);
  return request && el('a', {
    class: `button${request.state === 'open' ? ' soft' : ''}`, href: request.url, target: '_blank', rel: 'noreferrer', 'data-action': 'pull-request', 'data-key': 'pull-request',
    'aria-label': `${PULL_REQUEST[request.state]}: ${item.title}`,
  }, PULL_REQUEST[request.state], icon('out'));
}

const roundsOf = (item) => item.pullRequest?.rounds > 0 && `Back to crew ${item.pullRequest.rounds}×`;

function runningCard(item) {
  const { log = [], activity = [] } = item.progress ?? {};
  const last = activity.at(-1);
  const [toggle, panel] = more(item,
    stepList(item),
    text(item, 'What crew is doing', activity.join('\n\n')),
    text(item, 'Task', item.brief),
    text(item, 'Plan', item.plan));
  return card(item, 'working', {
    label: log.at(-1)?.slice(9) ?? 'Starting',
    body: [
      chips(item),
      facts(roundsOf(item)),
      progress(item),
      last && el('p', { class: 'quote clamp', 'data-key': 'activity' }, last),
    ],
    actions: [pullRequestLink(item), button('stop', 'stop', 'Stop', item)],
    icons: [toggle],
    panel,
  });
}

function queuedCard(item, index, all) {
  return card(item, 'queued', {
    body: [
      chips(item),
      facts(
        item.continues && (item.continues.answers.length ? 'Continues after your answer' : 'Works through feedback on its pull request'),
        item.fed && 'From the query', item.plan && 'With a plan', item.interruptions > 0 && `Cut off ${item.interruptions}×, starts over`),
    ],
    actions: [button('edit', 'edit', 'Edit', item)],
    icons: [
      button('up', 'up', 'Up', item, { iconOnly: true, off: index === 0 }),
      button('down', 'down', 'Down', item, { iconOnly: true, off: index === all.length - 1 }),
      button('remove', 'remove', 'Remove', item, { iconOnly: true }),
    ],
  });
}

const isImage = (file) => /\.(png|jpe?g|gif)$/i.test(file);

function proof(item) {
  const files = item.result.proof ?? [];
  return files.length > 0 && el('ul', { class: 'proof', role: 'list', 'data-key': 'proof', 'aria-label': 'Proof' }, ...files.map(({ file, caption }) => {
    const address = `/api/items/${item.id}/proof/${file}?${item.runId}`;
    return el('li', { 'data-key': file }, el('a', { href: address, target: '_blank', 'data-action': `proof-${file}` },
      isImage(file) ? el('img', { src: address, alt: '', loading: 'lazy' }) : el('span', { class: 'file' }, icon('file'), el('span', { class: 'mono' }, file)),
      el('span', { class: 'caption', 'data-key': 'caption' }, caption)));
  }));
}

const problemList = (list) => el('ul', { class: 'problems', 'data-key': 'problems' }, ...list.map((line) => el('li', {}, line)));

/** Why the item needs a person, when that is not the result's own reason. */
function askOf(item, need) {
  if (need === 'approval' || need === 'unsent') return item.delivery.message;
  if (need === 'feedback') return item.pullRequest.note;
  return undefined;
}

function deliverLabel({ delivery, pullRequest }) {
  if (delivery.state === 'failed') return 'Try to send it again';
  return pullRequest ? 'Push to the pull request' : 'Push and open pull request';
}

function finishedCard(item, need) {
  const { result, delivery, pullRequest } = item;
  const isSending = delivery?.state === 'sending';
  const isClosed = pullRequest ? pullRequest.state !== 'open' : result.outcome !== 'go';
  const state = need ? 'needs' : isSending ? 'working' : isClosed ? 'closed' : 'turn';
  const outcome = OUTCOME[result.outcome];
  const label = isSending ? 'Sending…' : need ? NEED[need] : outcome;
  const ask = askOf(item, need);
  const canSend = ['held', 'failed'].includes(delivery?.state);
  // The same words as on the card would only repeat them.
  const message = delivery?.message !== ask && delivery?.message;
  const showsBlocking = need === 'no-go' && result.blocking.length > 0;
  const isAnswerable = result.outcome === 'blocked';
  const commits = [result.branch, ...result.commits, '', result.stat].join('\n').trim();

  const [toggle, panel] = more(item,
    el('p', { class: 'facts', 'data-key': 'when' }, `Finished ${new Date(item.finishedAt).toLocaleString()}`),
    isClosed && !need && proof(item),
    !showsBlocking && result.blocking.length > 0 && fold(item, 'Blocking', result.blocking.length, problemList(result.blocking)),
    result.skippedChecks.length > 0 && fold(item, 'Checks that did not run', result.skippedChecks.length, problemList(result.skippedChecks)),
    result.commits.length > 0 && text(item, 'Commits', commits, result.commits.length),
    text(item, 'Network requests that did not get out', result.refusedRequests.join('\n')),
    text(item, 'Log', [...item.progress.log, '', `Folder: ${item.runDir}`].join('\n').trim()),
    text(item, 'Task', item.brief),
    text(item, 'Plan', item.plan));

  return card(item, state, {
    label, badge: label !== outcome && need !== 'question' && outcome, time: ago(item.finishedAt),
    body: [
      chips(item, chip('clock', `${result.minutes} min`), result.usd !== undefined && el('span', { class: 'chip', 'data-key': 'cost' }, `$${result.usd.toFixed(2)} at API prices`)),
      result.reason && el('p', { class: `quote${need && !ask ? '' : ' clamp'}${ask ? ' quiet' : ''}`, 'data-key': 'reason' }, result.reason),
      showsBlocking && problemList(result.blocking),
      ask && el('p', { class: 'quote', 'data-key': 'ask' }, ask),
      facts(roundsOf(item), result.skippedChecks.length > 0 && `${result.skippedChecks.length} ${result.skippedChecks.length === 1 ? 'check' : 'checks'} did not run`, message),
      (need || !isClosed) && proof(item),
    ],
    actions: [
      isAnswerable && button('answer', 'answer', 'Answer', item, { style: need === 'question' ? 'filled' : '' }),
      canSend && button('deliver', 'send', deliverLabel(item), item, { style: need === 'question' ? '' : 'filled' }),
      pullRequestLink(item),
      button('retry', 'again', 'Run again', item, { style: need === 'failed' ? 'filled' : '' }),
    ],
    icons: [toggle, button('remove', 'remove', 'Remove', item, { iconOnly: true })],
    panel,
  });
}

/** Something that needs a person and is not an item. */
function notice(id, label, message, ...actions) {
  return el('li', { class: 'card', 'data-state': 'needs', 'data-id': id, 'data-key': id },
    el('p', { class: 'card-head' }, el('span', { class: 'dot' }), el('strong', {}, label)),
    el('p', { class: 'message' }, message),
    actions.length > 0 && el('div', { class: 'actions' }, ...actions));
}

function feedLines(feeds) {
  const time = ({ checkedAt }) => new Date(checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return feeds.map((feed) => el('p', { class: `feed${feed.problem ? ' bad' : ''}`, 'data-key': feed.repo },
    el('strong', {}, feed.repo), ` checked at ${time(feed)}${feed.problem ? `. ${feed.problem}` : ''}`));
}

function fill(id, cards, empty, emptyIcon) {
  const content = cards.length
    ? el('ol', { class: 'list', role: 'list' }, ...cards)
    : el('p', { class: 'empty' }, emptyIcon && icon(emptyIcon), empty);
  patchChildren($(id), [content]);
  $(`${id}-count`).textContent = cards.length || '';
  document.querySelector(`.jump [data-column="${id}"] b`).textContent = cards.length;
  for (const element of document.querySelectorAll(`[data-column="${id}"]`)) element.toggleAttribute('data-empty', !cards.length);
}

function draw(state) {
  const by = (status) => state.items.filter((item) => item.status === status);
  const [running, queued, finished] = [by('running'), by('queued'), by('finished').sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : -1))];
  const needs = new Map(finished.map((item) => [item, needOf(item)]));
  const waiting = finished.filter((item) => needs.get(item));
  const notices = [
    !state.repos.length && notice('no-repos', 'No repositories yet', 'Run factory init with the address of a repository, on the computer that runs the factory.'),
    state.paused && notice('paused', 'The queue is paused', 'No new run starts. A failed run pauses the queue too, so look at that one before you resume.', button('resume', 'resume', 'Resume the queue', undefined, { style: 'filled' })),
  ].filter(Boolean);
  last = state;

  keepFocus(() => {
    fill('needs', [...notices, ...waiting.map((item) => finishedCard(item, needs.get(item)))], 'Nothing needs you.', 'check');
    fill('running', running.map(runningCard), 'Nothing is running.');
    fill('queue', queued.map(queuedCard), 'The queue is empty.');
    fill('finished', finished.filter((item) => !needs.get(item)).map((item) => finishedCard(item)), 'Nothing has finished yet.');
    patchChildren($('feeds'), feedLines(state.feeds));
  });
  $('check').hidden = !state.feeds.length;

  const count = notices.length + waiting.length;
  document.title = count ? `(${count}) factory` : 'factory';

  $('pause').hidden = false;
  $('pause').dataset.action = state.paused ? 'resume' : 'pause';
  patchChildren($('pause'), [icon($('pause').dataset.action), document.createTextNode(state.paused ? 'Resume' : 'Pause')]);

  $('parallel-label').hidden = false;
  if (!$('parallel').options.length) $('parallel').append(...Array.from({ length: state.maxParallel }, (_, index) => new Option(index + 1)));
  if (document.activeElement !== $('parallel')) $('parallel').value = state.parallel;

  const chosen = form.repo.value;
  if (state.repos.join('\n') === [...form.repo.options].map(({ value }) => value).join('\n')) return;
  form.repo.replaceChildren(...state.repos.map((name) => new Option(name, name)));
  if (state.repos.includes(chosen)) form.repo.value = chosen;
}

/** Not in `draw`, which also runs while the factory does not answer. */
function summarize({ items, paused }) {
  const count = (status) => items.filter((item) => item.status === status).length;
  setText($('summary'), `${paused ? 'Paused' : count('running') ? `${count('running')} running` : 'Idle'}, ${count('queued')} next`);
  $('summary').dataset.state = paused ? 'paused' : 'on';
}

/** A status region is read out on every change of its text, also to the same words. */
function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

/** A card that moves or leaves takes the focus with it: gives it back to the same button, or to the column's title. */
function keepFocus(work) {
  const before = document.activeElement;
  const id = before?.closest('.card')?.dataset.id;
  const heading = before?.closest('section')?.querySelector('h2');
  work();
  if (!id || document.activeElement === before) return;
  const same = before.isConnected ? before : [...document.querySelectorAll(`.card[data-id="${id}"] [data-action]`)].find((element) => element.dataset.action === before.dataset.action);
  (same ?? heading).focus({ preventScroll: true });
}

async function refresh() {
  const turn = ++asked;
  try {
    const state = await api('GET', '/api/state');
    if (turn < answered) return; // A later question was answered first.
    answered = turn;
    // The minute is part of it, since the cards say how long ago a run finished.
    const key = JSON.stringify([state, [...opened], Math.floor(Date.now() / 60_000)]);
    if (key !== drawn) {
      draw(state);
      summarize(state);
    }
    drawn = key;
  } catch (error) {
    drawn = '';
    $('summary').dataset.state = 'off';
    setText($('summary'), error.message);
  }
}

/* What the buttons do */

const post = (action, done) => async ({ id }) => {
  await api('POST', `/api/items/${id}/${action}`);
  if (done) toast(done);
};

const ACTIONS = {
  pause: () => api('POST', '/api/pause'),
  resume: () => api('POST', '/api/resume'),
  up: post('up'),
  down: post('down'),
  stop: post('stop', 'Stopping the run'),
  deliver: post('deliver'),
  retry: post('retry', 'Added to the queue'),
  remove: ({ id }) => api('DELETE', `/api/items/${id}`),
};

const DIALOGS = {
  edit: (item) => openEditor({
    title: 'Edit the task', label: 'What crew should do', save: 'Save', value: item.brief,
    work: (brief) => api('PATCH', `/api/items/${item.id}`, { brief }),
  }),
  answer: (item) => openEditor({
    title: 'Answer the question', text: item.result.reason, label: 'Your answer', save: 'Continue the run',
    work: (answer) => api('POST', `/api/items/${item.id}/answer`, { answer }),
  }),
};

document.addEventListener('click', (event) => {
  const control = event.target.closest('button[data-action]');
  if (!control || control.getAttribute('aria-disabled') === 'true') return;
  const { action } = control.dataset;
  const item = last?.items.find(({ id }) => id === control.closest('.card')?.dataset.id);
  if (action === 'more') {
    if (!opened.delete(item.id)) opened.add(item.id);
    draw(last); // Not a refresh: this also works while the factory does not answer.
  } else if (DIALOGS[action]) DIALOGS[action](item);
  else act(control, () => ACTIONS[action](item));
});

// `toggle` does not bubble.
document.addEventListener('toggle', ({ target }) => {
  const card = target.closest?.('details') && target.closest('.card');
  if (card) openFolds[target.open ? 'add' : 'delete'](`${card.dataset.id} ${target.dataset.key}`);
}, true);

/** Asks for a text. It stays open until the text is saved, so an error does not lose it. */
function openEditor({ title, text = '', label, save, value = '', work }) {
  const editor = $('editor');
  const field = editor.querySelector('textarea');
  $('editor-title').textContent = title;
  $('editor-text').textContent = text;
  $('editor-text').hidden = !text;
  $('editor-label').textContent = label;
  $('editor-save').textContent = save;
  editor.querySelector('.problem').textContent = '';
  field.value = value;
  editor.querySelector('form').onsubmit = (event) => {
    event.preventDefault();
    act($('editor-save'), async () => {
      await work(field.value);
      editor.close();
    });
  };
  editor.showModal();
  field.focus();
}

for (const control of document.querySelectorAll('[data-close]')) {
  control.addEventListener('click', () => control.closest('dialog').close());
}

$('open-add').addEventListener('click', () => {
  $('add-dialog').querySelector('.problem').textContent = '';
  $('add-dialog').showModal();
});

$('problem').querySelector('button').addEventListener('click', () => showProblem());

$('check').addEventListener('click', () => act($('check'), async () => {
  await api('POST', '/api/feed');
  toast('Checked for new work');
}));

// One after the other, so that a quick second choice is the one that counts.
let choosing = Promise.resolve();
$('parallel').addEventListener('change', () => {
  const parallel = $('parallel').value;
  choosing = choosing.then(() => act($('parallel'), () => api('POST', '/api/parallel', { parallel }).catch((error) => {
    $('parallel').value = last.parallel;
    throw error;
  })));
});

$('fetch').addEventListener('click', () => act($('fetch'), async () => {
  const { brief } = await api('POST', '/api/brief', { repo: form.repo.value, workItem: form.workItem.value });
  form.brief.value = brief;
}));

$('add').addEventListener('submit', (event) => {
  event.preventDefault();
  act($('add').querySelector('[type="submit"]'), async () => {
    await api('POST', '/api/items', { repo: form.repo.value, workItem: form.workItem.value, brief: form.brief.value, plan: form.plan.value });
    form.workItem.value = '';
    form.brief.value = '';
    form.plan.value = '';
    $('add-dialog').close();
    toast('Added to the queue');
  });
});

const themes = document.querySelectorAll('[data-theme-choice]');

function showTheme() {
  const choice = document.documentElement.dataset.theme ?? 'auto';
  for (const control of themes) control.setAttribute('aria-pressed', String(control.dataset.themeChoice === choice));
}

for (const control of themes) {
  control.addEventListener('click', () => {
    const { themeChoice: choice } = control.dataset;
    if (choice === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = choice;
    showTheme();
    try {
      if (choice === 'auto') localStorage.removeItem('factory-theme');
      else localStorage.setItem('factory-theme', choice);
    } catch {
      // Storage is blocked: the choice lasts as long as the page.
    }
  });
}

showTheme();
await refresh();
setInterval(refresh, REFRESH_MS);
