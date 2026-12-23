import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { GRID_LIMIT, busiestClasses, classPicker, confusedList, mostConfused } = await import('../../../../src/activelabel/web/static/js/cv/training/confusion_choice.js');
const { confusionTable } = await import('../../../../src/activelabel/web/static/js/cv/training/run_detail_tables.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

/** A matrix of `n` classes where class i is right i times and class 1 is taken for class 0 five times. */
function bigMatrix(n) {
  const m = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => (i === j ? i : 0)));
  m[1][0] = 5;
  return m;
}

test('#2304: the most confused pairs leave the diagonal out, the largest counts first, with the share of the class', () => {
  const pairs = mostConfused([[8, 2, 0], [3, 6, 1], [0, 0, 0]], ['a', 'b', 'c']);
  assert.deepEqual(pairs.map((p) => `${p.actual}>${p.predicted}:${p.count}`), ['b>a:3', 'a>b:2', 'b>c:1']);
  assert.equal(pairs[0].share, 0.3);
  assert.equal(mostConfused([[4, 0], [0, 2]], ['a', 'b']).length, 0);
  const ones = Array.from({ length: 5 }, () => [1, 1, 1, 1, 1]);
  assert.equal(mostConfused(ones, ['a', 'b', 'c', 'd', 'e'], 4).length, 4, 'at most `limit` pairs');
});

test('#2304: the list names each pair with its count and share, and is left out when nothing is mixed up', () => {
  assert.equal(confusedList([[4, 0], [0, 2]], ['a', 'b']), null);
  const list = confusedList([[8, 2], [3, 7]], ['cat', 'dog']);
  const items = [...list.querySelectorAll('li')].map((li) => li.textContent);
  assert.equal(items.length, 2);
  assert.match(items[0], /^dog → cat: 3 \(30% of dog\)$/);
});

test('#2304: the busiest classes are drawn first, in the order of the matrix', () => {
  const m = bigMatrix(50);
  const keep = m.map((_, i) => i);
  const first = busiestClasses(m, keep, 3);
  assert.deepEqual(first, [47, 48, 49]);
  assert.ok(busiestClasses(m, keep, 4).includes(46));
  assert.ok(busiestClasses(bigMatrix(3), [0, 1, 2], 1).includes(1), 'images and predictions both count');
});

test('#2304: with more classes than fit, a picker chooses the classes of the grid', () => {
  const n = GRID_LIMIT + 10;
  const names = Array.from({ length: n }, (_, i) => `c${i}`);
  const block = confusionTable(bigMatrix(n), names);
  const boxes = [...block.querySelectorAll('.tr-confusion-pick input[type=checkbox]')];
  assert.equal(boxes.length, n, 'every class with images or predictions');
  assert.equal(boxes.filter((b) => b.checked).length, GRID_LIMIT);
  assert.match(block.textContent, new RegExp(`Showing ${GRID_LIMIT} of ${n} classes`));
  const off = boxes.find((b) => !b.checked);
  off.checked = true;
  off.dispatchEvent(new Event('change', { bubbles: true }));
  assert.equal(block.querySelectorAll('.tr-confusion tbody tr').length, GRID_LIMIT + 1, 'the class ticked is drawn');
  assert.ok([...block.querySelectorAll('.tr-confusion tbody th')].some((th) => th.textContent === names[Number(off.value)]));
  boxes.forEach((b) => { b.checked = false; });
  boxes[0].dispatchEvent(new Event('change', { bubbles: true }));
  assert.equal(block.querySelector('.tr-confusion'), null);
  assert.match(block.textContent, new RegExp(en['tr.confusion_none_chosen']));
  assert.ok(block.querySelector('[data-testid=tr-confused]'), 'the most confused pairs are listed');
});

test('#2304: a small matrix has no picker', () => {
  const [picker] = classPicker(['a', 'b'], [[1, 0], [0, 1]], [0, 1]);
  assert.ok(picker, 'the picker itself still builds');
  const block = confusionTable([[1, 1], [0, 1]], ['a', 'b']);
  assert.equal(block.querySelector('.tr-confusion-pick'), null);
  assert.ok(block.querySelector('.tr-confusion'));
});
