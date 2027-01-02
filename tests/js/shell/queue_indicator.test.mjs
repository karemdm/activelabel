import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const queue = await import('../../../src/activelabel/web/static/js/shell/queue_indicator.js');
const { QUEUE_ROWS, SEEN_KEY, endedTotal, holdQueue, initQueue, loadQueue, rowsFromQueue } = queue;
const { PANEL_OPEN } = await import('../../../src/activelabel/web/static/js/shell/sidebar.js');

setMessages({
  'job.kind.training': 'Training', 'job.kind.export': 'Model export', 'queue.running': 'Running', 'queue.position': 'Waiting · #{n}',
  'queue.waiting': 'Waiting', 'queue.cancel': 'Cancel', 'queue.no_cancel': 'Cannot be cancelled',
}, 'en');

/** Calls fn with the API answering from `answers` by path (a missing path is a 404). */
async function withApi(answers, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = answers[url.split('?')[0]];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? { detail: 'Not Found' }) };
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

test('the queue shows every kind of job that runs or waits (#1624)', () => {
  const kinds = ['similarity', 'clustering', 'uniqueness', 'mistakenness', 'evaluation', 'gradcam', 'batch_prediction', 'dataset_export', 'project_export', 'own_check', 'import_folder'];
  const rows = rowsFromQueue({ items: kinds.map((kind, n) => ({ id: `k${n}`, project_id: 1, kind, status: 'running' })).concat([{ id: 'done', kind: 'export', status: 'done' }]) });
  assert.deepEqual(rows.map((r) => r.kind).sort(), [...kinds].sort());
});

test('from the global queue: its positions, and Cancel through the one cancel route of every job', () => {
  const rows = rowsFromQueue({ items: [
    { id: 'q2', project_id: 1, project_name: 'A', kind: 'training', status: 'queued', position: 1 },
    { id: 'q1', project_id: 1, project_name: 'A', kind: 'export', status: 'running', done: 1, total: 2 },
  ] });
  assert.deepEqual(rows.map((r) => [r.id, r.position, r.cancel]), [['q1', null, '/jobs/q1/cancel'], ['q2', 1, '/jobs/q2/cancel']]);
});

test('#1958: a training row carries its number and data version from the job params', () => {
  const [row] = rowsFromQueue({ items: [{ id: 'q', project_id: 1, kind: 'training', status: 'queued', position: 1, params: { number: 101, version: 2 } }] });
  assert.deepEqual([row.number, row.version], [101, 2]);
  const [other] = rowsFromQueue({ items: [{ id: 'x', project_id: 1, kind: 'export', status: 'running' }] });
  assert.deepEqual([other.number, other.version], [null, null]);
});

test('loadQueue reads the global queue only (no fallback to the activity lists)', async () => {
  const { rows, ended } = await withApi({ '/api/queue': { items: [{ id: 'q', project_id: 1, kind: 'training', status: 'running' }], ended: { 1: 2 } } }, loadQueue);
  assert.deepEqual(rows.map((r) => [r.id, r.cancel]), [['q', '/jobs/q/cancel']]);
  assert.deepEqual(ended, { 1: 2 });
  await assert.rejects(withApi({ '/api/projects': [{ id: 7, name: 'P' }] }, loadQueue), (err) => err.status === 404);
});

/** Waits (a few ms at a time, up to about a second) until `ok()` is true. */
async function until(ok) {
  for (let i = 0; i < 200 && !ok(); i += 1) await settle();
  return ok();
}

test('#860: the button pulses while a job runs, not while the work only waits', async () => {
  document.body.innerHTML = '<button type="button" id="queue-toggle" aria-expanded="false"></button>';
  const button = document.getElementById('queue-toggle');
  let snapshot = { items: [{ id: 'q1', project_id: 1, kind: 'training', status: 'running' }] };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(snapshot) });
  const panel = initQueue();
  try {
    assert.ok(await until(() => button.classList.contains('is-running')));
    assert.equal(button.querySelector('.queue-count').hidden, false);
    snapshot = { items: [{ id: 'q2', project_id: 1, kind: 'training', status: 'queued', position: 1 }] };
    let opened = null;
    document.addEventListener(PANEL_OPEN, (e) => { opened = e.detail.panel; }, { once: true });
    panel.open();
    assert.equal(opened, 'queue');   // the drawer hears it and closes, so the two never overlap
    assert.ok(await until(() => !button.classList.contains('is-running')));
    assert.equal(button.querySelector('.queue-count').textContent, '1');
    panel.close(true);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
  } finally {
    panel.stop();
    globalThis.fetch = real;
  }
});

