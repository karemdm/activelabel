import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { folderImportOffer, newFolderImports } = await import('../../../../src/activelabel/web/static/js/cv/images/class_folders_offer.js');

setMessages({ 'images.folders_title': 'Class folders found' }, 'en');

const NOW = Date.parse('2026-12-29T12:00:00Z');
const done = (id, extra = {}) => ({ id, kind: 'import_folder', status: 'done', finished: '2026-12-29T11:59:50Z', result: { added: 4 }, ...extra });

test('a folder import that just finished and added images is offered once', () => {
  const seen = new Set();
  assert.deepEqual(newFolderImports([done('a')], seen, NOW).map((j) => j.id), ['a']);
  assert.deepEqual(newFolderImports([done('a')], seen, NOW), []);
});

test('other jobs, running imports, imports that added nothing and old imports are not offered', () => {
  const seen = new Set();
  const jobs = [
    done('x', { kind: 'analyze' }), done('r', { status: 'running' }), done('n', { result: { added: 0 } }),
    done('old', { finished: '2026-12-29T10:00:00Z' }),
  ];
  assert.deepEqual(newFolderImports(jobs, seen, NOW), []);
  assert.deepEqual(newFolderImports([done('r')], seen, NOW).map((j) => j.id), ['r']);   // the running one, once done
});

function stubFetch(answer) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method} ${url}`);
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

test('the card of the class folders appears in a classification project when a folder import finished', async () => {
  const report = { found: true, token: 't', classes_found: ['cat'], classes_new: ['cat'], counts: { images_matched: 1, labels_per_class: { cat: 1 } } };
  const stub = stubFetch(report);
  const finished = { ...done('a'), finished: new Date().toISOString() };
  const ctx = { project: { capabilities: { single_class: true } }, jobs: [finished] };
  const offer = folderImportOffer({ ctx, projectId: 3, onApplied: async () => {} });
  try {
    await offer.watch();
    await settle();
    assert.equal(offer.box.hidden, false);
    assert.match(offer.box.textContent, /Class folders found/);
    await offer.watch();   // the same job again: no second check
  } finally { stub.restore(); }
  assert.deepEqual(stub.calls, ['POST /api/projects/3/images/class-folders']);
});

test('no check in a project that is not classification', async () => {
  const stub = stubFetch({ found: true });
  const ctx = { project: { capabilities: { single_class: false } }, jobs: [{ ...done('a'), finished: new Date().toISOString() }] };
  const offer = folderImportOffer({ ctx, projectId: 3, onApplied: async () => {} });
  try { await offer.watch(); } finally { stub.restore(); }
  assert.deepEqual(stub.calls, []);
  assert.equal(offer.box.hidden, true);
});
