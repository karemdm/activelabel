import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';
import { CAPABILITIES, TASKS, projectOf } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');

const { sectionId, sectionsOf, settingsPanel } = await import('../../../../src/activelabel/web/static/js/cv/project/project_settings.js');

test('the sections: General, Classes, Keypoints (only keypoints), Attributes, CVAT, Integrity, Storage, Export and Delete last', () => {
  const tail = ['cvat', 'integrity', 'storage', 'package', 'delete'];
  assert.deepEqual(sectionsOf({ task: 'detection', capabilities: CAPABILITIES.detection }), ['general', 'classes', 'attributes', ...tail]);
  assert.deepEqual(sectionsOf({ task: 'keypoints', capabilities: CAPABILITIES.keypoints }), ['general', 'classes', 'keypoints', 'attributes', ...tail]);
  assert.deepEqual(sectionsOf({ task: 'regression', capabilities: CAPABILITIES.regression }), ['general', 'targets', ...tail]);
  assert.equal(sectionId('classes'), 'settings/classes');
});

test('the panel draws the subnavigation and the sections, and saves the name with a PATCH', async () => {
  setMessages({ 'ps.nav_label': 'Sections', 'ps.nav_general': 'General', 'ps.nav_classes': 'Classes', 'ps.nav_attributes': 'Attributes', 'ps.nav_storage': 'Storage', 'ps.nav_package': 'Export', 'attr.title': 'Label attributes', 'attr.hint': 'h', 'attr.none': 'None', 'attr.add': 'Add', 'storage.title': 'Storage', 'storage.help': 'h', 'package.title': 'Export project', 'package.help': 'h', 'package.button': 'Export', 'ps.nav_cvat': 'CVAT', 'ps.nav_integrity': 'Integrity', 'ps.nav_delete': 'Delete project', 'integrity.title': 'Integrity check', 'integrity.never': 'Not checked yet.', 'ps.cvat_connect': 'No connection', 'ps.cvat_connect_button': 'Set up', 'project.danger_text': 'Deleting removes it.', 'ps.general': 'General', 'ps.save': 'Save changes',
    'field.name': 'Name', 'field.task': 'Type', 'field.description': 'Description', 'task.detection': 'Detection', 'project.saved': 'Saved',
    'ps.classes_heading_other': '{n} classes', 'ps.classes_heading_one': '{n} class', 'ps.new_class': 'New class', 'ps.add': 'Add', 'ps.search': 'Search', 'ps.none': 'None' }, 'en');
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'PATCH') { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => JSON.stringify({ name: 'New name' }) }; }
    return { ok: true, status: 200, text: async () => JSON.stringify({ loaded: false }) };
  };
  try {
    window.requestAnimationFrame = (f) => f();
    globalThis.requestAnimationFrame = window.requestAnimationFrame;
    const ctx = { project: { id: 1, name: 'P', description: '', task: 'detection', capabilities: CAPABILITIES.detection, classes: ['a'], class_colors: {} }, panels: {}, links: [], watchers: [], openSettings: () => {} };
    const panel = settingsPanel({ ctx, projectId: 1, kindActive: () => false, jobStarted: async () => {}, refreshProject: async () => true });
    document.body.replaceChildren(panel.node);
    await panel.mount();
    assert.deepEqual([...panel.node.querySelectorAll('.subnav-link')].map((a) => a.getAttribute('href')), ['#settings/general', '#settings/classes', '#settings/attributes', '#settings/cvat', '#settings/integrity', '#settings/storage', '#settings/package', '#settings/delete']);
    assert.equal(panel.node.querySelector('.subnav-link[href="#settings/delete"]').classList.contains('danger'), true, 'Delete is the red link');
    const save = panel.node.querySelector('.ps-savebar button');
    assert.equal(panel.node.querySelectorAll('.ps-general button, .ps-editor ~ .ps-actions button, .ps-savebar button').length, 1, 'one Save in the whole page');
    assert.equal(save.disabled, true);
    assert.equal(panel.node.querySelector('.ps-savebar').hidden, true, '#3270: nothing to save, no bar over the buttons of the sections');
    assert.equal(panel.pending(), false, 'nothing typed: leaving the page does not ask');
    const name = panel.node.querySelector('#ps-name');
    name.value = 'New name';
    name.dispatchEvent(new window.Event('input'));
    assert.equal(save.disabled, false);
    assert.equal(panel.node.querySelector('.ps-savebar').hidden, false, 'a change shows the bar');
    assert.equal(panel.pending(), true, 'typed and not saved: leaving the page asks (beforeunload)');
    save.click();
    await settle();
    assert.deepEqual(sent, [{ name: 'New name', description: '' }]);
    assert.equal(ctx.project.name, 'New name');
    assert.equal(panel.pending(), false, 'saved: nothing pending');
  } finally { globalThis.fetch = real; }
});

