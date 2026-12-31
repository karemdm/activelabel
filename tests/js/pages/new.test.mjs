import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';
import { CAPABILITIES, TASKS } from '../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal ||= function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close ||= function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { addStartFrom, bindNewForm, firstProblem, loadTaskTypes, newProjectForm, openNewProject, readDraft, writeDraft } = await import('../../../src/activelabel/web/static/js/pages/new.js');

setMessages({
  'error.project_name_empty': 'Give the project a name',
  'error.project_name_taken': 'That name is taken',
  'field.classes': 'Classes',
  'field.targets': 'Targets',
  'new.points_required': 'Name the points',
  'new.targets_required': 'Give a target',
  'new.type_required': 'Choose a type',
  'new.title': 'New project',
  'new.create': 'Create project',
  'common.close': 'Close',
}, 'en');

if (!document.getElementById('toasts')) {
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.appendChild(toasts);
}
/* the page reads the capabilities of every task from the server (#1915) */
const TYPES = { types: TASKS.map((task) => ({ task, capabilities: CAPABILITIES[task] })) };
const realFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(TYPES) });
const opened = [];
const dlg = await openNewProject((url) => opened.push(url));
globalThis.fetch = realFetch;
const form = document.getElementById('new-form');
const submit = () => form.dispatchEvent(new window.Event('submit', { cancelable: true }));
const lastToast = () => document.getElementById('toasts').lastElementChild;
const pick = (task) => {
  const input = form.querySelector(`input[value="${task}"]`);
  input.checked = true;
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
};

test('#4063: New project is a dialog over the list, at /projects/new, with no type chosen and Close then Create project', () => {
  assert.equal(dlg.open, true);
  assert.ok(dlg.contains(form));
  assert.equal(location.pathname, '/projects/new', 'a reload (language switch) opens it again');
  assert.equal(form.querySelectorAll('#task-picker input:checked, .task-cards:not(.seg-mode-cards) input:checked').length, 0, 'no type comes ticked');
  const foot = [...form.querySelectorAll('.form-actions button')];
  assert.deepEqual(foot.map((b) => b.textContent), ['Close', 'Create project']);
  assert.ok(foot[1].classList.contains('primary'));
  const order = ['f-name', 'f-desc', 'np-types', 'classes-input'];
  const ids = [...form.querySelectorAll('[id]')].map((n) => n.id).filter((id) => order.includes(id));
  assert.deepEqual(ids, order, 'name, description, then the type, as in Continuous Learning');
});

test('#4063: with a name but no type nothing is sent; the line under the cards says why and the focus goes to them', async () => {
  form.elements.name.value = 'Birds';
  let sent = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async () => { sent += 1; };
  submit();
  await settle();
  globalThis.fetch = real;
  assert.equal(sent, 0);
  const note = document.getElementById('np-types-error');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, 'Choose a type');
  assert.equal(document.activeElement, form.querySelector('.task-cards input'));
  pick('detection');
  assert.equal(note.hidden, true, 'choosing a type answers it');
  form.elements.name.value = '';
  form.elements.name.focus();
});

test('the first problem is the name, then the type, then what the type needs', () => {
  const fake = { elements: { name: { value: '' }, keypoint_names: { value: '' } } };
  const none = () => false;
  assert.equal(firstProblem(fake, '', none, []).field, 'name');
  fake.elements.name.value = 'x';
  assert.equal(firstProblem(fake, '', none, []).field, 'type');
  assert.equal(firstProblem(fake, 'detection', none, []), null);
  assert.equal(firstProblem(fake, 'keypoints', (c) => c === 'keypoint_schema', []).field, 'points');
  assert.equal(firstProblem(fake, 'regression', (c) => c === 'numeric_targets', []).field, 'targets');
});

test('the form gets the task cards and the class chips, and starts on the name', () => {
  assert.equal(form.querySelectorAll('.task-card').length - form.querySelectorAll('.seg-mode-cards .task-card').length, 5);
  assert.equal(document.getElementById('seg-mode-field').hidden, true);   // only a segmentation project has a mode
  assert.ok(form.querySelector('.chips-box'));
  assert.equal(document.activeElement, form.elements.name);
});

test('a regression project names its classes field Targets (#619)', () => {
  const label = document.getElementById('classes-label');
  assert.equal(label.textContent, 'Classes');
  const input = form.querySelector('input[value="regression"]');
  input.checked = true;
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(label.textContent, 'Targets *');
  assert.equal(label.querySelector('.req').textContent, '*', 'required, marked like the name (#2358)');
  const back = form.querySelector('input[value="classification"]');
  back.checked = true;
  back.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(label.textContent, 'Classes');
  assert.equal(label.querySelector('.req'), null, 'classes are optional');
});

