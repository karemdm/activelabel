import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const o = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_order.js');
setMessages({
  'annotator.order_label': 'Order', 'annotator.order_default': 'Import order', 'annotator.order_useful': 'Most useful first',
  'annotator.order_help_default': 'Import order: as added.', 'annotator.order_help_useful': 'Most useful first: the round first.',
  'annotator.order_info': 'What do these orders mean?', 'annotator.order_not_ready': 'Ready after the next round.',
  'annotator.order_announce_useful': 'Order changed: most useful first.', 'annotator.order_announce_default': 'Order changed: the import order.',
}, 'en');

const items = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/** Answers the order of the newest round and records the addresses read. */
function fakeUseful(answer) {
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(url); return { ok: true, status: 200, text: async () => JSON.stringify(answer) }; };
  return calls;
}

test('#4075: the ranked images come first in their rank, the others keep the import order', () => {
  const rank = new Map([['d', 0], ['b', 1], ['z', 2]]);
  assert.deepEqual(o.orderedRows([0, 1, 3, 4], items, rank), [3, 1, 0, 4]);
  const rows = [0, 2];
  assert.equal(o.orderedRows(rows, items, new Map()), rows, 'nothing ranked: the same places');
  assert.equal(o.orderedRows(rows, items, rank), rows, 'no ranked image in the chip: the same places');
});

test('#4075: the order is kept per project and type, an unknown one is the usual', () => {
  localStorage.setItem(o.orderKey(1, 'detection'), 'useful');
  localStorage.setItem(o.orderKey(2, 'detection'), 'sideways');
  assert.equal(o.readOrder(1, 'detection'), 'useful');
  assert.equal(o.readOrder(1, 'classification'), 'default');
  assert.equal(o.readOrder(2, 'detection'), 'default');
  localStorage.clear();
});

test('#4075: "Most useful first" puts the round first under "Not annotated", marks each tile with its reason and is kept', async () => {
  localStorage.clear();
  const calls = fakeUseful({ round: 2, items: [{ id: 'c', reason: 'unsure' }, { id: 'a', reason: 'looks_new' }] });
  const changes = [];
  const menu = o.createOrderMenu({ projectId: 7, task: 'detection', onChange: (user) => changes.push(user) });
  menu.show('todo');
  assert.equal(menu.element.hidden, false);
  const select = menu.element.querySelector('select');
  assert.deepEqual([...select.options].map((x) => x.textContent), ['Import order', 'Most useful first']);
  const rows = [0, 1, 2];
  assert.equal(menu.apply(rows, items, 'todo'), rows, 'the usual order: the places as they are');
  select.value = 'useful';
  select.dispatchEvent(new window.Event('change'));
  await tick();
  assert.deepEqual(calls, ['/api/projects/7/active-learning/useful']);
  assert.deepEqual(changes, [true]);
  assert.equal(localStorage.getItem(o.orderKey(7, 'detection')), 'useful');
  assert.equal(menu.element.querySelector('[role="status"]').textContent, 'Order changed: most useful first.');
  assert.deepEqual(menu.apply(rows, items, 'todo'), [2, 0, 1]);
  assert.equal(menu.apply(rows, items, 'todo'), menu.apply(rows, items, 'todo'), 'the same places give the same answer');
  assert.equal(menu.reasonOf(items[2]), 'unsure');
  assert.equal(menu.reasonOf(items[1]), null);
  assert.equal(menu.apply(rows, items, 'all'), rows, 'another chip keeps the import order');
  assert.equal(menu.reasonOf(items[2]), null, 'and its tiles have no reason');
  menu.show('all');
  assert.equal(menu.element.hidden, true, 'the menu shows under "Not annotated" only');
  select.value = 'default';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(menu.apply(rows, items, 'todo'), rows);
  assert.equal(localStorage.getItem(o.orderKey(7, 'detection')), 'default');
});

test('#4075: without a round the order is not ready: the "?" is marked and says when, the list keeps the import order', async () => {
  localStorage.setItem(o.orderKey(8, 'classification'), 'useful');
  const calls = fakeUseful({ round: null, items: [] });
  const changes = [];
  const menu = o.createOrderMenu({ projectId: 8, task: 'classification', onChange: (user) => changes.push(user) });
  await tick();
  assert.deepEqual(calls, ['/api/projects/8/active-learning/useful'], 'the order kept is read at the opening');
  assert.deepEqual(changes, [false]);
  const rows = [0, 1];
  assert.equal(menu.apply(rows, items, 'todo'), rows);
  const info = menu.element.querySelector('.annot-order-info');
  assert.ok(info.classList.contains('is-marked'));
  info.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const help = menu.element.querySelector('#annot-order-help');
  assert.equal(help.hidden, false);
  assert.deepEqual([...help.querySelectorAll('p')].map((p) => p.textContent), ['Import order: as added.', 'Most useful first: the round first.', 'Ready after the next round.']);
  localStorage.clear();
});
