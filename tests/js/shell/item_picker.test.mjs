import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pause, settle, until } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event, KeyboardEvent: window.KeyboardEvent })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { footText, itemPicker, readRecentItems, rememberItem, RECENT_MAX, TYPE_DELAY } = await import('../../../src/activelabel/web/static/js/shell/item_picker.js');

setMessages({ 'item_picker.showing': 'Showing {shown} of {total}', 'item_picker.count': '{n} in all', 'item_picker.none': 'Nothing found', 'item_picker.recent': 'Recent', 'item_picker.results': 'Results', 'item_picker.search': 'Search {what}', 'item_picker.more': 'More' }, 'en');
const ITEMS = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, name: `Task ${i + 1}` }));

/** A picker over 120 items, pages of 50, that records what it read and what was picked. */
function make(extra = {}) {
  const asked = [];
  const picked = [];
  const picker = itemPicker({
    id: 'tp', label: 'Task', allText: 'All tasks', text: (x) => x.name, key: (x) => String(x.id), meta: (x) => `#${x.id}`,
    load: async (query, offset) => {
      asked.push([query, offset]);
      const found = ITEMS.filter((x) => x.name.toLowerCase().includes(query.toLowerCase()));
      return { items: found.slice(offset, offset + 50), total: found.length };
    },
    onPick: (x) => picked.push(x), ...extra,
  });
  document.body.replaceChildren(picker.node);
  return { picker, asked, picked, node: picker.node };
}

test('#1701: the foot says how many items are shown of how many', () => {
  assert.equal(footText(50, 2600), 'Showing 50 of 2,600');
  assert.equal(footText(7, 7), '7 in all');
  assert.equal(footText(0, 0), 'Nothing found');
});

test('#1701: the items used last are kept newest first, without repeats and at most RECENT_MAX', () => {
  localStorage.clear();
  for (let i = 1; i <= RECENT_MAX + 2; i += 1) rememberItem('k', { id: i }, (x) => String(x.id));
  rememberItem('k', { id: 3 }, (x) => String(x.id));
  const kept = readRecentItems('k').map((x) => x.id);
  assert.equal(kept.length, RECENT_MAX);
  assert.deepEqual(kept.slice(0, 2), [3, RECENT_MAX + 2]);
  localStorage.setItem('al.recent.bad', '{not json');
  assert.deepEqual(readRecentItems('bad'), []);
});

test('#1701: opening reads one page; the list says so and reads more on demand', async () => {
  localStorage.clear();
  const { node, asked } = make();
  node.querySelector('#tp-btn').click();
  await settle();
  assert.equal(node.querySelector('.ipk-pop').hidden, false);
  assert.equal(node.querySelectorAll('[role=option]').length, 51);   // every task + 50
  assert.equal(node.querySelector('.ipk-foot').textContent, 'Showing 50 of 120');
  node.querySelector('.ipk-more').click();
  await settle();
  assert.deepEqual(asked, [['', 0], ['', 50]]);
  assert.equal(node.querySelector('.ipk-foot').textContent, 'Showing 100 of 120');
});

test('#1701: typing searches after a pause, the arrows move and Enter picks; the pick is remembered', async () => {
  localStorage.clear();
  const { node, asked, picked } = make({ recentKey: 'p1' });
  node.querySelector('#tp-btn').click();
  await settle();
  const input = node.querySelector('#tp-search');
  input.value = 'task 11';
  input.dispatchEvent(new Event('input'));
  await until(() => node.querySelector('.ipk-foot')?.textContent === '11 in all', { message: 'the search is listed after the pause' });
  assert.deepEqual(asked.at(-1), ['task 11', 0]);
  assert.equal(node.querySelector('.ipk-foot').textContent, '11 in all');   // 11, 110-119
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
  assert.equal(input.getAttribute('aria-activedescendant'), 'tp-opt-1');
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  assert.equal(picked[0].id, 110);
  assert.equal(node.querySelector('.ipk-pop').hidden, true);
  assert.equal(node.querySelector('.ipk-value').textContent, 'Task 110');
  assert.equal(document.activeElement, node.querySelector('#tp-btn'));
  assert.deepEqual(readRecentItems('p1').map((x) => x.id), [110]);
});

test('#3060: Enter and the arrows right after typing wait for the list of what was typed', async () => {
  const { node, picked } = make({});
  node.querySelector('#tp-btn').click();
  await settle();
  const input = node.querySelector('#tp-search');
  input.value = 'task 11';
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));   // ignored: the list is still the old one
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  assert.deepEqual(picked, [], 'nothing is picked from the old list');
  await until(() => picked.length === 1, { message: 'the first match of what was typed is picked once it is listed' });
  assert.equal(picked[0].id, 11);
  assert.equal(node.querySelector('.ipk-pop').hidden, true);
});

