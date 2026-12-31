import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html lang="en"><body><div id="toasts"></div></body></html>', { url: 'http://localhost/settings#storage' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent, location: window.location, navigator: window.navigator })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
// jsdom may not implement the modal methods of <dialog>: the smallest stand-ins that keep their contract
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const s = await import('../../../src/activelabel/web/static/js/pages/app_storage.js');
const { SHOWN_EVENT } = await import('../../../src/activelabel/web/static/js/pages/settings_sections.js');

setMessages({
  'caches.clear': 'Clear', 'caches.empty': 'Empty', 'caches.files_one': '{n} file', 'caches.files_other': '{n} files', 'caches.done': 'Cleared.',
  'caches.thumbs.title': 'Thumbnails', 'caches.thumbs.confirm': 'Clear the thumbnails?', 'caches.thumbs.what': 'The thumbnails will be deleted.',
  'caches.exports.title': 'Export zips', 'caches.embeddings.title': 'Curation embeddings', 'caches.embeddings.confirm': 'Clear all?',
  'caches.embeddings.confirm_project': 'Clear the embeddings of {name}?', 'caches.busy': 'A job is under way ({job}, in {project}).',
  'caches.env.installed': 'Installed', 'caches.env.missing': 'Not installed', 'caches.copy_path_of': 'Copy path: {name}', 'job.kind.training.running': 'Training the model',
}, 'en');

const PATHS = { home: 'C:/ws', weights: 'C:/ws/training/weights-cache', exports: 'C:/ws/tmp/exports', environment: 'C:/ws/training/env' };
const REPORT = {
  busy: null, files: { thumbs: 3, embeddings: 5, exports: 0 }, weights: [], paths: PATHS, environment: { installed: true },
  embeddings: [{ id: 1, name: 'Det', files: 2 }, { id: 2, name: 'Flowers', files: 3 }],
};

/** Calls fn with the API answering by method and path; returns the "METHOD url" asked. */
async function withApi(answers, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    asked.push(key);
    const body = answers[key];
    if (body && body.status) return { ok: false, status: body.status, text: async () => JSON.stringify(body.body) };
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('each cache says what it holds, with Clear off when it is empty, and the embeddings list each project (#4059)', () => {
  const body = document.createElement('div');
  s.drawCaches(body, REPORT, () => {});
  const block = (kind) => body.querySelector(`[data-storage-block="${kind}"]`);
  assert.equal(block('thumbs').querySelector('.cache-total').textContent, '3 files');
  assert.equal(block('thumbs').querySelector('[data-storage="clear-thumbs"]').disabled, false);
  assert.equal(block('exports').querySelector('.cache-empty').textContent, 'Empty');
  assert.equal(block('exports').querySelector('[data-storage="clear-exports"]').disabled, true);
  const rows = [...block('embeddings').querySelectorAll('.cache-row')];
  assert.deepEqual(rows.map((r) => r.querySelector('.cache-name').textContent), ['Det', 'Flowers']);
  assert.equal(rows[0].querySelector('button').getAttribute('aria-label'), 'Clear the embeddings of Det?');
  assert.equal(block('environment').querySelector('a').getAttribute('href'), '/settings#parts', 'the environment is removed in Components');
  assert.equal(body.querySelector('[data-storage="busy"]'), null);
  assert.equal(body.querySelector('[data-storage-path]').title, 'C:/ws', 'the data folder is behind Copy path');
});

test('one project holding all the embeddings gets no line of its own', () => {
  const block = s.embeddingsBlock({ ...REPORT, embeddings: [{ id: 1, name: 'Det', files: 5 }] }, () => {});
  assert.equal(block.querySelector('.cache-row'), null);
});

test('while a job runs a note names it and every Clear is off', () => {
  const body = document.createElement('div');
  s.drawCaches(body, { ...REPORT, busy: { job: 'training', project: 'Det' } }, () => {});
  assert.equal(body.querySelector('[data-storage="busy"]').textContent, 'A job is under way (Training the model, in Det).');
  assert.ok([...body.querySelectorAll('[data-storage^="clear-"]')].every((b) => b.disabled));
});

test('Clear asks first, clears, says so and reads the caches again', async () => {
  const body = document.createElement('div');
  document.body.append(body);
  const asked = await withApi({ 'GET /api/storage': REPORT, 'POST /api/storage/thumbs/clear': { kind: 'thumbs', files: 3 } }, async () => {
    await s.loadCaches(body);
    body.querySelector('[data-storage="clear-thumbs"]').click();
    await settle();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /The thumbnails will be deleted\./);
    assert.doesNotMatch(dlg.textContent, /\d+ (kB|MB|bytes)/, 'no number of bytes');
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
  });
  assert.deepEqual(asked, ['GET /api/storage', 'POST /api/storage/thumbs/clear', 'GET /api/storage']);
  assert.match(document.getElementById('toasts').textContent, /Cleared\./);
  body.remove();
});

test('a failed read says so with Try again', async () => {
  const body = document.createElement('div');
  await withApi({ 'GET /api/storage': { status: 500, body: { detail: 'Disk unreadable.' } } }, () => s.loadCaches(body));
  assert.match(body.querySelector('.cache-failure').textContent, /Disk unreadable\./);
  assert.ok(body.querySelector('[data-storage="retry"]'));
});

test('the section holds the weights card and the caches, and reads them again when shown', async () => {
  const asked = await withApi({ 'GET /api/storage': REPORT, 'GET /api/training/weights-cache': { enabled: false, bytes: 0, offline: false, models: [], path: PATHS.weights, busy: null } }, async () => {
    const section = s.storageSection();
    await settle();
    assert.ok(section.querySelector('#weights-cache-on'));
    assert.ok(section.querySelector('[data-storage-block="thumbs"]'));
    section.dispatchEvent(new CustomEvent(SHOWN_EVENT));
    await settle();
  });
  assert.equal(asked.filter((a) => a === 'GET /api/storage').length, 2);
  assert.equal(asked.filter((a) => a === 'GET /api/training/weights-cache').length, 2);
});
