import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, history: window.history, sessionStorage: window.sessionStorage, localStorage: window.localStorage, FormData: window.FormData })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal ||= function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close ||= function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { headButtons, createExample, openExample } = await import('../../../src/activelabel/web/static/js/pages/new_project_menu.js');

setMessages({
  'projects.new': 'New project', 'projects.import_project': 'Import a project', 'projects.example_button': 'Example project', 'projects.new_cvat': 'Import from CVAT',
  'projects.example_name': 'Example project', 'projects.example_description': 'd', 'projects.example_making': 'Creating the example project…',
}, 'en');

test('#4061: the head has Import a project, Example project and New project, the primary last, as in Continuous Learning', async () => {
  const gone = [];
  const buttons = headButtons((url) => gone.push(url));
  assert.deepEqual(buttons.map((b) => b.textContent), ['Import a project', 'Example project', 'New project']);
  assert.deepEqual(buttons.map((b) => b.classList.contains('primary')), [false, false, true]);
  assert.ok(buttons[0].querySelector('svg') && buttons[2].querySelector('svg'), 'Import and New project carry their icon');
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ types: [] }) });
  buttons[2].click();   // #4063: New project opens its dialog over the list, it leaves no page
  for (let i = 0; i < 20 && !document.querySelector('dialog.np-dialog'); i += 1) await new Promise((r) => setTimeout(r, 0));
  globalThis.fetch = real;
  const dialog = document.querySelector('dialog.np-dialog');
  assert.ok(dialog && dialog.open);
  assert.deepEqual(gone, []);
  dialog.close();
  assert.equal(location.pathname, '/');
});

test('#1457: the example is made by the backend, which numbers a taken name', async () => {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push([String(url), init]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 7 }) };
  };
  try {
    const project = await createExample();
    assert.equal(project.id, 7);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls.length, 1);
  assert.ok(calls[0][0].endsWith('/projects/example'));
  assert.equal(calls[0][1].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0][1].body), { name: 'Example project', description: 'd' });
});

test('#3221: the example says at once that it is being made, and a second click meanwhile makes no second project', async () => {
  const calls = [];
  const gone = [];
  let answer;
  document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
  const real = globalThis.fetch;
  globalThis.fetch = (url) => { calls.push(String(url)); return new Promise((resolve) => { answer = resolve; }); };
  try {
    const first = openExample((url) => gone.push(url));
    const second = openExample((url) => gone.push(url));
    assert.equal(second, first, 'the second click waits for the same project');
    assert.ok(document.body.textContent.includes('Creating the example project…'), 'the notice shows before the answer');
    await new Promise((resolve) => setTimeout(resolve, 0));
    answer({ ok: true, status: 200, text: async () => JSON.stringify({ id: 9 }) });
    await first;
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(gone, ['/projects/9']);
});

test('#4061: Import a project opens the package dialog, which leads to CVAT too; Example project makes the example', async () => {
  const gone = [];
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: 9 }) });
  try {
    const [importBtn, example] = headButtons((url) => gone.push(url));
    importBtn.click();
    const dialog = document.querySelector('dialog');
    assert.ok(dialog, 'the package dialog opens');
    assert.equal(dialog.querySelector('[data-act="import-cvat"]').getAttribute('href'), '/projects/import');
    dialog.close();
    example.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(gone, ['/projects/9']);
  } finally { globalThis.fetch = real; }
});
