import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { classBars } = await import('../../../../src/activelabel/web/static/js/cv/annotations/class_bars.js');

setMessages({
  'ann.classes_title': 'Classes',
  'ann.classes_search': 'Search classes',
  'ann.no_classes': 'No class',
  'ann.show_all': 'See all {n}',
  'ann.show_less': 'Show less',
});

const many = (n) => Array.from({ length: n }, (_, i) => ({ name: `class ${i}`, count: n - i }));
const labels = (node) => [...node.querySelectorAll('.bar-label')].map((x) => x.textContent);

test('a few classes show all their bars, scaled to the biggest, with no search and no "see all"', () => {
  const node = classBars([{ name: 'cat', count: 4 }, { name: 'dog', count: 2 }], 'Classes', () => 'red');
  assert.equal(node.querySelector('h4').textContent, 'Classes');
  assert.deepEqual(labels(node), ['cat', 'dog']);
  const widths = [...node.querySelectorAll('.bar-fill')].map((f) => f.getAttribute('style'));
  assert.deepEqual(widths, ['width: 100%; background: red;', 'width: 50%; background: red;']);
  assert.equal(node.querySelector('.bars-search').hidden, true);
  assert.equal(node.querySelector('button').hidden, true);
});

test('many classes show the biggest few, "see all" opens and closes the list', () => {
  const node = classBars(many(10));
  const more = node.querySelector('button');
  assert.equal(labels(node).length, 8);
  assert.equal(more.textContent, 'See all 10');
  more.click();
  assert.equal(labels(node).length, 10);
  assert.equal(more.textContent, 'Show less');
});

test('the search appears from 13 classes and filters the bars by name', () => {
  const node = classBars(many(13));
  const search = node.querySelector('.bars-search');
  assert.equal(search.hidden, false);
  search.value = 'Class 12';
  search.dispatchEvent(new window.Event('input'));
  assert.deepEqual(labels(node), ['class 12']);
  search.value = 'zebra';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(node.querySelector('.bars li.muted').textContent, 'No class');
});

const { classesUnderGoal, CLASS_GOAL } = await import('../../../../src/activelabel/web/static/js/cv/annotations/class_bars.js');

test('#3224: the classes under the goal keep the order of the project, and a class without images counts 0', () => {
  assert.equal(CLASS_GOAL, 10);
  assert.deepEqual(classesUnderGoal(['a', 'b', 'c', 'd'], { a: 10, b: 9, d: 0 }), ['b', 'c', 'd']);
  assert.deepEqual(classesUnderGoal(['a'], { a: 3 }, 3), []);
  assert.deepEqual(classesUnderGoal([], {}), []);
});
