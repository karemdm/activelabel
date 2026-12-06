import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const queue = await import('../../../src/activelabel/web/static/js/cv/queue.js');
const { HEAVY_KINDS, QUEUE_ROWS, initQueue, loadQueue, queueRow, queueRows, rowsFromQueue } = queue;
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

test('the queue shows the heavy kinds of work only', () => {
  assert.deepEqual(HEAVY_KINDS, ['training', 'preannotate', 'analyze', 'export', 'box_masks']);
});

test('from the global queue: its positions, and Cancel through the one cancel route of every job', () => {
  const rows = rowsFromQueue({ items: [
    { id: 'q2', project_id: 1, project_name: 'A', kind: 'training', status: 'queued', position: 1 },
    { id: 'q1', project_id: 1, project_name: 'A', kind: 'export', status: 'running', done: 1, total: 2 },
    { id: 'q0', project_id: 1, kind: 'import_folder', status: 'running' },
  ] });
  assert.deepEqual(rows.map((r) => [r.id, r.position, r.cancel]), [['q1', null, '/jobs/q1/cancel'], ['q2', 1, '/jobs/q2/cancel']]);
});

test('loadQueue reads the global queue only (no fallback to the activity lists)', async () => {
  const rows = await withApi({ '/api/queue': { items: [{ id: 'q', project_id: 1, kind: 'training', status: 'running' }] } }, loadQueue);
  assert.deepEqual(rows.map((r) => [r.id, r.cancel]), [['q', '/jobs/q/cancel']]);
  await assert.rejects(withApi({ '/api/projects': [{ id: 7, name: 'P' }] }, loadQueue), (err) => err.status === 404);
});

test('a row names the work, links to its project step, says where it is and offers Cancel', () => {
  const seen = [];
  const row = queueRow({ id: 'j', project_id: 3, project_name: 'Cats', kind: 'training', status: 'queued', position: 2, done: 0, total: 0, message: '', cancel: '/x' }, (r) => seen.push(r.id));
  assert.equal(row.querySelector('a').getAttribute('href'), '/projects/3#training');
  assert.match(row.textContent, /Training.*Cats.*Waiting · #2/);
  assert.ok(row.querySelector('.status-badge.tone-neutral[data-status="queued"]'));
  row.querySelector('[data-act="cancel"]').click();
  assert.deepEqual(seen, ['j']);
  const running = queueRow({ id: 'e', project_id: 3, project_name: 'Cats', kind: 'export', status: 'running', done: 1, total: 4, message: '', cancel: null }, () => {});
  assert.ok(running.querySelector('[role="progressbar"]'));
  assert.match(running.textContent, /Cannot be cancelled/);
});

/** Waits (a few ms at a time, up to about a second) until `ok()` is true. */
async function until(ok) {
  for (let i = 0; i < 200 && !ok(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  return ok();
}

test('#860: the queue row of the sidebar has a dot while a job runs, none while the work only waits', async () => {
  document.body.innerHTML = '<aside id="sidebar"><button type="button" id="queue-toggle" aria-expanded="false"></button></aside>';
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
    assert.equal(document.activeElement, button);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
  } finally {
    panel.stop();
    globalThis.fetch = real;
  }
});

test('#862: each read of the queue is sent to the page and kept for a screen that listens later', async () => {
  document.body.innerHTML = '<aside id="sidebar"><button type="button" id="queue-toggle" aria-expanded="false"></button></aside>';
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
    assert.deepEqual(queueRows(), []);
    /* a job that starts after an empty read comes with the next one */
    snapshot = { items: [{ id: 'q9', project_id: 1, kind: 'export', status: 'running' }] };
    panel.open();
    assert.ok(await until(() => heard.length >= 2 && heard[heard.length - 1][0] === 'q9'));
    assert.deepEqual(queueRows().map((r) => r.id), ['q9']);
    panel.close(false);
  } finally {
    panel.stop();
    document.removeEventListener(QUEUE_ROWS, listen);
    globalThis.fetch = real;
  }
});

test('#867: the queue is a table with status, progress and time', () => {
  setMessages({
    'job.kind.training': 'Training', 'queue.running': 'Running', 'queue.position': 'Waiting · #{n}', 'queue.cancel': 'Cancel',
    'queue.col_job': 'Job', 'queue.col_status': 'Status', 'queue.col_progress': 'Progress', 'queue.col_time': 'Time', 'queue.col_actions': 'Actions',
    'queue.eta': '{d} left', 'queue.wait': 'starts in {d}', 'tr.est_min': 'about {m} min',
  }, 'en');
  const now = Date.parse('2026-12-06T10:10:05Z');
  const running = { id: 'r', project_id: 3, project_name: 'Cats', kind: 'training', status: 'running', done: 3, total: 10, message: '', cancel: '/x', started: '2026-12-06T10:06:00Z', eta_seconds: 600, wait_seconds: null };
  const waiting = { id: 'w', project_id: 3, project_name: 'Cats', kind: 'training', status: 'queued', position: 1, done: 0, total: 0, message: '', cancel: '/y', started: '', eta_seconds: null, wait_seconds: 600 };
  const table = queue.queueTable([running, waiting], () => {}, now);
  assert.deepEqual([...table.querySelectorAll('thead th')].map((th) => th.textContent), ['Job', 'Status', 'Progress', 'Time', 'Actions']);
  const [r, w] = table.querySelectorAll('tbody tr');
  assert.equal(r.querySelector('th[scope="row"] a').getAttribute('href'), '/projects/3#training');
  assert.ok(r.querySelector('[role="progressbar"]'));
  assert.equal(r.querySelector('.queue-count-text').textContent, '3 / 10');
  assert.equal(r.querySelector('.queue-clock').textContent, '4:05');
  assert.match(r.querySelector('.queue-time').textContent, /about 10 min left/);
  assert.equal(w.querySelector('[role="progressbar"]'), null);
  assert.match(w.querySelector('.queue-time').textContent, /starts in about 10 min/);
  assert.deepEqual([...r.querySelectorAll('td[data-label]')].map((td) => td.dataset.label), ['Status', 'Progress', 'Time']);
});

test('#867: clockText reads minutes and seconds, and hours from an hour on', () => {
  assert.equal(queue.clockText(0), '0:00');
  assert.equal(queue.clockText(65.9), '1:05');
  assert.equal(queue.clockText(3729), '1:02:09');
  assert.equal(queue.clockText(-3), '0:00');
});

test('#867: the queue keeps the times the scheduler gives', () => {
  const rows = rowsFromQueue({ items: [{ id: 'a', kind: 'training', status: 'running', started: 's', eta_seconds: 5, wait_seconds: null }] });
  assert.deepEqual([rows[0].started, rows[0].eta_seconds, rows[0].wait_seconds], ['s', 5, null]);
});

test('#868: a queue that could not be read says so, not "nothing running"', async () => {
  setMessages({ 'queue.failed': 'Could not read the queue.', 'queue.empty': 'Nothing running.' }, 'en');
  document.body.innerHTML = '<aside id="sidebar"><button type="button" id="queue-toggle" aria-expanded="false"></button></aside>';
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  const panel = initQueue();
  try {
    panel.open();
    assert.ok(await until(() => document.querySelector('.queue-failed')));
    assert.equal(document.querySelector('.queue-failed').textContent, 'Could not read the queue.');
    panel.close(false);
  } finally {
    panel.stop();
    globalThis.fetch = real;
  }
});
