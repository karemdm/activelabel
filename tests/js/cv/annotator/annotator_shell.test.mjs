import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><nav id="crumbs"></nav><div id="side-project"></div></body></html>', { url: 'http://localhost/projects/3/annotate' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const s = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_shell.js');

setMessages({ 'nav.projects': 'Projects', 'step.annotations': 'Annotate', 'step.overview': 'Overview', 'step.images': 'Images', 'project.settings': 'Project settings', 'project.steps': 'Project steps', 'app.name': 'ActiveLabel' }, 'en');

test('#1669: the sidebar lists the steps of the project as links to its page, with Annotate current', () => {
  const links = s.sideSteps(3);
  const all = links.flatMap((node) => (node.tagName === 'A' ? [node] : [...node.querySelectorAll('a')]));
  assert.equal(all[0].getAttribute('href'), '/projects/3#overview');
  const current = all.filter((a) => a.getAttribute('aria-current') === 'page');
  assert.deepEqual(current.map((a) => a.getAttribute('href')), ['/projects/3#annotations']);
  assert.equal(all.at(-1).getAttribute('href'), '/projects/3#settings');
  assert.ok(all.some((a) => a.getAttribute('href') === '/projects/3#images'));
});

test('#1669: showShell writes the breadcrumb (the project crumb goes back) and the steps of the sidebar', () => {
  s.showShell({ id: 3, name: 'Cats' }, '/projects/3#annotations/preannotate');
  const crumbs = [...document.querySelectorAll('#crumbs li')].map((li) => li.textContent);
  assert.deepEqual(crumbs, ['Projects', 'Cats', 'Annotate']);
  assert.equal(document.querySelector('#crumbs li:nth-child(2) a').getAttribute('href'), '/projects/3#annotations/preannotate');
  assert.equal(document.querySelector('#side-project nav.stepper').getAttribute('aria-label'), 'Project steps');
  assert.equal(document.querySelector('#side-project [aria-current="page"]').dataset.step, 'annotations');
});

test('#3423: showShell names the tab as the breadcrumb, also on a message page', () => {
  s.showShell({ id: 3, name: 'Cats' }, '/projects/3#annotations');
  assert.equal(document.title, 'Annotate · Cats · ActiveLabel');
});
