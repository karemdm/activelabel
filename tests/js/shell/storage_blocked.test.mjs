import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

// A browser that blocks site data: merely touching window.localStorage or sessionStorage throws a SecurityError.
const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
for (const name of ['localStorage', 'sessionStorage']) {
  Object.defineProperty(globalThis, name, { configurable: true, get() { throw new window.DOMException('blocked', 'SecurityError'); } });
}
const root = '../../../src/activelabel/web/static/js';
const { setMessages } = await import(`${root}/shell/i18n.js`);
setMessages(JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const store = await import(`${root}/shell/storage.js`);
const trash = await import(`${root}/shell/trash_undo.js`);
const hotkeys = await import(`${root}/shell/hotkeys.js`);
const query = await import(`${root}/pages/projects_query.js`);
const draft = await import(`${root}/pages/new.js`);
const card = await import(`${root}/cv/images/explore_card.js`);
const theme = await import(`${root}/shell/theme.js`);
const layout = await import(`${root}/cv/annotator/annotator_layout.js`);
const picker = await import(`${root}/cv/annotator/class_picker.js`);
const settings = await import(`${root}/cv/annotations/preannotate_settings.js`);

test('the storage helpers give the fallback for every store when the browser blocks the storage', () => {
  for (const where of [undefined, 'local', 'session']) {
    assert.equal(store.readItem('k', 'x', where), 'x');
    assert.equal(store.writeItem('k', 'v', where), false);
    assert.deepEqual(store.readJson('k', 7, where), 7);
    store.removeItem('k', where);
  }
});

test('the project list and its toast start without storage', () => {
  trash.rememberDeleted({ trash: 't', name: 'Birds' });
  assert.equal(trash.showDeletedToast(), null);
  assert.equal(query.remembered('k', ['a', 'b']), 'a');
  assert.equal(query.remembered('k', ['a', 'b'], 'local'), 'a');
  query.remember('k', 'b');
  assert.deepEqual(query.rememberedOrder().desc, true);
});

test('Settings and the shortcuts work without storage', () => {
  assert.equal(hotkeys.oneKeyEnabled(), true);
  hotkeys.storeOneKey(false);
  const keys = hotkeys.createHotkeys();
  assert.equal(typeof keys.list, 'function');
  keys.destroy();
});

test('the other screens that remember a choice start without storage', () => {
  assert.equal(draft.readDraft(), null);
  draft.writeDraft(undefined, { name: 'x' });
  const note = card.exploreCard({ projectId: 1 });
  note.node.querySelector('button').click();
  theme.setTheme('dark');
  assert.equal(layout.queueOpenAtStart(false), false);
  layout.setQueueOpen({ element: document.createElement('div') }, { setQueueOpen() {} }, false, { remember: true });
  assert.deepEqual(picker.rememberClass('p', 'cat'), ['cat']);
  assert.deepEqual(settings.loadSettings(1), {});
  settings.remember({ projectId: 1, settings: {} });
});

test('a storage given by name or as an object is still honoured', () => {
  const data = new Map();
  const mine = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
  assert.equal(store.writeItem('a', '1', mine), true);
  assert.equal(store.readItem('a', null, mine), '1');
});