test('#862: each read of the queue is sent to the page and kept for a screen that listens later', async () => {
  document.body.innerHTML = '<button type="button" id="queue-toggle" aria-expanded="false"></button>';
  let snapshot = { items: [] };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(snapshot) });
  const heard = [];
  const listen = (e) => heard.push(e.detail.rows.map((r) => r.id));
  document.addEventListener(QUEUE_ROWS, listen);
  const panel = initQueue();
  try {
    assert.ok(await until(() => heard.length === 1));
    assert.deepEqual(heard[0], []);
    /* a job that starts after an empty read comes with the next one */
    snapshot = { items: [{ id: 'q9', project_id: 1, kind: 'export', status: 'running' }] };
    panel.open();
    assert.ok(await until(() => heard.length >= 2 && heard[heard.length - 1][0] === 'q9'));
    panel.close(false);
  } finally {
    panel.stop();
    document.removeEventListener(QUEUE_ROWS, listen);
    globalThis.fetch = real;
  }
});

test('#3673: a page that listens to the queue itself asks for the fast read, which starts at once', async () => {
  document.body.innerHTML = '<button type="button" id="queue-toggle" aria-expanded="false"></button>';
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items: [] }) });
  let heard = 0;
  const listen = () => { heard += 1; };
  document.addEventListener(QUEUE_ROWS, listen);
  const panel = initQueue();
  let release = () => {};
  try {
    assert.ok(await until(() => heard === 1));
    release = holdQueue();
    assert.ok(await until(() => heard >= 2), 'the read is not left to the 15 s wait');
    release();
    release();   // giving it back twice changes nothing
  } finally {
    release();
    panel.stop();
    document.removeEventListener(QUEUE_ROWS, listen);
    globalThis.fetch = real;
  }
});

test('#867: the queue keeps the times the scheduler gives', () => {
  const rows = rowsFromQueue({ items: [{ id: 'a', kind: 'training', status: 'running', started: 's', eta_seconds: 5, wait_seconds: null }] });
  assert.deepEqual([rows[0].started, rows[0].eta_seconds, rows[0].wait_seconds], ['s', 5, null]);
});

test('#868: a queue that could not be read says so, not "nothing running"', async () => {
  setMessages({ 'queue.failed': 'Could not read the queue.', 'queue.nothing': 'Nothing running.' }, 'en');
  document.body.innerHTML = '<button type="button" id="queue-toggle" aria-expanded="false"></button>';
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  const panel = initQueue();
  try {
    panel.open();
    assert.ok(await until(() => document.querySelector('.act-menu-note')?.textContent === 'Could not read the queue.'));
    panel.close(false);
  } finally {
    panel.stop();
    globalThis.fetch = real;
  }
});

