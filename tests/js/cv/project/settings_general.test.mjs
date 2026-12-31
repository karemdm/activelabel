import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { wait } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Event: window.Event, Node: window.Node, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.requestAnimationFrame = (f) => f();
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
globalThis.requestAnimationFrame = window.requestAnimationFrame;
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');

const { generalChanged, generalFacts, generalSection } = await import('../../../../src/activelabel/web/static/js/cv/project/settings_general.js');

setMessages({ 'ps.general': 'General', 'ps.save': 'Save', 'field.name': 'Name', 'field.task': 'Type', 'field.description': 'Description', 'project.saved': 'Saved', 'project.rename_cvat': 'Goes to CVAT.',
  'task.segmentation': 'Segmentation', 'task.detection': 'Detection', 'segmode.field': 'Mode', 'segmode.instance': 'Objects', 'segmode.semantic': 'Regions', 'segmode.instance.help': 'i', 'segmode.semantic.help': 's',
  'error.segmentation_mode_has_instance_models': 'Delete the {count} instance models first.', 'error.segmentation_mode_overlap': 'Overlapping objects: check them.', 'error.project_name_empty': 'Name needed', 'ps.batch_teaches': 'Train on batches',
  'ps.edit': 'Edit…', 'ps.edit_title': 'Edit project', 'ps.edit_save': 'Save', 'ps.no_description': 'No description', 'ps.yes': 'Yes', 'ps.no': 'No', 'common.cancel': 'Cancel', 'common.close': 'Close' }, 'en');


test('the General form is changed by a new name, description or segmentation mode only', () => {
  const p = { name: 'P', description: 'd' };
  assert.equal(generalChanged(p, { name: ' P ', description: 'd' }), false);
  assert.equal(generalChanged(p, { name: 'Q', description: 'd' }), true);
  assert.equal(generalChanged({ name: 'P' }, { name: 'P', description: '' }), false);
  assert.equal(generalChanged(p, { name: 'P', description: '' }), true);
  const seg = { name: 'R', description: '', task: 'segmentation', capabilities: CAPABILITIES.segmentation, segmentation_mode: 'semantic' };
  assert.equal(generalChanged(seg, { name: 'R', description: '', mode: 'semantic' }), false);
  assert.equal(generalChanged(seg, { name: 'R', description: '', mode: 'instance' }), true);
  assert.equal(generalChanged({ ...seg, segmentation_mode: null }, { name: 'R', description: '', mode: 'instance' }), false, 'no mode saved counts as objects apart');
});

/**
 * Draws the section and opens its Edit dialog.
 * @param {object} page The page object.
 * @returns {{section: object, dlg: HTMLDialogElement}} The section and the open dialog.
 */
function openEdit(page) {
  const section = generalSection(page, 'settings/general');
  document.body.replaceChildren(section.node, Object.assign(document.createElement('div'), { id: 'toasts' }));
  section.node.querySelector('#ps-edit').click();
  return { section, dlg: document.querySelector('dialog[open]') };
}

const submit = (dlg) => dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
const typeIn = (field, value) => { field.value = value; field.dispatchEvent(new window.Event('input')); };

test('#4066: General shows the project as text with "Edit…"; no field is editable on the page', () => {
  const page = { ctx: { project: { id: 1, name: 'Cars', description: 'Line 1\nLine 2', task: 'detection', capabilities: CAPABILITIES.detection, batch_teaches: true }, links: [] }, refreshProject: async () => true };
  const section = generalSection(page, 'settings/general');
  assert.equal(section.node.querySelectorAll('input, textarea').length, 0);
  assert.deepEqual([...section.node.querySelectorAll('dt')].map((d) => d.textContent), ['Name', 'Description', 'Train on batches']);
  assert.deepEqual([...section.node.querySelectorAll('dd')].map((d) => d.textContent), ['Cars', 'Line 1\nLine 2', 'Yes']);
  assert.equal(section.node.querySelector('#ps-edit').textContent, 'Edit…');
  assert.equal(section.node.querySelector('.ps-type'), null, 'the type is in the title of the page (#3699)');
  const seg = generalFacts({ name: 'R', task: 'segmentation', capabilities: CAPABILITIES.segmentation, segmentation_mode: 'semantic' });
  assert.deepEqual([...seg.querySelectorAll('dd')].map((d) => d.textContent), ['R', 'No description', 'Regions', 'No']);
});