test('without a name nothing is sent and the form says why', () => {
  let sent = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async () => { sent += 1; };
  submit();
  globalThis.fetch = real;
  assert.equal(sent, 0);
  assert.equal(form.querySelector('#f-name-error').textContent, 'Give the project a name', 'on the field, where it goes away when the name is typed (#1630)');
});

const sendWith = async () => {
  let body = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    return { ok: false, status: 400, text: async () => JSON.stringify({ code: 'x', detail: 'x', params: {} }) };
  };
  submit();
  await settle();
  globalThis.fetch = real;
  return body;
};

test('a keypoints project asks for point names and sends them; without them nothing is sent (#996)', async () => {
  form.elements.name.value = 'Pose';
  const row = document.getElementById('kp-names-row');
  assert.equal(row.hidden, true);
  pick('keypoints');
  assert.equal(row.hidden, false);
  form.elements.keypoint_names.value = '';
  assert.equal(await sendWith(), null);
  assert.equal(form.querySelector('#f-points-error').textContent, 'Name the points', 'beside the field, not in a toast that stays (#1690)');
  assert.equal(form.elements.keypoint_names.getAttribute('aria-invalid'), 'true');
  assert.equal(document.getElementById('toasts').children.length, 0);
  form.elements.keypoint_names.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(form.elements.keypoint_names.hasAttribute('aria-invalid'), false, 'it goes away when the names change');
  form.elements.keypoint_names.value = ' nose \n\nleft_eye\n';
  const body = await sendWith();
  assert.equal(body.task, 'keypoints');
  assert.deepEqual(body.keypoint_names, ['nose', 'left_eye']);
  pick('classification');
  assert.equal(row.hidden, true);
});

test('a regression project needs at least one target (#996)', async () => {
  form.elements.name.value = 'Age';
  pick('regression');
  document.getElementById('toasts').replaceChildren();
  assert.equal(await sendWith(), null);
  assert.equal(document.getElementById('toasts').children.length, 0, 'no toast for a form error (#1690)');
  const targets = form.querySelector('.chips-box input');   // #1082: the error is under the field too
  assert.equal(targets.getAttribute('aria-invalid'), 'true');
  assert.equal(form.querySelector('#f-targets-error').textContent, 'Give a target');
  assert.match(targets.getAttribute('aria-describedby'), /f-targets-error/);
  targets.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(targets.hasAttribute('aria-invalid'), false);
  assert.equal(form.querySelector('#f-targets-error').hidden, true);
  form.querySelector('.chips-box input').value = 'age';
  const body = await sendWith();
  assert.equal(body.task, 'regression');
  assert.deepEqual(body.classes, ['age']);
  form.querySelector('.chip-x').click();
  pick('classification');
});

test('the project is sent with its name, task and classes; an error gives the button back', async () => {
  form.elements.name.value = '  Cats ';
  form.querySelector('.chips-box input').value = 'cat, dog';
  form.querySelector('input[value="segmentation"]').checked = true;
  form.querySelector('input[value="segmentation"]').dispatchEvent(new window.Event('change', { bubbles: true }));
  let body = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'project_name_taken', detail: 'taken', params: {} }) };
  };
  submit();
  assert.equal(document.getElementById('create-btn').disabled, true);
  await settle();
  globalThis.fetch = real;
  assert.deepEqual(body, { name: 'Cats', description: '', task: 'segmentation', classes: ['cat', 'dog'], segmentation_mode: 'instance' });
  assert.equal(document.getElementById('create-btn').disabled, false);
  /* the taken name stays marked on its field, not only in a toast (#637) */
  const nameError = document.getElementById('f-name-error');
  assert.equal(form.elements.name.getAttribute('aria-invalid'), 'true');
  assert.equal(nameError.hidden, false);
  assert.equal(nameError.textContent, 'That name is taken');
  assert.equal(form.elements.name.getAttribute('aria-describedby'), 'f-name-count f-name-error');
  assert.equal(document.activeElement, form.elements.name);
  form.elements.name.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(form.elements.name.hasAttribute('aria-invalid'), false);
  assert.equal(nameError.hidden, true);
});

