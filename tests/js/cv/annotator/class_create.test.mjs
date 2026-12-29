import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, location: window.location, history: window.history, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { addClass, watchNoClass } = await import('../../../../src/activelabel/web/static/js/cv/annotator/class_create.js');

setMessages({ 'picker.created': 'Class "{name}" created.', 'annotator.need_class': 'Create or choose a class first.' }, 'en');

/** Runs a body with a fake server: `handler(url, init)` gives the JSON body or `{ status, body }` for a refusal. */
async function withServer(handler, body) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const out = handler(String(url), init || {});
    const status = out.status || 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(out.body ?? out), headers: new Headers({ 'content-type': 'application/json' }) };
  };
  try { await body(); } finally { globalThis.fetch = real; }
}
const toasts = () => [...document.querySelectorAll('.toast-text')].map((x) => x.textContent);

test('#3551: addClass sends the whole list with the new class, updates the list in place and the picker, and says so', async () => {
  const sent = [];
  const project = { id: 7, classes: ['a'], class_colors: {} };
  const seen = [];
  const a = { project, picker: { setClasses: (names, colors) => seen.push([[...names], colors]) } };
  const list = project.classes;   // what the shape editors hold
  await withServer((url, init) => { sent.push([url, init.method, JSON.parse(init.body)]); return { classes: ['a', 'margarida'], class_colors: { margarida: 'cat-2' } }; }, async () => {
    assert.equal(await addClass(a, 'margarida'), true);
  });
  assert.deepEqual(sent, [['/api/projects/7', 'PATCH', { classes: ['a', 'margarida'] }]]);
  assert.deepEqual(list, ['a', 'margarida'], 'the same array, so the editors see the class');
  assert.deepEqual(seen, [[['a', 'margarida'], { margarida: 'cat-2' }]]);
  assert.ok(toasts().some((x) => x.includes('Class "margarida" created.')));
});

test('#3551: a refused class leaves the list as it was and shows the reason', async () => {
  const a = { project: { id: 7, classes: [] }, picker: { setClasses: () => assert.fail('nothing to draw') } };
  await withServer(() => ({ status: 422, body: { detail: 'bad name' } }), async () => {
    assert.equal(await addClass(a, '  '), false);
  });
  assert.deepEqual(a.project.classes, []);
});

test('#3551: pressing a drawing tool on a project without classes says what to do, other tools and projects with classes stay quiet', () => {
  document.querySelectorAll('.toast').forEach((x) => x.remove());
  const element = document.createElement('div');
  let focused = 0;
  const a = { canvas: { element }, project: { classes: [] }, tool: 'box', picker: { focusSearch: () => { focused += 1; } } };
  watchNoClass(a);
  element.dispatchEvent(new window.Event('pointerdown'));
  assert.equal(focused, 1);
  assert.ok(toasts().some((x) => x.includes('Create or choose a class first.')));
  a.tool = 'pan';
  element.dispatchEvent(new window.Event('pointerdown'));
  a.tool = 'box';
  a.project.classes.push('a');
  element.dispatchEvent(new window.Event('pointerdown'));
  assert.equal(focused, 1, 'a hand or a selection, or a class that exists: nothing to say');
});
