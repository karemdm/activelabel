import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, KeyboardEvent: window.KeyboardEvent, history: window.history, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { openDetails } = await import('../../../src/activelabel/web/static/js/pages/activity_detail.js');

setMessages({ 'common.close': 'Close', 'common.loading': 'Loading', 'activity.params': 'Parameters', 'activity.log': 'Log', 'activity.result': 'Result', 'activity.job_gone': 'The job is gone.' }, 'en');
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function withJob(answer, body) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (answer === null) return { ok: false, status: 404, text: async () => '{"detail":"gone"}' };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; document.body.innerHTML = ''; }
}

test('the drawer lists the fields and closes with the X, Esc and the scrim', async () => {
  const drawer = () => document.querySelector('.act-drawer');
  const open = () => openDetails({ title: 'Training', fields: [['Status', 'Done'], ['Project', 'Cats']] });
  const handle = open();
  assert.equal(drawer().getAttribute('role'), 'dialog');
  assert.deepEqual([...drawer().querySelectorAll('dt')].map((n) => n.textContent), ['Status', 'Project']);
  assert.deepEqual([...drawer().querySelectorAll('dd')].map((n) => n.textContent), ['Done', 'Cats']);
  assert.equal(document.activeElement, drawer().querySelector('.icon-btn'));
  handle.close();
  assert.equal(drawer(), null);
  open();
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(drawer(), null);
  assert.equal(document.querySelector('.act-scrim'), null);
  open();
  document.querySelector('.act-scrim').click();
  assert.equal(drawer(), null);
});

test('a job with an id shows its parameters, log and result from the server', async () => {
  await withJob({ params: { epochs: 3 }, message: 'Epoch 3', error: 'boom', result: { number: 2 } }, async (calls) => {
    openDetails({ title: 'Training', fields: [], jobId: 'a b' });
    await settle();
    assert.deepEqual(calls, ['/api/jobs/a%20b']);
    const more = document.querySelector('.act-more');
    assert.deepEqual([...more.querySelectorAll('h3')].map((n) => n.textContent), ['Parameters', 'Log', 'Result']);
    assert.match(more.querySelector('pre').textContent, /"epochs": 3/);
    assert.equal(more.querySelectorAll('pre')[1].textContent, 'Epoch 3\nboom');
  });
});

test('a job the server no longer knows says so', async () => {
  await withJob(null, async () => {
    openDetails({ title: 'Training', fields: [], jobId: 'x' });
    await settle();
    assert.equal(document.querySelector('.act-more').textContent, 'The job is gone.');
  });
});
