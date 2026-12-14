import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, history: window.history, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initActivity } = await import('../../../src/activelabel/web/static/js/pages/activity.js');

setMessages({
  'activity.tab_running': 'Running', 'activity.tab_history': 'History', 'activity.running_empty': 'Nothing running.', 'activity.history_empty': 'No events.', 'activity.clear_filters': 'Clear filters',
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

test('the page has the Running tab with its count and opens History from the address', async () => {
  await withApi({
    'GET /api/queue': { items: [{ id: 'r', project_id: 1, project_name: 'Cats', kind: 'training', status: 'running', device: 'cpu', done: 1, total: 4 }] },
    'GET /api/projects': [],
    [`GET /api/activity/history?limit=50&offset=0`]: { items: [], total: 0 },
  }, async () => {
    document.body.innerHTML = '<div id="activity-root"></div>';
    initActivity();
    await settle();
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    assert.equal(tabs.length, 2);
    assert.match(tabs[0].textContent, /Running \(1\)/);
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
    assert.equal(document.getElementById('act-panel-history').hidden, true);
    tabs[1].click();
    await settle();
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.equal(document.getElementById('act-panel-running').hidden, true);
    assert.equal(window.location.hash, '#history');
    document.body.innerHTML = '';
  });
});

test('without #activity-root the page draws nothing', () => {
  document.body.innerHTML = '';
  assert.doesNotThrow(() => initActivity());
});
