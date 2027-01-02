import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { createToolOptions, SNAP_EDGES_KEY } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/tool_options.js');

/** A stand-in for the browser's storage. */
function memory() {
  const kept = new Map();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };
}

/** Whether the strip shows nothing: hidden, or (segmentation) kept as an empty row. */
const empty = (o) => o.element.hidden || o.element.classList.contains('is-empty');

test('#4088: with Polygon the strip offers New shape | Cut a hole (M) and Snap to edges; another tool hides it', () => {
  const picked = [];
  const o = createToolOptions({ pick: (id) => picked.push(id), store: memory() });
  assert.equal(o.element.hidden, true, 'nothing before a tool is picked');
  o.setTool('polygon');
  assert.equal(o.element.hidden, false);
  const modes = [...o.element.querySelectorAll('.tool-mode')];
  assert.deepEqual(modes.map((b) => [b.dataset.tool, b.getAttribute('aria-pressed')]), [['polygon', 'true'], ['hole', 'false']]);
  assert.equal(modes[1].getAttribute('aria-keyshortcuts'), 'M');
  assert.equal(modes[1].querySelector('kbd').textContent, 'M');
  modes[1].click();
  modes[0].click();
  assert.deepEqual(picked, ['hole', 'polygon']);
  o.setTool('hole');
  assert.deepEqual(modes.map((b) => b.getAttribute('aria-pressed')), ['false', 'true']);
  assert.equal(o.element.querySelector('.tool-snap').tagName, 'BUTTON', 'a button: the keys of the tools still work after a click');
  for (const id of ['select', 'sam', 'brush', 'pan', 'box']) {
    o.setTool(id);
    assert.equal(o.element.hidden, true, id);
  }
});

