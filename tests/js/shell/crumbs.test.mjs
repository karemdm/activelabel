import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><nav id="crumbs"></nav></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { crumbsFor, setCrumbs } = await import('../../../src/activelabel/web/static/js/shell/crumbs.js');

setMessages({
  'nav.projects': 'Projects', 'settings.title': 'Settings', 'new.title': 'New project', 'import.title': 'Import a project',
  'notfound.title': 'Page not found', 'activity.title': 'Activity', 'project.title': 'Project', 'project.gone_title': 'Project not found', 'step.training': 'Training', 'step.annotations': 'Annotate',
}, 'en');

test('every page has its crumbs, the page itself last and without a link', () => {
  assert.deepEqual(crumbsFor('projects'), [{ label: 'Projects' }]);
  assert.deepEqual(crumbsFor('new'), [{ label: 'Projects', href: '/' }, { label: 'New project' }]);
  assert.deepEqual(crumbsFor('settings'), [{ label: 'Settings' }], 'the settings are not under a project (#867)');
  assert.deepEqual(crumbsFor('settings', { section: 'Trash' }), [{ label: 'Settings', href: '/settings' }, { label: 'Trash' }], 'App settings › the section shown (#4056)');
  assert.deepEqual(crumbsFor('activity'), [{ label: 'Activity' }]);
  assert.deepEqual(crumbsFor('import'), [{ label: 'Projects', href: '/' }, { label: 'Import a project' }]);
  assert.deepEqual(crumbsFor('notfound'), [{ label: 'Projects', href: '/' }, { label: 'Page not found' }]);
  assert.deepEqual(crumbsFor('notfound', { missing: 'Project not found' }), [{ label: 'Projects', href: '/' }, { label: 'Project not found' }], '#3535');
});

test('the project page names the project, then the step shown', () => {
  assert.deepEqual(crumbsFor('project', { projectId: '7', steps: ['training'] }), [{ label: 'Projects', href: '/' }, { label: '', busy: true, keep: true }],
    'while the project is read the crumb has no name (a skeleton), never "Project #7"');
  assert.deepEqual(crumbsFor('project', { projectId: '7', project: { name: 'Cats' }, steps: ['training'] }), [{ label: 'Projects', href: '/' }, { label: 'Cats', keep: true }]);
  assert.deepEqual(crumbsFor('project', { projectId: '7', project: { name: 'Cats' }, step: 'training', steps: ['training'] }), [
    { label: 'Projects', href: '/' }, { label: 'Cats', href: '/projects/7', keep: true }, { label: 'Training' },
  ]);
});

test('setCrumbs draws links and marks the last crumb as the current page', () => {
  setCrumbs(crumbsFor('project', { projectId: '7', project: { name: 'Cats' }, step: 'training' }));
  const items = [...document.querySelectorAll('#crumbs li')];
  assert.equal(items.length, 3);
  assert.equal(items[0].querySelector('a').getAttribute('href'), '/');
  assert.equal(items[1].querySelector('a').getAttribute('href'), '/projects/7', '#4051: the project crumb is a plain link, the switcher is in the sidebar');
  assert.equal(items[1].querySelector('a').textContent, 'Cats');
  assert.equal(items[1].querySelector('button'), null);
  setCrumbs(crumbsFor('project', { projectId: '7', steps: ['training'] }));
  assert.ok(document.querySelector('#crumbs .crumb-skeleton[aria-busy="true"]'), 'a skeleton while the project is read');
  assert.equal(items[2].querySelector('[aria-current="page"]').textContent, 'Training');
  assert.equal(items[2].querySelector('a'), null);
  setCrumbs(crumbsFor('projects'), null);  // no breadcrumb on the page: nothing to draw, no error
});

test('#1669: the annotator names the project, whose crumb goes back where it was opened from, then Annotate', () => {
  assert.deepEqual(crumbsFor('annotate', { projectId: '7', project: { name: 'Cats' }, back: '/projects/7#annotations/preannotate' }), [
    { label: 'Projects', href: '/' }, { label: 'Cats', href: '/projects/7#annotations/preannotate', keep: true }, { label: 'Annotate' },
  ]);
  assert.deepEqual(crumbsFor('annotate', { projectId: '7' }), [{ label: 'Projects', href: '/' }, { label: 'Annotate' }], '#3166: before the project is read, no empty crumb');
  assert.equal(crumbsFor('annotate', { projectId: '7', project: { name: 'Cats' } })[1].href, '/projects/7', 'without a place to go back to: the project page');
});

test('#4068: a phone keeps one crumb, the project inside a project and the page itself elsewhere', () => {
  setCrumbs(crumbsFor('project', { projectId: '7', project: { name: 'Cats' }, step: 'training' }));
  assert.deepEqual([...document.querySelectorAll('#crumbs li')].map((li) => li.classList.contains('crumb-keep')), [false, true, false]);
  setCrumbs(crumbsFor('new'));
  assert.deepEqual([...document.querySelectorAll('#crumbs li')].map((li) => li.classList.contains('crumb-keep')), [false, true]);
});

test('#2948: a link crumb keeps its text in a span that can be cut, and the whole name is its title', () => {
  setCrumbs(crumbsFor('annotate', { projectId: '7', project: { name: 'A very long project name' } }));
  const link = document.querySelectorAll('#crumbs li')[1].querySelector('a');
  assert.equal(link.title, 'A very long project name');
  assert.equal(link.querySelector('span.crumb-text').textContent, 'A very long project name');
});
