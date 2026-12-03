import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const queue = await import('../../../src/activelabel/web/static/js/cv/queue.js');
const { HEAVY_KINDS, loadQueue, queueRow, rowsFromQueue } = queue;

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
