import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
window.HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const c = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_clean.js');

setMessages({
  'shapes.clean_found': '{holes} and {specks} in {shapes}', 'shapes.clean_holes_one': '{n} hole', 'shapes.clean_holes_other': '{n} holes',
  'shapes.clean_specks_one': '{n} speck', 'shapes.clean_specks_other': '{n} specks', 'shapes.clean_shapes_one': '{n} polygon', 'shapes.clean_shapes_other': '{n} polygons',
  'shapes.clean_nothing': 'Nothing', 'shapes.clean_size_invalid': 'Enter 1 to {max}', 'shapes.clean_scope_all_one': 'In the polygon',
  'shapes.clean_scope_all_other': 'In every polygon ({n})', 'shapes.clean_scope_selected_one': 'In the selected polygon', 'shapes.clean_scope_selected_other': 'In {n} selected',
  'shapes.clean_found_one': '{what} in {shapes}', 'shapes.clean_regions_one': '{n} region', 'shapes.clean_regions_other': '{n} regions',
  'shapes.clean_title': 'Clean up polygons', 'shapes.clean_title_regions': 'Clean up regions', 'shapes.clean_scope_all_regions_other': 'In every region ({n})',
  'shapes.clean_scope_selected_regions_one': 'In the selected region',
}, 'en');

/** A square ring, relative to the image. */
const square = (x, y, side) => [[x, y], [x + side, y], [x + side, y + side], [x, y + side]];
const SIZE = { width: 100, height: 100 };
const SPECKED = { label: 'cat', polygons: [square(0, 0, 0.5), square(0.8, 0.8, 0.02)], holes: [square(0.1, 0.1, 0.02)] };
const CLEAN = { label: 'cat', polygons: [square(0.6, 0, 0.3)] };

/** A stand-in for the browser's storage. */
function memory() {
  const kept = new Map();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };
}

/** Types a size in the field of the dialog. */
function type(view, value) {
  view.input.value = value;
  view.input.dispatchEvent(new window.Event('input'));
}

test('#4469: Clean up counts what the size removes before it is applied, and is off while there is nothing', () => {
  const applied = [];
  const view = c.openCleanUp({ labels: [SPECKED, CLEAN], selection: [], size: SIZE, apply: (labels) => applied.push(labels), store: memory() });
  assert.equal(view.input.value, String(c.CLEAN_DEFAULT));
  assert.equal(view.dialog.querySelector('.dialog-body > p').textContent, 'In every polygon (2)');
  assert.equal(view.status.textContent, '1 hole and 1 speck in 1 polygon');
  assert.equal(view.confirm.disabled, false);
  type(view, '1');
  assert.equal(view.status.textContent, 'Nothing');
  assert.equal(view.confirm.disabled, true);
  type(view, '0');
  assert.equal(view.status.textContent, `Enter 1 to ${c.CLEAN_MAX.toLocaleString('en')}`);
  assert.equal(view.confirm.disabled, true);
  type(view, '');
  assert.equal(c.sizeOf(view.input), null);
  view.dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(applied.length, 0, 'nothing applied without a size');
  view.dialog.close();
  assert.equal(document.querySelector('dialog'), null, 'it leaves the page when closed');
});

test('#4469: applying hands over the cleaned labels once and keeps the size for the next time', () => {
  const store = memory();
  const applied = [];
  const view = c.openCleanUp({ labels: [SPECKED, CLEAN], selection: [0], size: SIZE, apply: (labels) => applied.push(labels), store });
  assert.equal(view.dialog.querySelector('.dialog-body > p').textContent, 'In the selected polygon');
  type(view, '30');
  view.dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0][0].polygons, [square(0, 0, 0.5)]);
  assert.equal(applied[0][1], CLEAN);
  assert.equal(store.getItem(c.CLEAN_SIZE_KEY), '30');
  view.dialog.close();
  const again = c.openCleanUp({ labels: [SPECKED], selection: [], size: SIZE, apply: () => {}, store });
  assert.equal(again.input.value, '30');
  again.dialog.close();
  store.setItem(c.CLEAN_SIZE_KEY, 'x');
  const reset = c.openCleanUp({ labels: [SPECKED], selection: [], size: SIZE, apply: () => {}, store });
  assert.equal(reset.input.value, String(c.CLEAN_DEFAULT), 'a size kept that is not valid starts over');
  reset.dialog.close();
});

test('#4469: an image without a polygon opens nothing', () => {
  assert.equal(c.openCleanUp({ labels: [{ label: 'cat', bbox: [0, 0, 0.1, 0.1] }], selection: [], size: SIZE, apply: () => {}, store: memory() }), null);
  assert.equal(c.planText(null), `Enter 1 to ${c.CLEAN_MAX.toLocaleString('en')}`);
});

test('#4492: the count leaves out what is zero', () => {
  const plan = (holes, specks) => ({ changes: new Map([[0, {}]]), holes, specks });
  assert.equal(c.planText(plan(1, 0)), '1 hole in 1 polygon');
  assert.equal(c.planText(plan(0, 2)), '2 specks in 1 polygon');
  assert.equal(c.planText(plan(2, 1)), '2 holes and 1 speck in 1 polygon');
  assert.equal(c.planText(plan(1, 0), true), '1 hole in 1 region');
});

test('#4492: in a semantic project the dialog speaks of regions', () => {
  const view = c.openCleanUp({ labels: [SPECKED, CLEAN], selection: [], size: SIZE, apply: () => {}, regions: true, store: memory() });
  assert.equal(view.dialog.querySelector('h2').textContent, 'Clean up regions');
  assert.equal(view.dialog.getAttribute('aria-label'), 'Clean up regions');
  assert.equal(view.dialog.querySelector('.dialog-body > p').textContent, 'In every region (2)');
  assert.equal(view.status.textContent, '1 hole and 1 speck in 1 region');
  view.dialog.close();
  const one = c.openCleanUp({ labels: [SPECKED, CLEAN], selection: [0], size: SIZE, apply: () => {}, regions: true, store: memory() });
  assert.equal(one.dialog.querySelector('.dialog-body > p').textContent, 'In the selected region');
  one.dialog.close();
  const plain = c.openCleanUp({ labels: [SPECKED], selection: [], size: SIZE, apply: () => {}, store: memory() });
  assert.equal(plain.dialog.querySelector('h2').textContent, 'Clean up polygons');
  plain.dialog.close();
});
