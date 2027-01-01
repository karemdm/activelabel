import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body data-page="project"><button type="button" id="help-button">?</button></body></html>', {
  url: 'http://localhost/projects/7#images',
});
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, location: window.location, CustomEvent: window.CustomEvent,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
/* jsdom has no modal dialogs: enough of one for the help to open and close */
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() {
  if (!this.hasAttribute('open')) return;
  this.removeAttribute('open');
  this.dispatchEvent(new window.Event('close'));
};
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { LOOP, helpScreen, initHelp, setShortcutsOpener, showHelp } = await import('../../../src/activelabel/web/static/js/shell/help_dialog.js');

const STEPS = { overview: 'Overview', images: 'Images', curation: 'Curation', annotations: 'Annotate', datasets: 'Data split', training: 'Training', models: 'Models', settings: 'Project settings' };
const messages = (lang) => ({
  'help.title': lang === 'pt' ? 'Ajuda' : 'Help', 'help.this_screen': lang === 'pt' ? 'Esta tela: {screen}' : 'This screen: {screen}',
  'help.what_to_do': 'What to do here', 'help.next': 'The next step is at the top of Overview.', 'help.open_overview': 'Open Overview',
  'help.loop_title': 'How the app works', 'help.loop_again': 'Then train again.', 'help.shortcuts': 'Keyboard shortcuts', 'common.close': 'Close',
  'projects.title': 'Projects', 'activity.title': 'Activity', 'settings.title': 'App settings',
  ...Object.fromEntries(Object.entries(STEPS).map(([k, v]) => [`step.${k}`, v])),
  ...Object.fromEntries(LOOP.map((s) => [`help.loop.${s}`, `do ${s}.`])),
  'help.screen.images.what': 'The images of the project.', 'help.screen.images.do': 'Add images with New task.',
  'help.screen.overview.what': 'Where the project stands.', 'help.screen.overview.do': 'Follow the next step.',
});
setMessages(messages('en'), 'en');

test('the help names the screen of every page and of every tab of a project', () => {
  assert.equal(helpScreen('projects', ''), 'projects');
  assert.equal(helpScreen('', ''), 'projects');
  assert.equal(helpScreen('activity', ''), 'activity');
  assert.equal(helpScreen('settings', '#shortcuts'), 'app_settings');
  assert.equal(helpScreen('annotate', ''), 'annotations');
  assert.equal(helpScreen('project', '#curation'), 'curation');
  assert.equal(helpScreen('project', '#training/run/3'), 'training');
  assert.equal(helpScreen('project', ''), 'overview');
  assert.equal(helpScreen('project', '#nothing'), 'overview');
});

test('? opens the help of the screen with the next step, the loop and the shortcuts, and Close gives the focus back', () => {
  initHelp();
  const button = document.getElementById('help-button');
  button.click();
  const dlg = document.querySelector('dialog.help-dialog');
  assert.ok(dlg && dlg.open);
  assert.equal(dlg.querySelector('.help-heading').textContent, 'This screen: Images');
  assert.match(dlg.textContent, /The images of the project\.[\s\S]*Add images with New task\./);
  assert.equal(dlg.querySelector('.help-next a').getAttribute('href'), '/projects/7#overview');
  const steps = [...dlg.querySelectorAll('.help-loop li')];
  assert.equal(steps.length, 6);
  assert.equal(steps[0].textContent, 'Images: do images.');
  assert.equal(steps[2].querySelector('a').getAttribute('href'), '/projects/7#annotations');
  assert.equal(dlg.querySelector('a.btn').getAttribute('href'), '/settings#shortcuts');
  assert.equal(dlg.querySelector('a.btn').textContent, 'Keyboard shortcuts');
  dlg.querySelector('[data-leave="close"]').click();
  assert.equal(document.querySelector('dialog.help-dialog'), null);
  assert.equal(document.activeElement, button);
});

test('#4400: inside the annotator the shortcuts button closes the help and opens the list in place', () => {
  let opened = 0;
  setShortcutsOpener(() => { opened += 1; });
  const dlg = showHelp(null);
  assert.equal(dlg.querySelector('a.btn'), null);
  const button = [...dlg.querySelectorAll('button.btn')].find((b) => b.textContent === 'Keyboard shortcuts');
  button.click();
  assert.equal(opened, 1);
  assert.equal(document.querySelector('dialog.help-dialog'), null);
  setShortcutsOpener(null);
  assert.equal(showHelp(null).querySelector('a.btn').getAttribute('href'), '/settings#shortcuts');
});

test('the help is written again when the language changes while it is open', () => {
  const dlg = showHelp(null);
  setMessages(messages('pt'), 'pt');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(dlg.querySelector('#help-title').textContent, 'Ajuda');
  assert.equal(dlg.querySelector('.help-heading').textContent, 'Esta tela: Images');
  dlg.close();
  setMessages(messages('en'), 'en');
});

test('outside a project the help names the page and links no step', () => {
  document.body.dataset.page = 'projects';
  window.history.replaceState(null, '', '/');
  const dlg = showHelp(null);
  assert.equal(dlg.querySelector('.help-heading').textContent, 'This screen: Projects');
  assert.equal(dlg.querySelector('.help-next'), null);
  assert.equal(dlg.querySelector('.help-loop a'), null);
  dlg.close();
});