test('#1701: with nothing typed the items used last come first, read again; Esc closes', async () => {
  localStorage.clear();
  rememberItem('p2', { id: 7, name: 'Old name' }, (x) => String(x.id));
  rememberItem('p2', { id: 999, name: 'Gone' }, (x) => String(x.id));
  const { node, picked } = make({ recentKey: 'p2', fresh: async () => [{ id: 7, name: 'Task 7' }] });
  node.querySelector('#tp-btn').click();
  await settle();
  const texts = [...node.querySelectorAll('.ipk-list li')].map((li) => li.textContent);
  assert.deepEqual(texts.slice(0, 4), ['All tasks', 'Recent', 'Task 7#7', 'Results']);
  assert.equal(texts.filter((x) => x.startsWith('Task 7#')).length, 1, 'a recent item is not listed twice');
  node.querySelectorAll('[role=option]')[0].click();
  assert.deepEqual(picked, [null]);
  node.querySelector('#tp-btn').click();
  await settle();
  node.querySelector('#tp-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(node.querySelector('.ipk-pop').hidden, true);
});

test('#1701: an answer to an older search is dropped', async () => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const picker = itemPicker({
    id: 'sl', label: 'Task', text: (x) => x.name, key: (x) => String(x.id), onPick: () => {},
    load: async (query) => (query === 'old' ? (await slow, { items: [{ id: 1, name: 'old' }], total: 1 }) : { items: [{ id: 2, name: 'new' }], total: 1 }),
  });
  document.body.replaceChildren(picker.node);
  picker.open();
  const input = picker.node.querySelector('#sl-search');
  input.value = 'old';
  input.dispatchEvent(new Event('input'));
  await pause(TYPE_DELAY + 10);   // the subject is the pause: the first search must be sent before the second key
  input.value = 'new';
  input.dispatchEvent(new Event('input'));
  await pause(TYPE_DELAY + 10);   // the subject is the pause: the first search must be sent before the second key
  release();
  await settle();
  assert.deepEqual([...picker.node.querySelectorAll('[role=option]')].map((o) => o.textContent), ['new']);
  picker.close();
});

test('#4460: the search box is a text field, so one Esc closes the picker even with text typed', () => {
  const { node } = make({ label: 'Project' });
  assert.equal(node.querySelector('.ipk-search').getAttribute('type'), 'text');
});

test('#2016: the label of the search box follows the language (the name of what is picked is a text of its own)', () => {
  const { node } = make({ label: 'Project' });
  document.body.append(node);
  const box = node.querySelector('.ipk-search');
  assert.equal(box.getAttribute('aria-label'), 'Search project');
  setMessages({ 'item_picker.search': 'Buscar {what}' }, 'pt-BR');
  node.querySelector('.ipk-label').textContent = 'Projeto';   // the swap of the page has changed it already
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(box.getAttribute('aria-label'), 'Buscar projeto');
  assert.equal(box.getAttribute('placeholder'), 'Buscar projeto');
  setMessages({ 'item_picker.search': 'Search {what}' }, 'en');
});

test('#2201: the name of the item picked, and the names in the list, are marked as the person\'s; the empty text is the interface', async () => {
  const { picker, node } = make();
  assert.equal(node.querySelector('.ipk-value').hasAttribute('translate'), false, 'the "All tasks" text is the interface');
  picker.setValue({ id: 3, name: 'Explore' });
  assert.equal(node.querySelector('.ipk-value').getAttribute('translate'), 'no');
  picker.setValue(null);
  assert.equal(node.querySelector('.ipk-value').hasAttribute('translate'), false);
  picker.open();
  await settle();
  const names = [...node.querySelectorAll('.ipk-name')];
  assert.equal(names[0].hasAttribute('translate'), false, 'the "all" row');
  assert.ok(names.slice(1).every((n) => n.getAttribute('translate') === 'no'));
});

test('#2352: a failed search empties the list, so Enter cannot pick from the search before', async () => {
  localStorage.clear();
  let fail = false;
  const picked = [];
  const picker = itemPicker({
    id: 'ff', label: 'Task', text: (x) => x.name, key: (x) => String(x.id), onPick: (x) => picked.push(x),
    load: async (query) => { if (fail) throw new Error('down'); return { items: [{ id: 1, name: `found ${query}` }], total: 1 }; },
  });
  document.body.replaceChildren(picker.node);
  setMessages({ 'item_picker.failed': 'Failed', 'item_picker.loading': 'Loading' }, 'en');
  picker.node.querySelector('#ff-btn').click();
  await settle();
  assert.equal(picker.node.querySelectorAll('[role=option]').length, 1);
  fail = true;
  const input = picker.node.querySelector('#ff-search');
  input.value = 'x';
  input.dispatchEvent(new Event('input'));
  await until(() => picker.node.querySelector('.ipk-foot').textContent === 'Failed', { message: 'the failure is said' });
  assert.equal(picker.node.querySelectorAll('[role=option]').length, 0, 'no stale option is left');
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  assert.deepEqual(picked, []);
});

test('#2352: the end of a "more" read of an older search does not end the loading of the newer one', async () => {
  localStorage.clear();
  let releaseMore;
  const more = new Promise((resolve) => { releaseMore = resolve; });
  let releaseNew;
  const slowNew = new Promise((resolve) => { releaseNew = resolve; });
  const picker = itemPicker({
    id: 'lm', label: 'Task', text: (x) => x.name, key: (x) => String(x.id), onPick: () => {},
    load: async (query, offset) => {
      if (query === '' && offset === 0) return { items: [{ id: 1, name: 'a' }], total: 3 };
      if (query === '' && offset === 1) { await more; return { items: [{ id: 2, name: 'b' }], total: 3 }; }
      await slowNew;
      return { items: [{ id: 9, name: 'z' }], total: 1 };
    },
  });
  document.body.replaceChildren(picker.node);
  setMessages({ 'item_picker.loading': 'Loading', 'item_picker.count': '{n} in all', 'item_picker.showing': 'Showing {shown} of {total}' }, 'en');
  picker.node.querySelector('#lm-btn').click();
  await settle();
  picker.node.querySelector('.ipk-more').click();   // the older search starts reading its next page
  const input = picker.node.querySelector('#lm-search');
  input.value = 'z';
  input.dispatchEvent(new Event('input'));
  await until(() => picker.node.querySelector('.ipk-foot').textContent === 'Loading', { message: 'the new search is loading' });
  releaseMore();
  await settle();
  assert.equal(picker.node.querySelector('.ipk-foot').textContent, 'Loading', 'still loading the newer search');
  releaseNew();
  await settle();
  assert.equal(picker.node.querySelector('.ipk-foot').textContent, '1 in all');
});