/** A fetch that answers the queue from `queue()` and the history from `history()`. */
function fakeFetch(queue, history) {
  return async (url) => {
    const body = url.startsWith('/api/queue') ? queue() : history(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
}

test('#1389: a failure after the last opening puts a dot on the button, and opening the popover clears it', async () => {
  document.body.innerHTML = '<button type="button" id="queue-toggle" aria-expanded="false"></button>';
  localStorage.setItem(SEEN_KEY, '2026-12-01T00:00:00+00:00');
  const real = globalThis.fetch;
  const urls = [];
  globalThis.fetch = fakeFetch(() => ({ items: [] }), (url) => {
    urls.push(url);
    return { items: [{ id: 'j1', type: 'map', status: 'failed', when: '2026-12-10T10:00:00+00:00', project_id: 1, project_name: 'Cats' }] };
  });
  const panel = initQueue();
  try {
    assert.ok(await until(() => document.querySelector('.queue-alert') && !document.querySelector('.queue-alert').hidden));
    assert.ok(urls.some((u) => u.includes('status=failed')));
    panel.open();
    assert.equal(document.querySelector('.queue-alert').hidden, true);
    assert.notEqual(localStorage.getItem(SEEN_KEY), '2026-12-01T00:00:00+00:00');
    assert.ok(await until(() => document.querySelector('.act-menu-foot')));
    assert.equal(document.querySelector('.act-menu-foot').getAttribute('href'), '/activity');
    panel.close(false);
  } finally {
    panel.stop();
    globalThis.fetch = real;
  }
});

test('#1389: a failure older than the last opening leaves the button without a dot', async () => {
  document.body.innerHTML = '<button type="button" id="queue-toggle" aria-expanded="false"></button>';
  localStorage.setItem(SEEN_KEY, '2026-12-12T00:00:00+00:00');
  const real = globalThis.fetch;
  let history = 0;
  globalThis.fetch = fakeFetch(() => ({ items: [] }), () => { history += 1; return { items: [{ id: 'j1', type: 'map', status: 'failed', when: '2026-12-10T10:00:00+00:00' }] }; });
  const panel = initQueue();
  try {
    assert.ok(await until(() => history > 0));
    await settle();
    assert.equal(document.querySelector('.queue-alert').hidden, true);
  } finally {
    panel.stop();
    globalThis.fetch = real;
  }
});

test('#2235: a language switch draws an open list again and leaves a closed one empty, so it never keeps the old language', async () => {
  document.body.innerHTML = '<button type="button" id="queue-toggle" aria-expanded="false"></button>';
  localStorage.setItem(SEEN_KEY, '2026-12-12T00:00:00+00:00');
  const real = globalThis.fetch;
  globalThis.fetch = fakeFetch(() => ({ items: [{ id: 'q1', project_id: 1, project_name: 'A', kind: 'training', status: 'running' }] }), () => ({ items: [] }));
  const panel = initQueue();
  const list = () => document.querySelector('.queue-list');
  const switchTo = (running) => {
    setMessages({ 'job.kind.training': 'Training', 'queue.section_running': running, 'queue.cancel': 'Cancel' }, 'en');
    document.dispatchEvent(new CustomEvent('al-language', { detail: { language: 'en' } }));
  };
  try {
    switchTo('Running');
    panel.open();
    assert.ok(await until(() => list().textContent.includes('Running')));
    switchTo('Em andamento');
    assert.ok(list().textContent.includes('Em andamento'), 'the open list is drawn again');
    panel.close(false);
    switchTo('Running');
    assert.equal(list().textContent, '', 'a closed list holds no text of the old language');
    panel.open();
    assert.ok(list().textContent.includes('Running'), 'opening draws it at once');
    panel.close(false);
  } finally {
    panel.stop();
    globalThis.fetch = real;
  }
});

test('the jobs ended count adds the projects: a change says a job ended, even one the rows never showed', () => {
  assert.equal(endedTotal({ 1: 2, 4: 3 }), 5);
  assert.equal(endedTotal({}), 0);
  assert.equal(endedTotal(undefined), 0);
  assert.notEqual(endedTotal({ 1: 2 }), endedTotal({ 1: 3 }));
});

test('#4616: a resumed training counts the epochs it kept and says when the training began', () => {
  const [row] = rowsFromQueue({ items: [{ id: 't', project_id: 1, kind: 'training', status: 'running', done: 9, total: 33, started: '2026-01-01T12:11:00Z', params: { number: 3, kept_epochs: 7, run_started: '2026-01-01T12:06:00Z' } }] });
  assert.deepEqual([row.done, row.total, row.started], [16, 40, '2026-01-01T12:06:00Z']);
  const [fresh] = rowsFromQueue({ items: [{ id: 'f', project_id: 1, kind: 'training', status: 'running', done: 2, total: 10, started: '2026-01-01T12:00:00Z', params: {} }] });
  assert.deepEqual([fresh.done, fresh.total, fresh.started], [2, 10, '2026-01-01T12:00:00Z']);
  const [counting] = rowsFromQueue({ items: [{ id: 'c', project_id: 1, kind: 'training', status: 'running', done: 0, total: 0, params: { kept_epochs: 7 } }] });
  assert.deepEqual([counting.done, counting.total], [0, 0], 'no total yet: the bar stays indeterminate');
});
