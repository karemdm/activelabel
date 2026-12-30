import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, sessionStorage: window.sessionStorage, localStorage: window.localStorage, FormData: window.FormData })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal ||= function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close ||= function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { newProjectMenu, createExample, openExample } = await import('../../../src/activelabel/web/static/js/pages/new_project_menu.js');

setMessages({
  'projects.new': 'New project', 'projects.new_blank': 'Blank', 'projects.new_blank_hint': 'b', 'projects.new_cvat': 'From CVAT', 'projects.new_cvat_hint': 'c',
  'projects.new_package': 'Package', 'projects.new_package_hint': 'p', 'projects.new_example': 'Example', 'projects.new_example_hint': 'e',
  'projects.example_name': 'Example project', 'projects.example_description': 'd', 'projects.example_making': 'Creating the example project…',
}, 'en');

test('#1385: one button opens a menu of four entries, each with a line of description', () => {
  const gone = [];
  const wrap = newProjectMenu((url) => gone.push(url));
  document.body.appendChild(wrap);
  const trigger = wrap.querySelector('button');
  assert.equal(trigger.textContent, 'New project ▾');
  assert.ok(trigger.classList.contains('primary'));
  trigger.click();
  const items = [...wrap.querySelectorAll('[role="menuitem"]')];
  assert.deepEqual(items.map((i) => i.querySelector('.menu-label').textContent), ['Blank', 'From CVAT', 'Package', 'Example']);
  assert.ok(items.every((i) => i.querySelector('.menu-reason')));
  items[0].click();
  assert.deepEqual(gone, ['/projects/new']);
  trigger.click();
  wrap.querySelectorAll('[role="menuitem"]')[1].click();
  assert.deepEqual(gone, ['/projects/new', '/projects/import']);
  wrap.remove();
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

test('#2064: the glyph of the menu button is hidden from screen readers, so the name is the text alone', () => {
  const trigger = newProjectMenu(() => {}).querySelector('button');
  const glyph = trigger.querySelector('[aria-hidden="true"]');
  assert.equal(glyph.textContent.trim(), '▾');
  assert.equal(trigger.textContent.replace(glyph.textContent, '').trim(), 'New project');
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

test('the package entry opens the import dialog and the example entry makes the example project', async () => {
  const gone = [];
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: 9 }) });
  try {
    const wrap = newProjectMenu((url) => gone.push(url));
    document.body.appendChild(wrap);
    const open = () => { wrap.querySelector('button').click(); return wrap.querySelectorAll('[role="menuitem"]'); };
    open()[2].click();
    assert.ok(document.querySelector('dialog'), 'the package dialog opens');
    document.querySelector('dialog').close();
    open()[3].click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(gone, ['/projects/9']);
    wrap.remove();
  } finally { globalThis.fetch = real; }
});
