import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, history: window.history, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { stepPosition, runningPanel } = await import('../../../src/activelabel/web/static/js/pages/activity_running.js');
const { PAGE, historyPath, historyPanel } = await import('../../../src/activelabel/web/static/js/pages/activity_history.js');

setMessages({
  'activity.tab_running': 'Running', 'activity.running_empty': 'Nothing running.', 'activity.history_empty': 'No events.', 'activity.clear_filters': 'Clear filters',
  'activity.showing': 'Showing {shown} of {total}', 'activity.load_more': 'Load more', 'activity.col_when': 'When', 'activity.project_deleted': '{id} (deleted)',
  'activity.type_training': 'Training', 'activity.status_done': 'Done', 'queue.running': 'Running', 'queue.position': 'Waiting · #{n}',
}, 'en');
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function withApi(answers, body) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const key = `${options.method || 'GET'} ${url}`;
    calls.push(key);
    const answer = answers[key] ?? answers[key.split('?')[0]];
    return { ok: true, status: 200, text: async () => JSON.stringify(answer ?? {}) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; }
}

test('a waiting job steps inside its own lane only', () => {
  const rows = [
    { id: 'a', status: 'running', position: null, device: 'cpu' },
    { id: 'b', status: 'queued', position: 1, device: 'cpu' },
    { id: 'c', status: 'queued', position: 2, device: 'cpu' },
    { id: 'd', status: 'queued', position: 1, device: 'cuda:0' },
  ];
  assert.equal(stepPosition(rows[1], 1, rows), 2);
  assert.equal(stepPosition(rows[1], -1, rows), null);
  assert.equal(stepPosition(rows[2], 1, rows), null);
  assert.equal(stepPosition(rows[3], 1, rows), null);
  assert.equal(stepPosition(rows[0], 1, rows), null);
});

test('the history path carries only the filters that were set', () => {
  assert.equal(historyPath({ project: '', type: '', period: 'all', status: 'all' }, 0), `/activity/history?limit=${PAGE}&offset=0`);
  assert.equal(historyPath({ project: '3', type: 'map', period: '7d', status: 'failed' }, 50),
    `/activity/history?limit=${PAGE}&offset=50&project=3&type=map&period=7d&status=failed`);
});

test('the running tab lists the running job first and tells the count', async () => {
  const queue = { items: [
    { id: 'w', project_id: 1, project_name: 'Cats', kind: 'preannotate', status: 'queued', device: 'cpu', position: 1, done: 0, total: 0 },
    { id: 'r', project_id: 9, project_name: '', kind: 'training', status: 'running', device: 'cpu', done: 1, total: 4, started: '2026-12-14T10:00:00Z' },
  ] };
  await withApi({ 'GET /api/queue': queue }, async () => {
    let count = -1;
    const box = runningPanel((rows) => { count = rows.length; });
    await settle();
    const keys = [...box.querySelectorAll('tbody tr')].map((tr) => tr.dataset.key);
    assert.deepEqual(keys, ['r', 'w']);
    assert.equal(count, 2);
    assert.equal(box.querySelectorAll('.act-handle').length, 1, 'only the waiting job has a handle');
    assert.match(box.querySelector('tr[data-key="r"]').textContent, /#9 \(deleted\)/);
    assert.equal(box.querySelector('tr[data-key="r"] a'), null);
  });
});

test('an empty queue says so', async () => {
  await withApi({ 'GET /api/queue': { items: [] } }, async () => {
    const box = runningPanel(() => {});
    await settle();
    assert.match(box.textContent, /Nothing running\./);
  });
});

test('the history shows the count, a deleted project without link, and loads more', async () => {
  const event = (id, deleted) => ({ id, kind: 'training', type: 'training', when: '2026-12-14T10:00:00Z', status: 'done', project_id: 5, project_name: deleted ? '' : 'Cats', project_deleted: deleted, result: { number: 1 }, error: '' });
  await withApi({
    'GET /api/projects': [{ id: 5, name: 'Cats' }],
    [`GET /api/activity/history?limit=${PAGE}&offset=0`]: { items: [event('a', true)], total: 2, limit: PAGE, offset: 0 },
    [`GET /api/activity/history?limit=${PAGE}&offset=1`]: { items: [event('b', false)], total: 2, limit: PAGE, offset: 1 },
  }, async (calls) => {
    const box = historyPanel();
    document.body.append(box);
    await settle();
    assert.match(box.textContent, /Showing 1 of 2/);
    assert.equal(box.querySelector('tr[data-key="a"] a'), null);
    box.querySelector('[data-act="more"]').click();
    await settle();
    assert.match(box.textContent, /Showing 2 of 2/);
    assert.equal(box.querySelector('[data-act="more"]'), null);
    assert.ok(calls.includes(`GET /api/activity/history?limit=${PAGE}&offset=1`));
    box.remove();
  });
});

test('an empty history offers to clear the filters', async () => {
  await withApi({ 'GET /api/projects': [], [`GET /api/activity/history?limit=${PAGE}&offset=0`]: { items: [], total: 0 } }, async () => {
    const box = historyPanel();
    await settle();
    assert.match(box.textContent, /No events\./);
    assert.ok(box.querySelector('.ds-empty button'));
  });
});
