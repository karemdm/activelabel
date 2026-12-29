import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><head><title>Project</title></head><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { pageTitle, placeName, projectSummary, syncPageTitle } = await import('../../../../src/activelabel/web/static/js/cv/project/page_title.js');

setMessages({
  'app.name': 'ActiveLabel', 'step.curation': 'Curation', 'step.overview': 'Overview',
  'head.images_one': '{n} image', 'head.images_other': '{n} images', 'head.tasks_one': '{n} task', 'head.tasks_other': '{n} tasks',
  'head.annotated_one': '{n} annotated', 'head.annotated_other': '{n} annotated', 'head.in_progress_other': '{n} in progress',
}, 'en');

test('#2636: the summary beside the title: images, tasks and annotated images (those without objects included)', () => {
  assert.equal(projectSummary({ counts: { active: 92, tasks: 2, annotated: 81, empty: 1 } }), '92 images · 2 tasks · 81 annotated');
  assert.equal(projectSummary({ counts: { active: 1, annotated: 0 } }), '1 image · 0 annotated', 'no task: not said');
  assert.equal(projectSummary({ counts: { active: 3, annotated: 5, empty: 2 } }), '3 images · 3 annotated', 'never more than the images');
  assert.equal(projectSummary({ counts: { active: 0 } }), '', 'no image: nothing');
  assert.equal(projectSummary({ counts: { active: 40, tasks: 1, annotated: 38, in_progress: 2 } }), '40 images · 1 task · 38 annotated · 2 in progress', 'in progress apart (#3671)');
  assert.equal(projectSummary({}), '');
});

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
