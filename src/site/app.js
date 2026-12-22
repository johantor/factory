const REFRESH_MS = 2000;
const STATUS = { pending: 'Waiting', 'in-progress': 'Working', done: 'Done', blocked: 'Blocked' };
const OUTCOME = { go: 'Go', 'no-go': 'No-go', blocked: 'Blocked', failed: 'Failed' };

const $ = (id) => document.getElementById(id);
const form = $('add');
/** Which `details` the user opened, by item and title: a refresh redraws them. */
const opened = new Set();
let drawn = '';
let drawnFeeds = '';

/** Builds an element. Text only ever goes in as text, since briefs and crew's output are untrusted. */
function el(tag, properties = {}, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children.filter(Boolean));
  return element;
}

async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body && { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function showProblem(message) {
  $('problem').textContent = message ?? '';
  $('problem').hidden = !message;
}

/** Runs what a button does, shows its error, and draws the new state. */
async function act(button, work) {
  button.disabled = true;
  try {
    await work();
    showProblem();
  } catch (error) {
    showProblem(error.message);
  } finally {
    button.disabled = false;
  }
  await refresh();
}

function button(label, item, work) {
  const element = el('button', { type: 'button', textContent: label });
  element.setAttribute('aria-label', `${label}: ${item.title}`);
  element.addEventListener('click', () => act(element, work));
  return element;
}

const post = (item, action) => () => api('POST', `/api/items/${item.id}/${action}`);

function fold(item, title, text) {
  return text ? details(item, title, el('pre', { textContent: text })) : undefined;
}

function details(item, title, ...content) {
  const key = `${item.id} ${title}`;
  const element = el('details', { open: opened.has(key) }, el('summary', { textContent: title }), ...content);
  element.addEventListener('toggle', () => (element.open ? opened.add(key) : opened.delete(key)));
  return element;
}

const isImage = (file) => /\.(png|jpe?g|gif)$/i.test(file);

function proof(item) {
  const files = item.result.proof ?? [];
  if (!files.length) return undefined;
  const figures = files.map(({ file, caption }) => {
    const address = `/api/items/${item.id}/proof/${file}?${item.runId}`;
    const link = el('a', { href: address, target: '_blank' },
      isImage(file) ? el('img', { src: address, alt: caption, loading: 'lazy' }) : file);
    return el('figure', {}, el('figcaption', { textContent: caption }), link);
  });
  return details(item, `Proof (${files.length})`, ...figures);
}

function steps(item) {
  const list = item.progress?.steps ?? [];
  if (!list.length) return undefined;
  return el('ul', { className: 'steps' }, ...list.map((step) => el('li', {},
    el('span', { textContent: step.id }),
    el('span', { className: step.status ?? 'pending', textContent: STATUS[step.status ?? 'pending'] ?? step.status }))));
}

function meta(item, ...parts) {
  const text = [item.repo, item.workItem && `work item ${item.workItem}`, ...parts].filter(Boolean).join(' · ');
  return el('p', { className: 'meta', textContent: text });
}

function runningCard(item) {
  const last = item.progress?.log.at(-1)?.slice(9);
  return el('article', {},
    el('h3', { textContent: item.title }),
    meta(item, last),
    pullRequest(item),
    steps(item),
    fold(item, 'What crew is doing', item.progress?.activity.join('\n\n')),
    fold(item, 'Task', item.brief),
    fold(item, 'Plan', item.plan),
    el('div', { className: 'actions' }, button('Stop', item, post(item, 'stop'))));
}

function queuedCard(item, index, all) {
  const up = button('Up', item, post(item, 'up'));
  const down = button('Down', item, post(item, 'down'));
  up.disabled = index === 0;
  down.disabled = index === all.length - 1;
  const edit = el('button', { type: 'button', textContent: 'Edit' });
  edit.setAttribute('aria-label', `Edit: ${item.title}`);
  edit.addEventListener('click', () => openEditor({
    title: 'Edit the task', label: 'What crew should do', save: 'Save', value: item.brief,
    work: (brief) => api('PATCH', `/api/items/${item.id}`, { brief }),
  }));
  return el('li', {}, el('article', {},
    el('h3', { textContent: item.title }),
    meta(item, item.fed && 'from the query', item.plan && 'with a plan', item.continues && (item.continues.answers.length ? 'continues after your answer' : 'works through feedback on its pull request'), item.interruptions && `cut off ${item.interruptions}×, starts over`),
    el('div', { className: 'actions' }, up, down, edit,
      button('Remove', item, () => api('DELETE', `/api/items/${item.id}`)))));
}

function answerButton(item) {
  const element = el('button', { type: 'button', className: 'primary', textContent: 'Answer' });
  element.setAttribute('aria-label', `Answer: ${item.title}`);
  element.addEventListener('click', () => openEditor({
    title: 'Answer the question', text: item.result.reason, label: 'Your answer', save: 'Continue the run', value: '',
    work: (answer) => api('POST', `/api/items/${item.id}/answer`, { answer }),
  }));
  return element;
}

const PULL_REQUEST = { open: 'Pull request', merged: 'Merged pull request', closed: 'Closed pull request' };

function pullRequest({ pullRequest: request, delivery: sent }) {
  // Before 0.6.0 only the delivery had the address.
  if (!request && sent?.url) request = { url: sent.url, state: 'open' };
  if (!request) return undefined;
  const link = el('a', { href: request.url, target: '_blank', rel: 'noreferrer', textContent: PULL_REQUEST[request.state] });
  const more = [request.rounds && `back to crew ${request.rounds}×`, request.note].filter(Boolean).join('. ');
  return el('p', { className: 'reason' }, link, more && ` ${more}`);
}

function delivery({ delivery: sent }) {
  if (!sent || (sent.state === 'opened' && !sent.message)) return undefined;
  if (sent.state === 'sending') return el('p', { className: 'reason', textContent: 'Sending…' });
  return el('p', { className: `reason ${sent.state}`, textContent: sent.message });
}

function finishedCard(item) {
  const canSend = ['held', 'failed'].includes(item.delivery?.state);
  const { result } = item;
  const cost = result.usd === undefined ? undefined : `$${result.usd.toFixed(2)} at API prices`;
  const commits = [result.branch, ...result.commits, '', result.stat].join('\n').trim();
  return el('article', {},
    el('h3', { textContent: item.title }),
    meta(item, new Date(item.finishedAt).toLocaleString(), `${result.minutes} min`, cost),
    el('p', { className: 'reason' },
      el('span', { className: `outcome ${result.outcome}`, textContent: `${OUTCOME[result.outcome]}. ` }), result.reason),
    pullRequest(item),
    delivery(item),
    proof(item),
    fold(item, `Blocking (${result.blocking.length})`, result.blocking.join('\n')),
    fold(item, `Checks that did not run (${result.skippedChecks.length})`, result.skippedChecks.join('\n')),
    fold(item, `Commits (${result.commits.length})`, result.commits.length ? commits : ''),
    fold(item, 'Network requests that did not get out', result.refusedRequests.join('\n')),
    fold(item, 'Log', [...item.progress.log, '', `Folder: ${item.runDir}`].join('\n').trim()),
    fold(item, 'Task', item.brief),
    fold(item, 'Plan', item.plan),
    el('div', { className: 'actions' },
      result.outcome === 'blocked' && answerButton(item),
      canSend && button(item.delivery.state === 'failed' ? 'Try to send it again' : item.pullRequest ? 'Push to the pull request' : 'Push and open pull request', item, post(item, 'deliver')),
      button('Run again', item, post(item, 'retry')),
      button('Remove', item, () => api('DELETE', `/api/items/${item.id}`))));
}

function feedLine({ repo, checkedAt, problem }) {
  const time = new Date(checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return el('p', { className: `reason${problem ? ' held' : ''}`, textContent: `${repo}: checked at ${time}. ${problem ?? ''}` });
}

function draw(state) {
  const by = (status) => state.items.filter((item) => item.status === status);
  const [running, queued, finished] = [by('running'), by('queued'), by('finished').reverse()];
  const fill = (id, cards, empty) => $(id).replaceChildren(...(cards.length ? cards : [el('p', { className: 'empty', textContent: empty })]));

  fill('running', running.map(runningCard), state.paused ? 'The queue is paused.' : 'Nothing is running.');
  fill('queue', queued.map(queuedCard), 'The queue is empty.');
  fill('finished', finished.map(finishedCard), 'Nothing has finished yet.');

  $('summary').textContent = `${state.paused ? 'Paused' : running.length ? `${running.length} running` : 'Idle'}, ${queued.length} in the queue`;
  $('pause').hidden = false;
  $('pause').textContent = state.paused ? 'Resume the queue' : 'Pause';
  $('pause').dataset.action = state.paused ? 'resume' : 'pause';

  $('parallel-label').hidden = false;
  $('parallel').replaceChildren(...Array.from({ length: state.maxParallel }, (_, index) => new Option(index + 1)));
  $('parallel').value = state.parallel;

  const chosen = form.repo.value;
  form.repo.replaceChildren(...state.repos.map((name) => el('option', { textContent: name, value: name })));
  if (state.repos.includes(chosen)) form.repo.value = chosen;
  if (!state.repos.length) showProblem('There are no repositories yet. Add a folder with a factory.yml under repos in the factory folder.');
}

async function refresh() {
  try {
    const { feeds, ...state } = await api('GET', '/api/state');
    const [text, feedsText] = [JSON.stringify(state), JSON.stringify(feeds)];
    // An unchanged part is left alone, so a refresh does not take the focus or a text selection.
    if (text !== drawn) draw(state);
    drawn = text;
    if (feedsText !== drawnFeeds) {
      $('feeds').replaceChildren(...feeds.map(feedLine));
      $('check').hidden = !feeds.length;
    }
    drawnFeeds = feedsText;
  } catch (error) {
    drawn = '';
    $('summary').textContent = error instanceof TypeError ? 'The factory does not answer. Is it running?' : error.message;
  }
}

/** Asks for a text. Outside the page's cards, so a refresh does not touch what is being typed. */
function openEditor({ title, text = '', label, save, value, work }) {
  const editor = $('editor');
  const field = editor.querySelector('textarea');
  $('editor-title').textContent = title;
  $('editor-text').textContent = text;
  $('editor-text').hidden = !text;
  $('editor-label').textContent = label;
  editor.querySelector('.primary').textContent = save;
  field.value = value;
  editor.returnValue = '';
  editor.onclose = () => {
    if (editor.returnValue === 'save') act(editor.querySelector('.primary'), () => work(field.value));
  };
  editor.showModal();
}

$('pause').addEventListener('click', () => act($('pause'), () => api('POST', `/api/${$('pause').dataset.action}`)));

$('check').addEventListener('click', () => act($('check'), () => api('POST', '/api/feed')));

$('parallel').addEventListener('change', () => act($('parallel'), () => api('POST', '/api/parallel', { parallel: $('parallel').value })));

$('fetch').addEventListener('click', () => act($('fetch'), async () => {
  const { brief } = await api('POST', '/api/brief', { repo: form.repo.value, workItem: form.workItem.value });
  form.brief.value = brief;
}));

form.addEventListener('submit', (event) => {
  event.preventDefault();
  act(form.querySelector('.primary'), async () => {
    await api('POST', '/api/items', { repo: form.repo.value, workItem: form.workItem.value, brief: form.brief.value, plan: form.plan.value });
    form.workItem.value = '';
    form.brief.value = '';
    form.plan.value = '';
  });
});

await refresh();
setInterval(refresh, REFRESH_MS);
