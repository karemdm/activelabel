import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, sessionStorage: window.sessionStorage, localStorage: window.localStorage, FormData: window.FormData })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { newProjectMenu, createExample } = await import('../../../src/activelabel/web/static/js/pages/new_project_menu.js');

setMessages({
  'projects.new': 'New project', 'projects.new_blank': 'Blank', 'projects.new_blank_hint': 'b', 'projects.new_cvat': 'From CVAT', 'projects.new_cvat_hint': 'c',
  'projects.new_package': 'Package', 'projects.new_package_hint': 'p', 'projects.new_example': 'Example', 'projects.new_example_hint': 'e',
  'projects.example_name': 'Example project', 'projects.example_description': 'd',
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

test('#1385: the example is a classification project; a taken name gets a number', async () => {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push([String(url), init]);
    if (String(url).endsWith('/projects') && calls.filter((c) => c[0].endsWith('/projects')).length === 1) {
      return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'project_name_taken', detail: 'taken' }), json: async () => ({}) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 7 }) };
  };
  const canvas = window.HTMLCanvasElement.prototype;
  canvas.getContext = () => ({ fillRect() {}, set fillStyle(v) {} });
  canvas.toBlob = (cb) => cb(new window.Blob(['x'], { type: 'image/png' }));
  try {
    const project = await createExample();
    assert.equal(project.id, 7);
  } finally {
    globalThis.fetch = real;
  }
  const made = calls.filter((c) => c[0].endsWith('/projects')).map((c) => JSON.parse(c[1].body));
  assert.deepEqual(made.map((m) => m.name), ['Example project', 'Example project 2']);
  assert.equal(made[1].task, 'classification');
  assert.deepEqual(made[1].classes, ['red', 'green', 'blue']);
  assert.ok(calls.at(-1)[0].endsWith('/projects/7/images'));
  assert.equal(calls.at(-1)[1].body.getAll('files').length, 9);
});
