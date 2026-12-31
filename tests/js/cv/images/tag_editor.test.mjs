import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, KeyboardEvent: window.KeyboardEvent, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { applyTagChange, countTags, createTagEditor } = await import('../../../../src/activelabel/web/static/js/cv/images/tag_editor.js');

setMessages({ 'tags.count': '{n} of {total}', 'tags.none': 'No tags yet.', 'tags.empty': 'Type a tag.', 'tags.rename': 'Rename the tag {name}', 'tags.remove': 'Remove the tag {name}' }, 'en');
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Answers every request with `answer`, keeping what was asked. */
function serve(answer, status = 200) {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push([init.method, String(url), JSON.parse(init.body)]);
    return { ok: status < 400, status, text: async () => JSON.stringify(answer) };
  };
  return asked;
}

test('#4119: the tags of some images are counted and sorted by name', () => {
  assert.deepEqual(countTags([{ id: 'a', tags: ['night', 'b'] }, { id: 'b', tags: ['night'] }, { id: 'c' }]), [{ name: 'b', count: 1 }, { name: 'night', count: 2 }]);
});

test('#4119: a change is written into the images: added once, removed, renamed and joined with a tag of that name', () => {
  const images = [{ id: 'a', tags: ['x'] }, { id: 'b', tags: ['night', 'x'] }, { id: 'c' }];
  applyTagChange(images, { kind: 'add', name: 'x' });
  assert.deepEqual(images.map((i) => i.tags), [['x'], ['night', 'x'], ['x']]);
  applyTagChange(images, { kind: 'rename', name: 'night', to: 'x' });
  assert.deepEqual(images[1].tags, ['x']);
  applyTagChange(images, { kind: 'remove', name: 'x' });
  assert.deepEqual(images.map((i) => i.tags), [[], [], []]);
});

test('#4119: the chips say how many of the images have each tag; with none, one line says so', () => {
  const editor = createTagEditor({ projectId: 2, onChange: () => {} });
  editor.show([{ id: 'a', tags: ['night'] }, { id: 'b' }]);
  assert.equal(editor.node.querySelector('.tag-count').textContent, '1 of 2');
  editor.show([{ id: 'a' }]);
  assert.equal(editor.node.querySelector('.tag-none').textContent, 'No tags yet.');
});

test('#4119: a tag typed is added to every image, the page is told and the box offers the tags of the project', async () => {
  const asked = serve({ total: 2, changed: 1 });
  const seen = [];
  const editor = createTagEditor({ projectId: 2, onChange: (c) => seen.push(c), known: () => ['dusk', 'night'] });
  document.body.replaceChildren(editor.node);
  editor.show([{ id: 'a', tags: ['night'] }, { id: 'b' }]);
  const input = editor.node.querySelector('.tag-input');
  input.dispatchEvent(new Event('focus'));
  assert.deepEqual([...editor.node.querySelectorAll('datalist option')].map((o) => o.value), ['dusk', 'night']);
  input.value = '  ';
  editor.node.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  assert.equal(editor.node.querySelector('.field-error').textContent, 'Type a tag.');
  input.value = ' night  sky ';
  editor.node.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(asked, [['POST', '/api/projects/2/curation/scope/tag', { ids: ['a', 'b'], tag: 'night sky' }]]);
  assert.deepEqual(seen, [{ kind: 'add', name: 'night sky' }]);
  assert.equal(input.value, '');
  assert.deepEqual([...editor.node.querySelectorAll('.tag-text')].map((x) => x.textContent), ['night', 'night sky']);
});

test('#4119: × takes a tag off the images, and a refusal is said under the editor', async () => {
  const asked = serve({ total: 1, changed: 1 });
  const editor = createTagEditor({ projectId: 2, onChange: () => {} });
  editor.show([{ id: 'a', tags: ['night', 'x'] }]);
  editor.node.querySelector('.tag-off').click();
  await tick();
  assert.deepEqual(asked[0], ['POST', '/api/projects/2/curation/scope/untag', { ids: ['a'], tag: 'night' }]);
  assert.deepEqual([...editor.node.querySelectorAll('.tag-text')].map((x) => x.textContent), ['x']);
  serve({ code: 'tag_invalid', detail: 'Type a tag without commas.' }, 400);
  editor.node.querySelector('.tag-off').click();
  await tick();
  assert.notEqual(editor.node.querySelector('.field-error').textContent, '');
  assert.equal(editor.node.querySelectorAll('.tag-chip').length, 1, 'the tag stays');
});

test('#4119: a click on the name renames the tag in the project; Esc leaves the rename', async () => {
  const asked = serve({ name: 'dusk', images: 4 });
  const seen = [];
  const editor = createTagEditor({ projectId: 2, onChange: (c) => seen.push(c) });
  document.body.replaceChildren(editor.node);
  editor.show([{ id: 'a', tags: ['night'] }]);
  editor.node.querySelector('.tag-name').click();
  let box = editor.node.querySelector('.tag-rename input');
  box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(editor.node.querySelector('.tag-rename'), null);
  editor.node.querySelector('.tag-name').click();
  box = editor.node.querySelector('.tag-rename input');
  box.value = 'dusk';
  editor.node.querySelector('.tag-rename').dispatchEvent(new Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(asked, [['PATCH', '/api/projects/2/images/tags', { tag: 'night', to: 'dusk' }]]);
  assert.deepEqual(seen, [{ kind: 'rename', name: 'night', to: 'dusk' }]);
  assert.equal(editor.node.querySelector('.tag-text').textContent, 'dusk');
  assert.equal(document.activeElement, editor.node.querySelector('.tag-name'));
});

test('#4119: Esc empties the box while it holds text, and lets Esc through when it is empty', () => {
  const editor = createTagEditor({ projectId: 2, onChange: () => {} });
  const input = editor.node.querySelector('.tag-input');
  input.value = 'abc';
  const full = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  input.dispatchEvent(full);
  assert.equal(input.value, '');
  assert.equal(full.defaultPrevented, true);
  const empty = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  input.dispatchEvent(empty);
  assert.equal(empty.defaultPrevented, false);
});