test('#4088: Snap to edges is told to the polygon editor and kept for the next visit', () => {
  const store = memory();
  const told = [];
  const o = createToolOptions({ pick: () => {}, shapes: { setSnapEdges: (on) => told.push(on) }, store });
  assert.deepEqual(told, [false]);
  const box = o.element.querySelector('.tool-snap');
  assert.equal(box.getAttribute('aria-pressed'), 'false');
  box.click();
  assert.equal(box.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(told, [false, true]);
  assert.equal(o.snapEdges(), true);
  assert.equal(store.getItem(SNAP_EDGES_KEY), '1');
  const again = [];
  createToolOptions({ pick: () => {}, shapes: { setSnapEdges: (on) => again.push(on) }, store });
  assert.deepEqual(again, [true]);
});

test('#4088: with Brush or Eraser the strip holds the options of the brush; the polygon options hide', () => {
  const panel = document.createElement('div');
  const o = createToolOptions({ pick: () => {}, brush: { panel }, store: memory() });
  assert.equal(panel.parentElement, o.element);
  for (const id of ['brush', 'eraser']) {
    o.setTool(id);
    assert.equal(empty(o), false, id);
    assert.equal(o.element.querySelector('.tool-options-group').hidden, true);
  }
  o.setTool('select');
  assert.equal(empty(o), true);
});

test('#4469: Split and Clean up show with a tool without options of its own, each only when it can act, and Split says its key', () => {
  const pressed = [];
  const o = createToolOptions({ pick: () => {}, pieces: { split: () => pressed.push('split'), clean: () => pressed.push('clean') }, store: memory() });
  const split = o.element.querySelector('.tool-split');
  const clean = o.element.querySelector('.tool-clean');
  assert.equal(split.getAttribute('aria-keyshortcuts'), 'Shift+J');
  o.setTool('select');
  assert.equal(empty(o), true, 'nothing to show yet');
  o.setPieces({ split: false, clean: true });
  assert.equal(empty(o), false);
  assert.deepEqual([split.hidden, clean.hidden], [true, false]);
  o.setPieces({ split: true, clean: true });
  split.click();
  clean.click();
  assert.deepEqual(pressed, ['split', 'clean']);
  for (const id of ['brush', 'eraser', 'sam']) {
    o.setTool(id);
    assert.deepEqual([split.hidden, clean.hidden], [true, true], `${id}: its own options take the strip, as in Continuous Learning`);
  }
  assert.equal(empty(o), true, 'Segment by click has no options in the strip');
  o.setTool('select');
  assert.deepEqual([split.hidden, clean.hidden, empty(o)], [false, false, false]);
  o.setPieces({ split: false, clean: false });
  assert.equal(empty(o), true, 'a tool without options and nothing to clean: no strip');
  o.setTool('polygon');
  assert.equal(empty(o), false);
});

test('#4469: without Split (a semantic project) only Clean up is there; without pieces, nothing', () => {
  const o = createToolOptions({ pick: () => {}, pieces: { clean: () => {} }, store: memory() });
  assert.equal(o.element.querySelector('.tool-split'), null);
  o.setPieces({ split: true, clean: true });
  assert.equal(o.element.querySelector('.tool-clean').hidden, false);
  const none = createToolOptions({ pick: () => {}, store: memory() });
  none.setPieces({ split: true, clean: true });
  assert.equal(none.element.querySelector('.tool-pieces'), null);
  assert.equal(none.element.hidden, true);
});

test('#4489: Merge, Split, Fill holes and Clean up sit side by side in the strip, each only when it can act, with their keys', () => {
  const pressed = [];
  const o = createToolOptions({ pick: () => {}, pieces: { merge: () => pressed.push('merge'), split: () => pressed.push('split'), holes: () => pressed.push('holes'), clean: () => pressed.push('clean') }, store: memory() });
  const buttons = [...o.element.querySelectorAll('.tool-pieces button')];
  assert.deepEqual(buttons.map((b) => b.className), ['btn btn-sm tool-merge', 'btn btn-sm tool-split', 'btn btn-sm tool-holes', 'btn btn-sm tool-clean'], 'the order of Continuous Learning, then Fill holes before the dialog');
  assert.deepEqual(buttons.map((b) => b.getAttribute('aria-keyshortcuts')), ['J', 'Shift+J', 'Shift+F', null]);
  assert.equal(buttons[0].querySelector('kbd').textContent, 'J', 'Merge shows its key beside its name, as Cut a hole shows M');
  assert.equal(buttons[1].querySelector('kbd').textContent, 'Shift + J', '#4492: Split shows its key too');
  o.setTool('select');
  o.setPieces({ merge: true, split: false, holes: false, clean: true });
  assert.deepEqual(buttons.map((b) => b.hidden), [false, true, true, false]);
  o.setPieces({ merge: false, split: true, holes: true, clean: true });
  assert.deepEqual(buttons.map((b) => b.hidden), [true, false, false, false], 'Fill holes has a button with Select too');
  for (const b of buttons) if (!b.hidden) b.click();
  assert.deepEqual(pressed, ['split', 'holes', 'clean']);
  o.setTool('brush');
  assert.ok(buttons.every((b) => b.hidden), 'the brush has its own Fill holes');
});

test('#4489: a semantic project has no Merge nor Split; without holes there is no Fill holes button', () => {
  const o = createToolOptions({ pick: () => {}, pieces: { clean: () => {} }, store: memory() });
  o.setTool('select');
  o.setPieces({ merge: true, split: true, holes: true, clean: true });
  assert.deepEqual([...o.element.querySelectorAll('.tool-pieces button')].map((b) => b.className), ['btn btn-sm tool-clean']);
});

test('#4491: in segmentation the strip is a row that stays with every tool, empty when nothing shows, so the image never moves', () => {
  const panel = document.createElement('div');
  const o = createToolOptions({ pick: () => {}, brush: { panel }, pieces: { clean: () => {} }, store: memory() });
  assert.ok(o.element.classList.contains('is-kept'));
  for (const id of ['polygon', 'brush', 'eraser', 'select', 'sam', 'pan']) {
    o.setTool(id);
    assert.equal(o.element.hidden, false, id);
  }
  assert.equal(o.element.classList.contains('is-empty'), true, 'Pan with nothing to clean: an empty row');
  o.setTool('polygon');
  assert.equal(o.element.classList.contains('is-empty'), false);
  const boxes = createToolOptions({ pick: () => {}, store: memory() });
  boxes.setTool('box');
  assert.deepEqual([boxes.element.hidden, boxes.element.classList.contains('is-kept')], [true, false], 'a project without such options keeps no row');
});

test('#4492: in a semantic project the tooltip of Clean up speaks of regions', () => {
  const o = createToolOptions({ pick: () => {}, pieces: { clean: () => {}, regions: true }, store: memory() });
  assert.equal(o.element.querySelector('.tool-clean').title, 'shapes.clean_hint_regions');
  const plain = createToolOptions({ pick: () => {}, pieces: { clean: () => {} }, store: memory() });
  assert.equal(plain.element.querySelector('.tool-clean').title, 'shapes.clean_hint');
});
