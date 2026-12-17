import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/activity' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, history: window.history, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initActivity } = await import('../../../src/activelabel/web/static/js/pages/activity.js');

setMessages({
  'activity.chip_all': 'All', 'activity.chip_running': 'Running', 'activity.chip_done': 'Done', 'activity.chip_failed': 'Failed or cancelled', 'activity.chip_versions': 'Versions',
  'activity.f_project': 'Project', 'activity.f_project_all': 'All projects', 'activity.empty_running': 'Nothing running right now.', 'activity.empty_all': 'No activity yet.',
  'activity.load_more': 'Load more', 'activity.type_map': 'Map', 'activity.type_version': 'Version', 'activity.status_done': 'Done', 'activity.status_failed': 'Failed',
  'job.kind.training': 'Training', 'queue.running': 'Running', 'queue.position': 'Waiting · #{n}', 'common.loading': 'Loading',
}, 'en');
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

const RUNNING = { id: 'r', project_id: 1, project_name: 'Cats', kind: 'training', status: 'running', device: 'cpu', done: 1, total: 4 };
const EVENT = { id: 'j1', kind: 'curation_map', type: 'map', status: 'failed', when: '2026-12-01T10:00:00+00:00', project_id: 1, project_name: 'Cats', project_deleted: false, error: 'boom' };

async function withApi(queue, body) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push(String(url));
    const answer = String(url).startsWith('/api/queue') ? { items: queue }
      : String(url).startsWith('/api/projects') ? [{ id: 1, name: 'Cats' }, { id: 2, name: 'Dogs' }]
        : { items: [EVENT], total: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; document.body.innerHTML = ''; window.history.replaceState(null, '', '/activity'); }
}
const open = (url) => { window.history.replaceState(null, '', url); document.body.innerHTML = '<div id="activity-root"></div>'; initActivity(); };
const pressed = () => document.querySelector('.act-chip[aria-pressed="true"]').dataset.status;

test('All lists the running job first and then the finished ones, with translated names and the count on Running', async () => {
  await withApi([RUNNING], async () => {
    open('/activity');
    await settle();
    const names = [...document.querySelectorAll('.act-row .act-name')].map((n) => n.textContent);
    assert.deepEqual(names, ['Training', 'Map']);
    assert.ok(!document.body.textContent.includes('curation_map'));
    assert.equal(document.querySelector('.act-chip[data-status="running"]').textContent, 'Running (1)');
    assert.equal(pressed(), 'all');
  });
});

test('the Running chip lists only live jobs and keeps itself in the address; the project select filters', async () => {
  await withApi([RUNNING], async (calls) => {
    open('/activity');
    await settle();
    document.querySelector('.act-chip[data-status="running"]').click();
    await settle();
    assert.equal(window.location.search, '?status=running');
    assert.equal(document.querySelectorAll('.act-row').length, 1);
    const select = document.getElementById('act-project');
    select.value = '2';
    select.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(window.location.search, '?status=running&project=2');
    assert.match(document.body.textContent, /Nothing running right now\./);
    document.querySelector('.act-chip[data-status="failed"]').click();
    await settle();
    assert.ok(calls.some((u) => u.includes('status=stopped') && u.includes('project=2')));
  });
});

test('the filter comes back from the address, and an old #running link opens the Running chip', async () => {
  await withApi([], async () => {
    open('/activity?status=done&project=1');
    await settle();
    assert.equal(pressed(), 'done');
    assert.equal(document.getElementById('act-project').value, '1');
    open('/activity#running');
    await settle();
    assert.equal(pressed(), 'running');
    assert.equal(window.location.search, '?status=running');
  });
});

test('without #activity-root the page draws nothing', () => {
  document.body.innerHTML = '';
  assert.doesNotThrow(() => initActivity());
});
