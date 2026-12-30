import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body data-page="none"></body></html>', { url: 'http://localhost/' });
window.I18N = { 'task.detection': 'Detection', 'ds.part_train': 'Train', 'ds.part_val': 'Validation', 'annotate.tool.cvat': 'CVAT', 'annotate.status.open': 'Open' };
window.AL = { locale: 'en' };
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, location: window.location,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
await import('../../src/activelabel/web/static/js/main.js');
const i18n = await import('../../src/activelabel/web/static/js/shell/i18n.js');
const { errorParams } = await import('../../src/activelabel/web/static/js/shell/api.js');

test('main.js sets the texts and the locale the server put in the page', () => {
  assert.equal(i18n.LOCALE, 'en');
  assert.equal(i18n.t('task.detection'), 'Detection');
});

test('main.js names the error params that need task, tool and status names', () => {
  assert.deepEqual(errorParams({ task: 'detection', tool: 'cvat', status: 'open' }), { task: 'detection', tool: 'CVAT', status: 'open' });
});

test('main.js names the parts and every param that holds a task', () => {
  assert.deepEqual(errorParams({ parts: ['train', 'val'], type: 'detection', kind: 'detection' }), { parts: 'train, validation', type: 'detection', kind: 'detection' });
  assert.deepEqual(errorParams({ from_task: 'detection', to_task: 'detection' }), { from_task: 'detection', to_task: 'detection' });
});

test('main.js starts the shell once the page is parsed', async () => {
  document.body.innerHTML = '<nav id="crumbs"></nav><main id="main"></main>';
  document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await new Promise((resolve) => setTimeout(resolve, 300));  // the handler waits for the texts
  assert.ok(document.getElementById('crumbs').children.length > 0);
});
