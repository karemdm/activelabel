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

test('the sections: General, Classes, Keypoints (only keypoints), Attributes, Geometry issues (detection and segmentation, #4079), CVAT, Integrity, Storage, Export and Delete last', () => {
  const tail = ['cvat', 'integrity', 'storage', 'package', 'delete'];
  assert.deepEqual(sectionsOf({ task: 'detection', capabilities: CAPABILITIES.detection }), ['general', 'classes', 'attributes', 'checks', ...tail]);
  assert.deepEqual(sectionsOf({ task: 'segmentation', capabilities: CAPABILITIES.segmentation }), ['general', 'classes', 'attributes', 'checks', ...tail]);
  assert.deepEqual(sectionsOf({ task: 'keypoints', capabilities: CAPABILITIES.keypoints }), ['general', 'classes', 'keypoints', 'attributes', ...tail]);
  assert.deepEqual(sectionsOf({ task: 'regression', capabilities: CAPABILITIES.regression }), ['general', 'targets', ...tail]);
  assert.equal(sectionId('classes'), 'settings/classes');
});

test('the panel draws the subnavigation and the sections; the Danger zone closes the page out of the subnavigation and General edits in its dialog (#4066)', async () => {
  setMessages({ 'ps.nav_label': 'Sections', 'ps.nav_general': 'General', 'ps.nav_classes': 'Classes', 'ps.nav_attributes': 'Attributes', 'ps.nav_storage': 'Storage', 'ps.nav_package': 'Export', 'attr.title': 'Label attributes', 'attr.hint': 'h', 'attr.none': 'None', 'attr.add': 'Add', 'storage.title': 'Storage', 'storage.help': 'h', 'package.title': 'Export project', 'package.help': 'h', 'package.button': 'Export', 'ps.nav_cvat': 'CVAT', 'ps.nav_integrity': 'Integrity', 'ps.danger_title': 'Danger zone', 'ps.danger_button': 'Delete project…', 'ps.edit': 'Edit…', 'ps.yes': 'Yes', 'ps.no': 'No', 'ps.no_description': 'No description', 'integrity.title': 'Integrity check', 'integrity.never': 'Not checked yet.', 'ps.cvat_connect': 'No connection', 'ps.cvat_connect_button': 'Set up', 'project.danger_text': 'Deleting removes it.', 'ps.general': 'General', 'ps.save': 'Save changes',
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
    assert.deepEqual([...panel.node.querySelectorAll('.subnav-link')].map((a) => a.getAttribute('href')), ['#settings/general', '#settings/classes', '#settings/attributes', '#settings/checks', '#settings/cvat', '#settings/integrity', '#settings/storage', '#settings/package']);
    assert.equal(panel.node.querySelector('.subnav-link.danger'), null, 'no red item in the subnavigation');
    const sections = [...panel.node.querySelectorAll('.settings-body > .ps-section')];
    assert.equal(sections.at(-1).id, 'settings/delete', 'the Danger zone is the last section of the page');
    assert.equal(sections.at(-1).querySelector('h2').textContent, 'Danger zone');
    assert.equal(panel.node.querySelector('#settings\\/general input, #settings\\/general textarea'), null, 'General is text');
    assert.equal(panel.node.querySelector('#ps-edit').textContent, 'Edit…');
    assert.equal(panel.node.querySelector('.ps-savebar').hidden, true, '#3270: nothing to save, no bar over the buttons of the sections');
    assert.equal(panel.pending(), false, 'nothing typed: leaving the page does not ask');
    assert.deepEqual(sent, []);
  } finally { globalThis.fetch = real; }
});

test('#1915: for the 5 tasks the sections follow the capabilities as the task names did before', () => {
  for (const task of TASKS) {
    const sections = sectionsOf(projectOf(task));
    assert.equal(sections.includes('classes') && sections.includes('attributes'), task !== 'regression', task);
    assert.equal(sections.includes('targets'), task === 'regression', task);
    assert.equal(sections.includes('keypoints'), task === 'keypoints', task);
    assert.equal(sections.includes('checks'), ['detection', 'segmentation'].includes(task), task);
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
