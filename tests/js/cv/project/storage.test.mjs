import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { storageSection, usageRows, usageTable } = await import('../../../../src/activelabel/web/static/js/cv/project/storage.js');

setMessages({
  'storage.title': 'Storage', 'storage.total': 'Total', 'storage.cat.images': 'Images', 'storage.cat.checkpoints': 'Checkpoints',
  'storage.cat.runs': 'Runs', 'storage.cat.datasets': 'Datasets', 'storage.cat.models': 'Models', 'storage.cat.exports': 'Exports',
  'storage.cat.backups': 'Backups', 'storage.cat.analyses': 'Analyses', 'storage.cat.other': 'Other',
  'storage.checkpoints_hint_other': '{n} runs hold {size}', 'storage.checkpoints_hint_one': '{n} run holds {size}', 'storage.checkpoints_none': 'None',
  'storage.checkpoints_done_other': '{n} runs freed {size}', 'storage.old_none': 'None older than {days}', 'storage.days_invalid': 'Invalid days',
  'storage.trash': 'Trash {size}', 'storage.old_done_one': '{n} run deleted ({size})',
}, 'en');

const usage = { total: 2048, categories: { images: 1024, checkpoints: 1024, runs: 0 }, checkpoints: { runs: 2, bytes: 1024 }, trash: 0 };

/** Runs `body` with a fetch that answers by address; returns the requests made. */
async function withApi(answers, body) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push([options.method || 'GET', url]);
    const answer = answers[`${options.method || 'GET'} ${url}`];
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test('the usage table lists the categories that hold something and the total', () => {
  const rows = usageRows(usage);
  assert.deepEqual(rows.map((r) => r.cat), ['images', 'checkpoints', 'total']);
  const table = usageTable(usage);
  assert.equal(table.querySelector('tr[data-key="total"]').textContent, 'Total2.0 KB');
  assert.equal(table.querySelector('tr[data-key="total"] td.num').textContent, '2.0 KB');
  assert.equal(usageRows({ total: 0, categories: {} }).length, 10);   // an empty project still shows every row
});

test('the section shows the usage and enables the cleanup only when a checkpoint is there', async () => {
  await withApi({ 'GET /api/projects/4/storage': usage }, async () => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    assert.equal(section.querySelectorAll('tbody tr').length, 3);
    assert.equal(section.querySelector('#st-checkpoints-hint').textContent, '2 runs hold 1.0 KB');
    assert.equal(section.querySelector('[data-act="remove-checkpoints"]').disabled, false);
  });
  await withApi({ 'GET /api/projects/4/storage': { ...usage, checkpoints: { runs: 0, bytes: 0 }, trash: 5 } }, async () => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    assert.equal(section.querySelector('[data-act="remove-checkpoints"]').disabled, true);
    assert.match(section.textContent, /Trash 5 B/);
  });
});

test('refresh reads the usage again (the sizes change when a job ends)', async () => {
  await withApi({ 'GET /api/projects/4/storage': usage }, async (calls) => {
    const part = storageSection(4, 'settings/storage');
    await settle();
    part.refresh();
    await settle();
    assert.deepEqual(calls.map((c) => c.join(' ')), ['GET /api/projects/4/storage', 'GET /api/projects/4/storage']);
  });
});

test('removing the checkpoints calls the API and reloads the numbers', async () => {
  await withApi({
    'GET /api/projects/4/storage': usage,
    'POST /api/projects/4/storage/remove-checkpoints': { runs: 2, bytes: 1024 },
  }, async (calls) => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    section.querySelector('[data-act="remove-checkpoints"]').click();
    await settle();
    assert.deepEqual(calls.map((c) => c.join(' ')), ['GET /api/projects/4/storage', 'POST /api/projects/4/storage/remove-checkpoints', 'GET /api/projects/4/storage']);
    assert.match(document.getElementById('toasts').textContent, /2 runs freed 1.0 KB/);
  });
});

test('deleting old runs checks the days and says when there is nothing to delete', async () => {
  await withApi({ 'GET /api/projects/4/storage': usage, 'GET /api/projects/4/storage/old-runs?days=30': { runs: [], bytes: 0 } }, async (calls) => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    const days = section.querySelector('#st-days');
    days.value = '0';
    section.querySelector('[data-act="delete-old-runs"]').click();
    await settle();
    assert.equal(days.getAttribute('aria-invalid'), 'true');
    assert.equal(calls.length, 1);   // nothing was asked of the server
    days.value = '30';
    section.querySelector('[data-act="delete-old-runs"]').click();
    await settle();
    assert.equal(section.querySelector('[role="status"]').textContent, 'None older than 30');
    assert.equal(calls.at(-1).join(' '), 'GET /api/projects/4/storage/old-runs?days=30');
  });
});