test('#4066: the Edit dialog has every field of General; Save sends them, closes, redraws the text and gives the focus back', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { if (init.method === 'PATCH') sent.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => JSON.stringify({ name: 'Cars 2', batch_teaches: true }) }; };
  try {
    const page = { ctx: { project: { id: 1, name: 'Cars', description: '', task: 'detection', capabilities: CAPABILITIES.detection }, links: [] }, refreshProject: async () => true };
    const { section, dlg } = openEdit(page);
    assert.deepEqual([...dlg.querySelectorAll('.field > label')].map((l) => l.textContent), ['Name', 'Description', 'Train on batches']);
    assert.equal(dlg.querySelector('fieldset'), null, 'a project of another type has no mode field');
    assert.equal(dlg.querySelector('#ps-name-hint'), null);
    assert.equal(dlg.querySelector('#ps-name').getAttribute('aria-describedby'), 'ps-name-count');
    const save = dlg.querySelector('button[type=submit]');
    assert.equal(save.disabled, true, 'nothing changed yet');
    typeIn(dlg.querySelector('#ps-name'), 'Cars 2');
    const box = dlg.querySelector('#ps-batch');
    assert.equal(box.getAttribute('aria-describedby'), 'ps-batch-hint');
    box.checked = true;
    box.dispatchEvent(new window.Event('change'));
    assert.equal(save.disabled, false);
    submit(dlg);
    await wait();
    assert.deepEqual(sent, [{ name: 'Cars 2', description: '', batch_teaches: true }], 'the batch option is sent because it changed');
    assert.equal(dlg.isConnected, false, 'the dialog closed');
    assert.deepEqual([...section.node.querySelectorAll('dd')].map((d) => d.textContent), ['Cars 2', 'No description', 'Yes']);
    assert.equal(document.activeElement, section.node.querySelector('#ps-edit'));
  } finally { globalThis.fetch = real; }
});

test('#4066: an empty name is not sent and the name of a project linked to CVAT says it goes there', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { if (init.method === 'PATCH') sent.push(init.body); return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    const page = { ctx: { project: { id: 1, name: 'Cars', description: '', task: 'detection', capabilities: CAPABILITIES.detection }, links: [{ tool: 'cvat' }] }, refreshProject: async () => true };
    const { dlg } = openEdit(page);
    assert.equal(dlg.querySelector('#ps-name-hint').textContent, 'Goes to CVAT.');
    assert.equal(dlg.querySelector('#ps-name').getAttribute('aria-describedby'), 'ps-name-hint ps-name-count', 'the hint and the counter are read with the field');
    typeIn(dlg.querySelector('#ps-name'), '  ');
    submit(dlg);
    await wait();
    assert.deepEqual(sent, []);
    assert.equal(dlg.querySelector('#ps-name-error').textContent, 'Name needed');
    assert.equal(dlg.isConnected, true, 'the dialog stays with what was typed');
  } finally { globalThis.fetch = real; document.querySelectorAll('dialog').forEach((d) => d.remove()); }
});

test('a segmentation project switches its mode in the dialog: the warning before saving, the 409 under the cards, the overlap warning after', async () => {
  const real = globalThis.fetch;
  const sent = [];
  const project = { id: 23, name: 'Roads', description: '', task: 'segmentation', capabilities: CAPABILITIES.segmentation, segmentation_mode: 'semantic' };
  const answer = { current: { ok: false, status: 409, body: { code: 'segmentation_mode_has_instance_models', detail: 'x', params: { count: 2 } } } };
  globalThis.fetch = async (url, init = {}) => {
    if (init.method !== 'PATCH') return { ok: true, status: 200, text: async () => '{}' };
    sent.push(JSON.parse(init.body));
    return { ok: answer.current.ok, status: answer.current.status, text: async () => JSON.stringify(answer.current.body) };
  };
  try {
    const page = { ctx: { project, links: [] }, refreshProject: async () => true };
    const { dlg } = openEdit(page);
    const save = dlg.querySelector('button[type=submit]');
    const choose = (mode) => { const r = dlg.querySelector(`#ps-segmode-${mode}`); r.checked = true; r.dispatchEvent(new window.Event('change')); };
    assert.equal(dlg.querySelector('#ps-segmode-semantic').checked, true);
    assert.equal(dlg.querySelector('.seg-mode-note').hidden, true);
    choose('instance');
    assert.equal(dlg.querySelector('.seg-mode-note').hidden, false, 'going back to objects apart warns before saving');
    assert.equal(save.disabled, false);
    submit(dlg);
    await wait();
    assert.equal(sent[0].segmentation_mode, 'instance');
    const error = dlg.querySelector('fieldset .field-error');
    assert.equal(error.hidden, false);
    assert.equal(error.textContent, 'Delete the 2 instance models first.');
    assert.equal(dlg.isConnected, true, 'a refusal keeps the dialog open');
    choose('semantic');
    assert.equal(error.hidden, true, 'choosing again clears it');
    assert.equal(save.disabled, true, 'back to what is saved: nothing to save');
    choose('instance');
    answer.current = { ok: true, status: 200, body: { ...project, segmentation_mode: 'instance', warnings: [{ code: 'segmentation_mode_overlap', params: {} }] } };
    submit(dlg);
    await wait();
    assert.equal(page.ctx.project.segmentation_mode, 'instance');
    assert.ok([...document.querySelectorAll('#toasts > *')].some((n) => n.dataset.text === 'Overlapping objects: check them.'));
  } finally { globalThis.fetch = real; document.querySelectorAll('dialog').forEach((d) => d.remove()); }
});

test('#4072: the batch option counts as a change only when it differs from the saved one', () => {
  assert.equal(generalChanged({ name: 'P' }, { name: 'P', description: '', batch: false }), false);
  assert.equal(generalChanged({ name: 'P' }, { name: 'P', description: '', batch: true }), true);
  assert.equal(generalChanged({ name: 'P', batch_teaches: true }, { name: 'P', description: '', batch: true }), false);
});