test('#986: a segmentation project shows the two mode cards and sends the mode chosen; another task sends none', async () => {
  assert.equal(document.getElementById('seg-mode-field').hidden, false);
  assert.deepEqual([...form.querySelectorAll('.seg-mode-cards input')].map((i) => i.value), ['instance', 'semantic']);
  const semantic = form.querySelector('.seg-mode-cards input[value="semantic"]');
  semantic.checked = true;
  semantic.dispatchEvent(new window.Event('change', { bubbles: true }));
  let body = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { body = JSON.parse(init.body); return { ok: false, status: 500, text: async () => '{}' }; };
  form.elements.name.value = 'Roads';
  submit();
  await settle();
  assert.equal(body.segmentation_mode, 'semantic');
  const detection = form.querySelector('input[value="detection"]');
  detection.checked = true;
  detection.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(document.getElementById('seg-mode-field').hidden, true);
  submit();
  await settle();
  globalThis.fetch = real;
  assert.equal('segmentation_mode' in body, false);
});

test('#4063: creating opens the project; closing gives the list its address back', async () => {
  form.elements.name.value = 'Made';
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: 42 }) });
  submit();
  await settle();
  globalThis.fetch = real;
  assert.deepEqual(opened, ['/projects/42']);
  assert.equal(dlg.isConnected, false);
  assert.equal(location.pathname, '/');
});

/** A sessionStorage stand-in. */
function memoryStorage() {
  const data = new Map();
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k), data };
}

test('the typed form is kept for the reload of a language switch and forgotten when empty (#637)', () => {
  const storage = memoryStorage();
  const draft = { name: 'Cats', description: 'pets', task: 'segmentation', classes: ['cat', 'dog'] };
  writeDraft(storage, draft);
  assert.deepEqual(readDraft(storage), draft);
  writeDraft(storage, { name: '', description: '', task: 'detection', classes: [] });
  assert.equal(readDraft(storage), null);
  writeDraft(storage, draft);
  writeDraft(storage, null);
  assert.equal(storage.data.size, 0);
});

test('a damaged or blocked storage gives an empty form, never an error', () => {
  const storage = memoryStorage();
  storage.setItem('activelabel.new-project-draft', '{not json');
  assert.equal(readDraft(storage), null);
  storage.setItem('activelabel.new-project-draft', '[1]');
  assert.equal(readDraft(storage), null);
  const blocked = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => {} };
  assert.equal(readDraft(blocked), null);
  writeDraft(blocked, { name: 'x' });
  assert.equal(readDraft(), null);
  window.dispatchEvent(new window.Event('pagehide'));   // the page without storage saves nothing and does not throw
});

test('an empty name is marked on its field, with no toast that would stay after the name is typed (#1053, #1630)', async () => {
  form.elements.name.value = '  ';
  assert.equal(await sendWith(), null);
  assert.equal(form.elements.name.getAttribute('aria-invalid'), 'true');
  assert.equal(form.querySelector('#f-name-error').textContent, 'Give the project a name');
  assert.equal(form.elements.name.getAttribute('aria-describedby'), 'f-name-count f-name-error');
  form.elements.name.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(form.elements.name.hasAttribute('aria-invalid'), false);
});

test('#1915: the capabilities of the types come from the server; without them the form asks for nothing extra', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(TYPES) });
  assert.deepEqual(await loadTaskTypes(), CAPABILITIES);
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
  assert.deepEqual(await loadTaskTypes(), {});
  globalThis.fetch = real;
});

test('#4060: Start from a template hides the fields of the type and sends the template, not the classes', async () => {
  const own = /** @type {*} */ (newProjectForm(() => {}));
  document.body.appendChild(own);
  const types = Object.fromEntries(TASKS.map((task) => [task, CAPABILITIES[task]]));
  let made = null;
  const { picker, useStart } = bindNewForm(own, types, {}, (p) => { made = p; });
  assert.equal(addStartFrom(own, picker, { templates: [], projects: [] }), null, 'nothing to start from: no field');
  const street = { id: 't0001', name: 'Street', task: 'detection', classes: ['car'], class_colors: {}, attributes: [], keypoint_names: [] };
  useStart(addStartFrom(own, picker, { templates: [street], projects: [] }));
  const select = own.querySelector('#np-source');
  assert.equal(select.closest('.field').previousElementSibling.querySelector('#f-desc') !== null, true, 'under the description');
  select.value = 'template:t0001';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal(own.querySelector('#np-types').hidden, true);
  assert.equal(own.querySelector('#classes-field-row').hidden, true);
  own.elements.name.value = 'From street';
  let body = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, text: async () => JSON.stringify({ id: 9 }) }; };
  own.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await settle();
  globalThis.fetch = real;
  assert.deepEqual(body, { name: 'From street', description: '', task: 'detection', template: 't0001' });
  assert.deepEqual(made, { id: 9 });
  select.value = '';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal(own.querySelector('#np-types').hidden, false, 'an empty project shows the type cards again');
  own.remove();
});
