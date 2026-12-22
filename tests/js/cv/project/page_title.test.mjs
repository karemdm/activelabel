import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><head><title>Project</title></head><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { pageTitle, placeName, syncPageTitle } = await import('../../../../src/activelabel/web/static/js/cv/project/page_title.js');

setMessages({ 'app.name': 'ActiveLabel', 'step.curation': 'Curation', 'step.overview': 'Overview' }, 'en');

test('the title names the step, the tab, the project and the app', () => {
  assert.equal(pageTitle('Cats', 'curation', 'Label check'), 'Curation · Label check · Cats · ActiveLabel');
  assert.equal(pageTitle('Cats', 'overview', null), 'Overview · Cats · ActiveLabel');
  assert.equal(pageTitle('', 'overview', null), 'Overview · ActiveLabel', 'no project name yet');
  assert.equal(placeName('curation', 'Label check'), 'Curation, Label check');
});

test('syncPageTitle writes the title and says the change once, in one live region', () => {
  const ctx = { project: { name: 'Cats' }, tab: 'curation', subtabs: { curation: { currentLabel: () => 'Label check' } } };
  syncPageTitle(ctx);
  assert.equal(document.title, 'Curation · Label check · Cats · ActiveLabel');
  assert.equal(document.querySelector('[data-page-live]'), null, 'a redraw says nothing');
  syncPageTitle(ctx, true);
  syncPageTitle({ ...ctx, tab: 'overview' }, true);
  const live = document.querySelectorAll('[data-page-live]');
  assert.equal(live.length, 1);
  assert.equal(live[0].textContent, 'Overview');
  assert.equal(live[0].getAttribute('role'), 'status');
});
