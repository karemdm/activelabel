import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');

const { generalChanged, sectionId, sectionsOf, settingsPanel } = await import('../../../src/activelabel/web/static/js/cv/project_settings.js');

test('the sections: General, Classes (not for regression), CVAT, Integrity, More and Delete last', () => {
  assert.deepEqual(sectionsOf({ task: 'detection' }), ['general', 'classes', 'cvat', 'integrity', 'more', 'delete']);
  assert.deepEqual(sectionsOf({ task: 'regression' }), ['general', 'cvat', 'integrity', 'more', 'delete']);
  assert.equal(sectionId('classes'), 'settings/classes');
});

test('the General form is changed by a new name or description only', () => {
  const p = { name: 'P', description: 'd' };
  assert.equal(generalChanged(p, { name: ' P ', description: 'd' }), false);
  assert.equal(generalChanged(p, { name: 'Q', description: 'd' }), true);
  assert.equal(generalChanged({ name: 'P' }, { name: 'P', description: '' }), false);
  assert.equal(generalChanged(p, { name: 'P', description: '' }), true);
});

test('the panel draws the subnavigation and the sections, and saves the name with a PATCH', async () => {
  setMessages({ 'ps.nav_label': 'Sections', 'ps.nav_general': 'General', 'ps.nav_classes': 'Classes', 'ps.nav_more': 'More', 'ps.nav_cvat': 'CVAT', 'ps.nav_integrity': 'Integrity', 'ps.nav_delete': 'Delete project', 'integrity.title': 'Integrity check', 'integrity.never': 'Not checked yet.', 'ps.cvat_connect': 'No connection', 'ps.cvat_connect_button': 'Set up', 'project.danger_text': 'Deleting removes it.', 'ps.general': 'General', 'ps.save': 'Save changes',
    'field.name': 'Name', 'field.task': 'Type', 'field.description': 'Description', 'task.detection': 'Detection', 'ps.more': 'More', 'ps.more_text': 'x', 'ps.more_open': 'Open', 'project.saved': 'Saved',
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
    const ctx = { project: { id: 1, name: 'P', description: '', task: 'detection', classes: ['a'], class_colors: {} }, panels: {}, links: [], watchers: [], openSettings: () => {} };
    const panel = settingsPanel({ ctx, projectId: 1, kindActive: () => false, jobStarted: async () => {}, refreshProject: async () => true });
    document.body.replaceChildren(panel.node);
    await panel.mount();
    assert.deepEqual([...panel.node.querySelectorAll('.subnav-link')].map((a) => a.getAttribute('href')), ['#settings/general', '#settings/classes', '#settings/cvat', '#settings/integrity', '#settings/more', '#settings/delete']);
    assert.equal(panel.node.querySelector('.subnav-link[href="#settings/delete"]').classList.contains('danger'), true, 'Delete is the red link');
    const save = panel.node.querySelector('.ps-general button[type="submit"]');
    assert.equal(save.disabled, true);
    const name = panel.node.querySelector('#ps-name');
    name.value = 'New name';
    name.dispatchEvent(new window.Event('input'));
    assert.equal(save.disabled, false);
    panel.node.querySelector('.ps-general').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(sent, [{ name: 'New name', description: '' }]);
    assert.equal(ctx.project.name, 'New name');
  } finally { globalThis.fetch = real; }
});
