import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/activity' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { newList, syncList } = await import('../../../src/activelabel/web/static/js/pages/activity_list.js');
setMessages({ 'queue.running': 'Running', 'queue.position': 'Waiting · #{n}', 'activity.actions': 'Actions for {what}' }, 'en');

const line = (id, done, extra = {}) => ({ id, kind: 'training', name: `Job ${id}`, status: 'running', position: null, done, total: 10, project_id: 1, project_name: 'Cats', when: '', error: '', ...extra });
const none = () => () => [];

test('syncList keeps the rows and their focus, and patches only the row whose progress changed', () => {
  const list = newList();
  document.body.append(list);
  syncList(list, [line('a', 1), line('b', 2)], none, () => () => {});
  const [a, b] = [...list.children];
  a.querySelector('button').focus();
  syncList(list, [line('a', 1), line('b', 5)], none, () => () => {});
  assert.equal(list.children[0], a);
  assert.equal(list.children[1], b);
  assert.equal(document.activeElement, a.querySelector('button'));
  assert.match(b.textContent, /50%/);
});

test('syncList adds a new row on top, drops a gone one and moves rows only when the order changed', () => {
  const list = newList();
  document.body.append(list);
  syncList(list, [line('a', 1), line('b', 2)], none, () => () => {});
  const [a, b] = [...list.children];
  syncList(list, [line('c', 3), line('a', 1), line('b', 2)], none, () => () => {});
  assert.deepEqual([...list.children].map((li) => li.dataset.job), ['c', 'a', 'b']);
  assert.equal(list.children[1], a);
  syncList(list, [line('b', 2), line('c', 3)], none, () => () => {});
  assert.deepEqual([...list.children].map((li) => li.dataset.job), ['b', 'c']);
  assert.equal(list.children[0], b);
});
