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
globalThis.requestAnimationFrame = window.requestAnimationFrame;
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');

const { generalChanged, generalSection } = await import('../../../../src/activelabel/web/static/js/cv/project/settings_general.js');

setMessages({ 'ps.general': 'General', 'ps.save': 'Save', 'field.name': 'Name', 'field.task': 'Type', 'field.description': 'Description', 'project.saved': 'Saved', 'project.rename_cvat': 'Goes to CVAT.',
  'task.segmentation': 'Segmentation', 'task.detection': 'Detection', 'segmode.field': 'Mode', 'segmode.instance': 'Objects', 'segmode.semantic': 'Regions', 'segmode.instance.help': 'i', 'segmode.semantic.help': 's',
  'error.segmentation_mode_has_instance_models': 'Delete the {count} instance models first.', 'error.segmentation_mode_overlap': 'Overlapping objects: check them.', 'error.project_name_empty': 'Name needed', 'ps.batch_teaches': 'Train on batches' }, 'en');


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

test('a project of another type has no mode field and sends none; the name hint shows only when linked to CVAT', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { if (init.method === 'PATCH') sent.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    const page = { ctx: { project: { id: 1, name: 'Cars', description: '', task: 'detection', capabilities: CAPABILITIES.detection }, links: [] }, refreshProject: async () => true };
    const section = generalSection(page, 'settings/general');
    document.body.replaceChildren(section.node);
    assert.equal(section.node.querySelector('fieldset'), null);
    assert.equal(section.node.querySelector('#ps-name-hint'), null);
    const name = section.node.querySelector('#ps-name');
    name.value = 'Cars 2';
    name.dispatchEvent(new window.Event('input'));
    section.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.deepEqual(sent, [{ name: 'Cars 2', description: '' }]);
    const linked = generalSection({ ...page, ctx: { ...page.ctx, links: [{ tool: 'cvat' }] } }, 'settings/general');
    assert.equal(linked.node.querySelector('#ps-name-hint').textContent, 'Goes to CVAT.');
    assert.equal(linked.node.querySelector('#ps-name').getAttribute('aria-describedby'), 'ps-name-hint ps-name-count', 'the hint and the counter are read with the field');
    assert.equal(section.node.querySelector('#ps-name').getAttribute('aria-describedby'), 'ps-name-count');
  } finally { globalThis.fetch = real; }
});

test('a segmentation project switches its mode: the warning before saving, the 409 under the cards, the overlap warning after', async () => {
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
    const section = generalSection(page, 'settings/general');
    document.body.replaceChildren(section.node, Object.assign(document.createElement('div'), { id: 'toasts' }));
    const choose = (mode) => { const r = section.node.querySelector(`#ps-segmode-${mode}`); r.checked = true; r.dispatchEvent(new window.Event('change')); };
    assert.equal(section.node.querySelector('#ps-segmode-semantic').checked, true);
    assert.equal(section.node.querySelector('.seg-mode-note').hidden, true);
    choose('instance');
    assert.equal(section.node.querySelector('.seg-mode-note').hidden, false, 'going back to objects apart warns before saving');
    assert.equal(section.dirty(), true);
    section.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.equal(sent[0].segmentation_mode, 'instance');
    const error = section.node.querySelector('fieldset .field-error');
    assert.equal(error.hidden, false);
    assert.equal(error.textContent, 'Delete the 2 instance models first.');
    choose('semantic');
    assert.equal(error.hidden, true, 'choosing again clears it');
    assert.equal(section.dirty(), false, 'back to what is saved: nothing to save');
    choose('instance');
    answer.current = { ok: true, status: 200, body: { ...project, segmentation_mode: 'instance', warnings: [{ code: 'segmentation_mode_overlap', params: {} }] } };
    section.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.equal(page.ctx.project.segmentation_mode, 'instance');
    assert.ok([...document.querySelectorAll('#toasts > *')].some((n) => n.dataset.text === 'Overlapping objects: check them.'));
  } finally { globalThis.fetch = real; }
});

test('#3699: the type is not repeated in the section: it is in the title of the page', () => {
  const page = { ctx: { project: { id: 23, name: 'Roads', description: '', task: 'detection', capabilities: CAPABILITIES.detection }, links: [] }, refreshProject: async () => true };
  const section = generalSection(page, 'settings/general');
  assert.equal(section.node.querySelector('.ps-type'), null);
  assert.deepEqual([...section.node.querySelectorAll('.field > label')].map((l) => l.textContent), ['Name', 'Description', 'Train on batches']);
});

test('#3586: leaving the name field saves a new name by itself and says Saved beside it; Esc puts the saved name back first; Enter does not save twice', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { if (init.method === 'PATCH') sent.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => JSON.stringify({ name: 'Cars 2' }) }; };
  try {
    const page = { ctx: { project: { id: 1, name: 'Cars', description: '', task: 'detection', capabilities: CAPABILITIES.detection }, links: [] }, refreshProject: async () => true };
    const section = generalSection(page, 'settings/general');
    document.body.replaceChildren(section.node);
    const name = section.node.querySelector('#ps-name');
    const mark = section.node.querySelector('.ps-saved');
    assert.equal(mark.hidden, true);
    name.value = 'Cars 3';
    name.dispatchEvent(new window.Event('input'));
    name.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(name.value, 'Cars', 'Esc takes the saved name back');
    name.value = 'Cars 2';
    name.dispatchEvent(new window.Event('input'));
    name.dispatchEvent(new window.Event('change'));
    section.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));   // Enter fires change, then submit
    await wait();
    assert.deepEqual(sent, [{ name: 'Cars 2', description: '' }], 'one save');
    assert.equal(mark.hidden, false, 'Saved beside the field');
    name.value = '';
    name.dispatchEvent(new window.Event('change'));
    await wait();
    assert.equal(sent.length, 1, 'an empty name is not sent');
  } finally { globalThis.fetch = real; }
});

test('#4072: the box "Train on the suggestions accepted in a batch" marks the form changed, is sent only when changed and Reset puts it back', async () => {
  assert.equal(generalChanged({ name: 'P' }, { name: 'P', description: '', batch: false }), false);
  assert.equal(generalChanged({ name: 'P' }, { name: 'P', description: '', batch: true }), true);
  assert.equal(generalChanged({ name: 'P', batch_teaches: true }, { name: 'P', description: '', batch: true }), false);
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => { if (init.method === 'PATCH') sent.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => JSON.stringify({ batch_teaches: true }) }; };
  try {
    const page = { ctx: { project: { id: 1, name: 'Cars', description: '', task: 'detection', capabilities: CAPABILITIES.detection }, links: [] }, refreshProject: async () => true };
    const section = generalSection(page, 'settings/general');
    document.body.replaceChildren(section.node);
    const box = section.node.querySelector('#ps-batch');
    assert.equal(box.checked, false);
    assert.equal(section.node.querySelector('label[for="ps-batch"]').textContent, 'Train on batches');
    assert.equal(box.getAttribute('aria-describedby'), 'ps-batch-hint');
    box.checked = true;
    box.dispatchEvent(new window.Event('change'));
    assert.equal(section.dirty(), true);
    section.reset();
    assert.equal(box.checked, false, 'Reset takes the saved value');
    assert.equal(section.dirty(), false);
    box.checked = true;
    box.dispatchEvent(new window.Event('change'));
    assert.equal(await section.save(true), true);
    assert.deepEqual(sent, [{ name: 'Cars', description: '', batch_teaches: true }]);
    assert.equal(page.ctx.project.batch_teaches, true);
    assert.equal(section.dirty(), false);
  } finally { globalThis.fetch = real; }
});