test('#1915: for the 5 tasks the sections follow the capabilities as the task names did before', () => {
  for (const task of TASKS) {
    const sections = sectionsOf(projectOf(task));
    assert.equal(sections.includes('classes') && sections.includes('attributes'), task !== 'regression', task);
    assert.equal(sections.includes('targets'), task === 'regression', task);
    assert.equal(sections.includes('keypoints'), task === 'keypoints', task);
  }
});

test('a page opened on the address of a section marks that section in the subnavigation', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ loaded: false }) });
  try {
    window.history.replaceState(null, '', '#settings/storage');
    window.Element.prototype.scrollIntoView = () => {};
    const ctx = { project: { id: 1, name: 'P', description: '', task: 'detection', capabilities: CAPABILITIES.detection, classes: ['a'], class_colors: {} }, panels: {}, links: [], watchers: [], openSettings: () => {} };
    const panel = settingsPanel({ ctx, projectId: 1, kindActive: () => false, jobStarted: async () => {}, refreshProject: async () => true });
    panel.node.hidden = false;   // the page shows the panel when its step is open
    document.body.replaceChildren(panel.node);
    await panel.mount();
    assert.equal(panel.node.querySelector('.subnav-link[aria-current]').getAttribute('href'), '#settings/storage');
  } finally { globalThis.fetch = real; window.history.replaceState(null, '', '#'); }
});

test('the address moving to another section while the settings are shown scrolls to it and marks it (follow)', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ loaded: false }) });
  const scrolled = [];
  try {
    window.history.replaceState(null, '', '#settings/general');
    window.Element.prototype.scrollIntoView = function scroll() { scrolled.push(this.id); };
    const ctx = { project: { id: 1, name: 'P', description: '', task: 'detection', capabilities: CAPABILITIES.detection, classes: ['a'], class_colors: {} }, panels: {}, links: [], watchers: [], openSettings: () => {} };
    const panel = settingsPanel({ ctx, projectId: 1, kindActive: () => false, jobStarted: async () => {}, refreshProject: async () => true });
    panel.node.hidden = false;
    document.body.replaceChildren(panel.node);
    await panel.mount();
    scrolled.length = 0;
    window.history.replaceState(null, '', '#settings/attributes');
    panel.follow();
    assert.deepEqual(scrolled, ['settings/attributes']);
    assert.equal(panel.node.querySelector('.subnav-link[aria-current]').getAttribute('href'), '#settings/attributes');
    window.history.replaceState(null, '', '#settings/nowhere');
    panel.follow();
    assert.deepEqual(scrolled, ['settings/attributes', 'settings/general'], '#3276: an address that names no section goes to General');
    assert.equal(window.location.hash, '#settings/general', '#3276: and the address says so');
    window.history.replaceState(null, '', '#settings/%');
    panel.follow();
    assert.equal(window.location.hash, '#settings/general', '#3276: a malformed address too');
  } finally { globalThis.fetch = real; window.history.replaceState(null, '', '#'); }
});
