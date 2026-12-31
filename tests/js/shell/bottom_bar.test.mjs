import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM(`<!doctype html><html lang="en"><body>
  <div id="side-project"><nav class="stepper"><button type="button" class="step current" data-step="overview">Overview</button><button type="button" class="step" data-step="curation">Curation</button>
    <div class="step-settings"><button type="button" class="side-link" data-act="edit-project">Project settings</button></div></nav></div>
  <nav id="bottombar"></nav>
</body></html>`, { url: 'http://localhost/projects/7#overview' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, CustomEvent: window.CustomEvent })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { LANGUAGE_EVENT } = await import('../../../src/activelabel/web/static/js/shell/language.js');
const { currentPlace, initBottomBar, markPlace, placeHref } = await import('../../../src/activelabel/web/static/js/shell/bottom_bar.js');

const EN = {
  'nav.bottom': 'Sections', 'nav.more': 'More', 'nav.projects': 'Projects', 'nav.activity': 'Activity', 'nav.settings': 'App settings',
  'step.overview': 'Overview', 'step.images': 'Images', 'step.annotations': 'Annotate', 'step.models': 'Models',
  'step.curation': 'Curation', 'step.datasets': 'Data split', 'step.training': 'Training', 'project.settings': 'Project settings',
};
setMessages(EN, 'en');
const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const bar = document.getElementById('bottombar');
const side = document.getElementById('side-project');
const names = (nodes) => [...nodes].map((n) => n.querySelector('.bottom-label, .menu-label').textContent);

test('the address of each place: the steps of the project, and the pages of the app', () => {
  assert.equal(placeHref('images', '7'), '/projects/7#images');
  assert.equal(placeHref('settings', 'a b'), '/projects/a%20b#settings');
  assert.equal(placeHref('projects', '7'), '/');
  assert.equal(placeHref('activity', ''), '/activity');
  assert.equal(placeHref('app-settings', ''), '/settings');
});

test('the place on screen: the step marked in the sidebar, else the address; Annotate in the annotator; the app pages', () => {
  const empty = document.createElement('div');
  assert.equal(currentPlace('project', side, '#images'), 'overview', 'the sidebar knows the step shown');
  assert.equal(currentPlace('project', empty, '#images/tasks'), 'images', 'before the steps are drawn: the address');
  assert.equal(currentPlace('project', empty, '#explore/map'), 'curation', 'the old address of Curation');
  assert.equal(currentPlace('project', null, ''), 'overview');
  const settings = document.createElement('div');
  settings.innerHTML = '<button class="side-link current">Project settings</button>';
  assert.equal(currentPlace('project', settings, '#overview'), 'settings');
  assert.equal(currentPlace('annotate', null, ''), 'annotations');
  assert.equal(currentPlace('projects', null, ''), 'projects');
  assert.equal(currentPlace('new', null, ''), 'projects');
  assert.equal(currentPlace('import', null, ''), 'projects');
  assert.equal(currentPlace('activity', null, ''), 'activity');
  assert.equal(currentPlace('settings', null, ''), 'app-settings');
  assert.equal(currentPlace('notfound', null, ''), '');
});

test('inside a project: Overview, Images, Annotate, Models and More, with the place on screen marked', () => {
  assert.equal(initBottomBar({ page: 'project', projectId: '7' }), bar);
  assert.equal(bar.getAttribute('aria-label'), 'Sections');
  assert.deepEqual(names(bar.querySelectorAll(':scope > .bottom-item')), ['Overview', 'Images', 'Annotate', 'Models']);
  assert.deepEqual([...bar.querySelectorAll(':scope > a')].map((a) => a.getAttribute('href')), ['/projects/7#overview', '/projects/7#images', '/projects/7#annotations', '/projects/7#models']);
  assert.equal(bar.querySelector('[aria-current="page"]').dataset.place, 'overview');
  const more = bar.querySelector('#bottom-more-button');
  assert.equal(more.querySelector('.bottom-label').textContent, 'More');
  assert.equal(more.getAttribute('aria-controls'), 'bottom-more-panel');
  assert.ok(!more.classList.contains('is-current'));
  assert.deepEqual(names(bar.querySelectorAll('.bottom-sheet a')),
    ['Curation', 'Data split', 'Training', 'Project settings', 'Projects', 'Activity', 'App settings']);
});

test('More opens its sheet; a place chosen there closes it', () => {
  const more = bar.querySelector('#bottom-more-button');
  const sheet = bar.querySelector('#bottom-more-panel');
  more.click();
  assert.ok(!sheet.hidden);
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  sheet.querySelector('[data-place="curation"]').click();
  assert.ok(sheet.hidden);
  sheet.click();   // a click on the sheet itself, not on a place: nothing happens
});

test('the mark follows the steps of the sidebar and the address; More is marked while its sheet has the place', async () => {
  side.querySelector('.step.current').classList.remove('current');
  side.querySelector('[data-step="curation"]').classList.add('current');
  await tick();
  assert.equal(bar.querySelector('.bottom-sheet [aria-current="page"]').dataset.place, 'curation');
  assert.ok(bar.querySelector('#bottom-more-button').classList.contains('is-current'));
  assert.equal(bar.querySelectorAll('[aria-current]').length, 1);
  side.querySelector('[data-step="curation"]').classList.remove('current');
  window.location.hash = '#models';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  assert.equal(bar.querySelector('[aria-current="page"]').dataset.place, 'models');
  assert.ok(!bar.querySelector('#bottom-more-button').classList.contains('is-current'));
});

test('a new language draws the bar again in it, with the mark', () => {
  setMessages({ ...EN, 'nav.bottom': 'Seções', 'step.overview': 'Visão geral', 'nav.more': 'Mais' }, 'pt');
  document.dispatchEvent(new CustomEvent(LANGUAGE_EVENT, { detail: { language: 'pt' } }));
  assert.equal(bar.getAttribute('aria-label'), 'Seções');
  assert.equal(bar.querySelector('[data-place="overview"] .bottom-label').textContent, 'Visão geral');
  assert.equal(bar.querySelector('#bottom-more-button .bottom-label').textContent, 'Mais');
  assert.equal(bar.querySelector('[aria-current="page"]').dataset.place, 'models');
  setMessages(EN, 'en');
});

test('outside a project: Projects, Activity and the settings of the app, with no More', () => {
  bar.id = 'bottombar-project';
  const other = document.body.appendChild(document.createElement('nav'));
  other.id = 'bottombar';
  try {
    assert.equal(initBottomBar({ page: 'activity', projectId: '' }), other);
    assert.deepEqual(names(other.querySelectorAll('.bottom-item')), ['Projects', 'Activity', 'App settings']);
    assert.equal(other.querySelector('#bottom-more-button'), null);
    assert.equal(other.querySelector('[aria-current="page"]').getAttribute('href'), '/activity');
    other.remove();
    assert.equal(initBottomBar({ page: 'projects', projectId: '' }), null, 'a page without the bar: nothing to draw');
  } finally {
    bar.id = 'bottombar';
  }
});

test('markPlace leaves nothing marked for a place the bar does not have', () => {
  markPlace(bar, 'nowhere');
  assert.equal(bar.querySelector('[aria-current]'), null);
});
