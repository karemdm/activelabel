import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event, KeyboardEvent: window.KeyboardEvent })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { CLASS_PAGE, classPicker, rankClasses, readClassCounts } = await import('../../../src/activelabel/web/static/js/shell/class_picker.js');

setMessages({ 'classes.picker_label': 'Class', 'classes.picker_search': 'Search class by name', 'item_picker.recent': 'Recent', 'item_picker.results': 'Results', 'item_picker.search': 'Search {what}', 'item_picker.showing': 'Showing {shown} of {total}' }, 'en');
const NAMES = Array.from({ length: 300 }, (_, i) => `Class ${i + 1}`);

/** A picker over 300 classes whose class `Class 250` is the most used; the picks are recorded. */
function make(extra = {}) {
  const picked = [];
  const reads = [];
  const picker = classPicker({
    id: 'cp', projectId: 7, classes: () => NAMES, emptyText: 'Pick a class',
    counts: async () => { reads.push(1); return { 'Class 250': 90, 'Class 3': 40 }; },
    onPick: (name) => picked.push(name), ...extra,
  });
  document.body.replaceChildren(picker.node);
  return { picker, picked, reads, node: picker.node };
}
const names = (node) => [...node.querySelectorAll('.ipk-name')].map((x) => x.textContent);

test('#1722: the classes are ranked by use, the ones that start with the text first, accents and case ignored', () => {
  const counts = { b: 5, c: 9, 'Árvore': 1 };
  assert.deepEqual(rankClasses(['a', 'b', 'c', 'Árvore'], counts, '').map((x) => x.name), ['c', 'b', 'Árvore', 'a']);
  assert.deepEqual(rankClasses(['xa', 'ab', 'a'], {}, 'A').map((x) => [x.name, x.count]), [['ab', null], ['a', null], ['xa', null]]);
  assert.deepEqual(rankClasses(['Árvore', 'x'], { x: 1 }, 'arv').map((x) => x.name), ['Árvore']);
});

test('#1722: the counts are read from the project: images for classification, objects for the others', async () => {
  const urls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { urls.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ images_per_class: { a: 2 }, labels_per_class: { a: 9 } }) }; };
  try {
    assert.deepEqual(await readClassCounts(4, true), { a: 2 });
    assert.deepEqual(await readClassCounts(4, false), { a: 9 });
    assert.equal(urls[0], '/api/projects/4/annotations');
    globalThis.fetch = async () => { throw new Error('down'); };
    assert.deepEqual(await readClassCounts(4, true), {});
  } finally { globalThis.fetch = real; }
});

test('#1722: 300 classes open in pages, the most used first with the count and the full name on hover', async () => {
  const { node, reads } = make();
  assert.equal(node.querySelector('.ipk-value').textContent, 'Pick a class');
  node.querySelector('#cp-btn').click();
  await settle();
  assert.equal(reads.length, 1);
  assert.equal(names(node).length, CLASS_PAGE);
  assert.deepEqual(names(node).slice(0, 3), ['Class 250', 'Class 3', 'Class 1']);
  const first = node.querySelector('[role=option]');
  assert.equal(first.querySelector('.ipk-meta').textContent, '90');
  assert.equal(first.title, 'Class 250 (90)');
});

test('#1722: typing finds a class by part of its name; the arrows and Enter pick it; the button shows it with its full name', async () => {
  const { node, picked } = make();
  node.querySelector('#cp-btn').click();
  await settle();
  const input = node.querySelector('#cp-search');
  input.value = 'class 29';
  input.dispatchEvent(new window.Event('input'));
  await until(() => names(node).length === 11, { message: 'the search lists the classes after the pause' });
  assert.deepEqual(names(node), ['Class 29', 'Class 290', 'Class 291', 'Class 292', 'Class 293', 'Class 294', 'Class 295', 'Class 296', 'Class 297', 'Class 298', 'Class 299']);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown' }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown' }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.deepEqual(picked, ['Class 290']);
  assert.equal(node.querySelector('.ipk-value').textContent, 'Class 290');
  assert.equal(node.querySelector('.ipk-value').title, 'Class 290');
  assert.equal(node.querySelector('.ipk-pop').hidden, true);
});

test('#1722: the class used last comes first the next time, and a class gone from the project drops out', async () => {
  const { node } = make({ projectId: 8 });
  node.querySelector('#cp-btn').click();
  await settle();
  node.querySelectorAll('[role=option]')[5].click();
  await settle();
  let classes = NAMES;
  const second = classPicker({ id: 'cp2', projectId: 8, classes: () => classes, counts: async () => ({ 'Class 5': 12 }), onPick: () => {} });
  document.body.replaceChildren(second.node);
  second.node.querySelector('#cp2-btn').click();
  await settle();
  assert.equal(second.node.querySelector('.ipk-group').textContent, 'Recent');
  assert.equal(names(second.node)[0], 'Class 5');
  assert.equal(second.node.querySelector('.ipk-meta').textContent, '12', 'the class used last has its count too');
  second.close();
  classes = NAMES.filter((n) => n !== 'Class 5');
  second.node.querySelector('#cp2-btn').click();
  await settle();
  assert.equal(names(second.node).includes('Class 5'), false);
});

test('#1722: setValue and value follow the class shown; an every-class choice gives null', async () => {
  const { picker, node, picked } = make({ allText: 'All classes' });
  assert.equal(node.querySelector('.ipk-value').textContent, 'Pick a class');
  picker.setValue('Class 9');
  assert.equal(picker.value(), 'Class 9');
  assert.equal(node.querySelector('.ipk-value').textContent, 'Class 9');
  picker.open();
  await settle();
  assert.equal(names(node)[0], 'All classes');
  node.querySelector('[role=option]').click();
  assert.deepEqual(picked, [null]);
  assert.equal(picker.value(), null);
});

test('#2988: with a second count the list shows the images first and the objects beside them', async () => {
  const { node } = make({
    also: async () => ({ 'Class 250': 360 }),
    metaText: (images, objects) => `${images} images · ${objects} objects`,
  });
  node.querySelector('#cp-btn').click();
  await settle();
  const options = [...node.querySelectorAll('[role=option]')].filter((x) => x.querySelector('.ipk-meta'));
  assert.equal(options[0].querySelector('.ipk-meta').textContent, '90 images · 360 objects');
  assert.equal(options[1].querySelector('.ipk-meta').textContent, '40 images · 0 objects');
});
