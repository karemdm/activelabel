import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { newTaskDialog } = await import('../../../src/activelabel/web/static/js/cv/new_task.js');

/** The dialog on a page of a detection project; `hooks` records what the page is asked to redraw. */
function makeDialog() {
  const hooks = { tasks: 0, classes: 0 };
  const ctx = { project: { id: 2, task: 'detection', classes: [] }, panels: {}, busy: new Set() };
  const page = { ctx, projectId: 2, showTab: () => {} };
  const dialog = newTaskDialog(page, { onTasksChanged: async () => { hooks.tasks += 1; }, onClassesApplied: async () => { hooks.classes += 1; } });
  document.body.append(...dialog.nodes);
  return { dialog, hooks };
}

const choose = (name) => {
  const input = document.getElementById('file-input');
  Object.defineProperty(input, 'files', { value: [Object.assign(new Blob(['x'], { type: 'image/png' }), { name })], configurable: true });
  input.dispatchEvent(new window.Event('change'));
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const clean = () => document.body.replaceChildren();

test('the dialog opens empty, with the name hint the page gives, and Create is off until files are chosen (#868)', () => {
  const { dialog } = makeDialog();
  try {
    dialog.setNamePlaceholder('Task 4');
    dialog.open();
    assert.equal(document.querySelector('dialog.new-task-dialog').open, true);
    assert.equal(document.getElementById('task-name').placeholder, 'Task 4');
    assert.equal(document.getElementById('new-task-create').disabled, true);
    choose('a.png');
    assert.equal(document.getElementById('new-task-create').disabled, false);
  } finally { clean(); }
});

test('a task made from files redraws the page once, and the result card says it', async () => {
  const { dialog, hooks } = makeDialog();
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push(`${options.method} ${url}`);
    const body = options.method === 'POST' ? { task: { id: 5 }, report: { added: 1 } } : { closed: true };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    dialog.open();
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    assert.deepEqual(calls, ['POST /api/projects/2/tasks', 'PATCH /api/projects/2/tasks/5']);
    assert.equal(hooks.tasks, 1);
    assert.ok(document.querySelector('.report-card'));
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('#342: a name the server rejects is said once, under the field; the files wait; the cancelled form starts empty', async () => {
  const { dialog } = makeDialog();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = { code: 'task_name_taken', params: { name: 'Task 1' } };
    return { ok: false, status: 409, text: async () => JSON.stringify(body) };
  };
  try {
    dialog.open();
    const name = document.getElementById('task-name');
    name.value = 'Task 1';
    choose('a.png');
    document.getElementById('new-task-create').click();   // chosen files wait for Create (#868)
    await settle();
    const said = document.getElementById('task-name-error');
    assert.equal(said.hidden, false);
    assert.equal(name.getAttribute('aria-invalid'), 'true');
    assert.equal(name.getAttribute('aria-describedby'), 'task-name-error');
    assert.equal(document.querySelectorAll('dialog.new-task-dialog .report-line').length, 0, 'no second and third message');
    const create = document.getElementById('new-task-create');
    assert.equal(create.disabled, false, 'the files wait for another name');
    assert.deepEqual([...create.parentElement.children].map((b) => b.id), ['new-task-close', 'new-task-create']);   // Cancel, then the primary (#868)
    name.value = 'Task 2';
    name.dispatchEvent(new window.Event('input'));
    assert.equal(said.hidden, true);                  // typing clears the message
    assert.equal(name.hasAttribute('aria-invalid'), false);
    document.querySelector('dialog.new-task-dialog').close();
    dialog.open();                                    // Cancel and open again
    assert.equal(name.value, '');
    assert.equal(document.getElementById('new-task-create').disabled, true);   // shown, off until files are chosen (#868)
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('a wrong number of images per job is said under its field and nothing is sent', async () => {
  const { dialog } = makeDialog();
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => { sent += 1; return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    dialog.open();
    document.getElementById('task-job-size').value = '0';
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    assert.equal(sent, 0);
    assert.equal(document.getElementById('task-job-size-error').hidden, false);
    assert.equal(document.getElementById('task-job-size').getAttribute('aria-invalid'), 'true');
  } finally {
    globalThis.fetch = real;
    clean();
  }
});
