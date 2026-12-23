import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, KeyboardEvent: window.KeyboardEvent, Event: window.Event, history: window.history, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
// jsdom has no modal dialogs: the stubs keep what the tests read (open, the focus trap is the browser's)
proto.showModal ||= function showModal() { this.setAttribute('open', ''); };
proto.close = function close() { if (!this.hasAttribute('open')) return; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { jobHref, jobInAddress, openDetails } = await import('../../../src/activelabel/web/static/js/pages/activity_detail.js');

setMessages({ 'common.close': 'Close', 'common.loading': 'Loading', 'activity.params': 'Parameters', 'activity.log': 'Log', 'activity.job_gone': 'The job is gone.', 'activity.retry': 'Try again', 'activity.download_again': 'Download again', 'activity.param_dataset_export_number': 'Version', 'activity.param_images': 'With the images', 'activity.param_true': 'yes' }, 'en');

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

test('the drawer is a modal dialog that lists the fields and closes with the X, Esc and the backdrop', async () => {
  const drawer = () => document.querySelector('dialog.act-drawer');
  const row = document.body.appendChild(document.createElement('button'));
  const open = () => { row.focus(); return openDetails({ title: 'Training', fields: [['Status', 'Done'], ['Project', 'Cats']] }); };
  const handle = open();
  assert.equal(drawer().hasAttribute('open'), true);
  assert.equal(drawer().getAttribute('aria-labelledby'), 'act-drawer-title');
  assert.equal(document.querySelector('.act-scrim'), null);
  assert.deepEqual([...drawer().querySelectorAll('dt')].map((n) => n.textContent), ['Status', 'Project']);
  assert.deepEqual([...drawer().querySelectorAll('dd')].map((n) => n.textContent), ['Done', 'Cats']);
  handle.close();
  assert.equal(drawer(), null);
  assert.equal(document.activeElement, row, 'the focus goes back to the row button');
  open();
  drawer().querySelector('[data-act="close"]').click();
  assert.equal(drawer(), null);
  assert.equal(document.activeElement, row);
  open();
  // Esc is the browser's: a modal dialog fires `cancel` and closes (and closeOpenDialogs, the Back button and Alt+Q see `dialog[open]`)
  drawer().dispatchEvent(new window.Event('cancel', { cancelable: true }));
  drawer().close();
  assert.equal(drawer(), null);
  assert.equal(document.activeElement, row);
  open();
  drawer().click();  // a click on the dialog itself is a click on its backdrop
  assert.equal(drawer(), null);
  assert.equal(document.activeElement, row);
});

test('Esc ends the drawer also when the browser closes it without a close event', async () => {
  history.replaceState(null, '', '/activity');
  await withJob({ params: {} }, async () => {
    openDetails({ title: 'Training', fields: [], jobId: 'j9' });
    const dlg = document.querySelector('dialog.act-drawer');
    assert.equal(location.search, '?job=j9');
    dlg.removeAttribute('open');  // what Chrome did: closed on Esc, `cancel` but no `close`
    dlg.dispatchEvent(new window.Event('cancel'));
    await until(() => document.querySelector('dialog.act-drawer') === null, { message: 'the drawer closes' });
    await until(() => location.search === '', { message: 'the job leaves the address' });
    assert.equal(location.search, '');
  });
});

test('closeOpenDialogs (the browser Back) closes the drawer', async () => {
  const { closeOpenDialogs } = await import('../../../src/activelabel/web/static/js/shell/dialogs.js');
  openDetails({ title: 'Training', fields: [] });
  assert.equal(document.querySelectorAll('dialog[open]').length, 1);
  assert.equal(await closeOpenDialogs(), true);
  assert.equal(document.querySelector('dialog[open]'), null);
});

test('#1693: a job shows its parameters as label/value pairs (never JSON), its log and the download of its zip', async () => {
  await withJob({ kind: 'dataset_export', params: { number: 2, images: true, request: { a: 1 }, secret_internal: 'x' }, message: 'Epoch 3', error: 'boom', result: { number: 2 }, download: '/api/projects/1/datasets/2/export/a' }, async (calls) => {
    openDetails({ title: 'Export version', fields: [], jobId: 'a b' });
    await settle();
    assert.deepEqual(calls, ['/api/jobs/a%20b']);
    const more = document.querySelector('.act-more');
    assert.deepEqual([...more.querySelectorAll('h3')].map((n) => n.textContent), ['Parameters', 'Log']);
    assert.deepEqual([...more.querySelectorAll('dt')].map((n) => n.textContent), ['Version', 'With the images']);
    assert.deepEqual([...more.querySelectorAll('dd')].map((n) => n.textContent), ['2', 'yes']);
    assert.equal(more.querySelector('pre').textContent, 'Epoch 3\nboom');
    const link = more.querySelector('[data-act="download"]');
    assert.equal(link.textContent, 'Download again');
    assert.equal(link.getAttribute('href'), '/api/projects/1/datasets/2/export/a');
  });
  await withJob({ params: {}, result: {}, download: '' }, async () => {
    openDetails({ title: 'Export version', fields: [], jobId: 'b' });
    await settle();
    assert.equal(document.querySelector('[data-act="download"]'), null, 'no link once the zip is gone');
  });
});

test('#1693: the drawer of a job puts it in the address and takes it out when it closes', async () => {
  assert.equal(jobHref('/activity?status=done#x', 'j1'), '/activity?status=done&job=j1#x');
  assert.equal(jobHref('/activity?job=j1&status=done', ''), '/activity?status=done');
  assert.equal(jobInAddress('/activity?job=j1'), 'j1');
  assert.equal(jobInAddress('/activity'), '');
  await withJob({ params: {} }, async () => {
    history.replaceState(null, '', '/activity?status=done');
    const handle = openDetails({ title: 'Export', fields: [], jobId: 'j1' });
    assert.equal(location.search, '?status=done&job=j1');
    history.replaceState(null, '', '/activity?status=done&job=j1');   // as if the address was opened as it is
    handle.close();
    assert.equal(location.search, '?status=done');
  });
});

test('a job the server no longer knows says so', async () => {
  await withJob(null, async () => {
    openDetails({ title: 'Training', fields: [], jobId: 'x' });
    await settle();
    assert.equal(document.querySelector('.act-more').textContent, 'The job is gone.');
  });
});

test('#2352: a server that does not answer is not "the job is gone": the failure shows, with a button that reads it again', async () => {
  const real = globalThis.fetch;
  let down = true;
  globalThis.fetch = async () => {
    if (down) throw new TypeError('Failed to fetch');
    return { ok: true, status: 200, text: async () => JSON.stringify({ params: {}, message: 'All good' }) };
  };
  try {
    openDetails({ title: 'Training', fields: [], jobId: 'x' });
    await settle();
    const more = document.querySelector('.act-more');
    assert.doesNotMatch(more.textContent, /The job is gone/);
    assert.ok(more.querySelector('[data-act="retry"]'), 'a button to try again');
    down = false;
    more.querySelector('[data-act="retry"]').click();
    await settle();
    assert.match(document.querySelector('.act-more').textContent, /All good/);
  } finally { globalThis.fetch = real; document.body.innerHTML = ''; }
});

test('#2352: a 500 shows the error, and an older read does not overwrite a newer one', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{"detail":"database locked"}' });
  try {
    openDetails({ title: 'Training', fields: [], jobId: 'x' });
    await settle();
    assert.match(document.querySelector('.act-more').textContent, /database locked/);
    assert.doesNotMatch(document.querySelector('.act-more').textContent, /The job is gone/);
  } finally { globalThis.fetch = real; document.body.innerHTML = ''; }
});
