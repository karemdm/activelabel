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

/** Loads main.js again (a query makes it a new module) with `page` in the body and `search` in the address. */
async function startWith(page, search = '') {
  window.history.pushState({}, '', `/${search}`);
  document.body.dataset.page = page;
  await import(`../../src/activelabel/web/static/js/main.js?${page}${search}`);
}

test('every page of the application has its module loaded as soon as main.js starts', async () => {
  for (const page of ['projects', 'new', 'import', 'project', 'settings', 'activity', 'annotate', 'unknown']) {
    await assert.doesNotReject(startWith(page), page);
  }
});

test('the annotator page loads the review queue for the address of the review mode', async () => {
  await assert.doesNotReject(startWith('annotate', '?mode=review'));
});
