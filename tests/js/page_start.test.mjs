import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body data-page="none"></body></html>', { url: 'http://localhost/' });
window.AL = { locale: 'en' };
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, location: window.location,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { loadPage, startShell } = await import('../../src/activelabel/web/static/js/page_start.js');

test('every page of the application has the function that starts it', async () => {
  for (const page of ['projects', 'new', 'import', 'project', 'settings', 'activity', 'annotate']) {
    assert.equal(typeof (await loadPage(page, '')), 'function', page);
  }
});

test('the annotator page starts the review queue for the review mode and the editor otherwise', async () => {
  const editor = await loadPage('annotate', '');
  const review = await loadPage('annotate', '?mode=review');
  assert.notEqual(review, editor);
  assert.equal(typeof review, 'function');
});

test('a page with no module, or a name that is not a page, has nothing to start', async () => {
  for (const page of ['none', undefined, 'toString', 'constructor']) assert.equal(await loadPage(page, ''), null, String(page));
});

test('the shell starts after the texts, draws the breadcrumb and then starts the page', async () => {
  document.body.innerHTML = '<nav id="crumbs"></nav><main id="main"></main>';
  const order = [];
  const texts = Promise.resolve().then(() => order.push('texts'));
  await startShell(texts, Promise.resolve(() => order.push('page')));
  assert.deepEqual(order, ['texts', 'page']);
  assert.ok(document.getElementById('crumbs').children.length > 0);
  await startShell(texts, Promise.resolve(null));  // no page module: only the shell
});
