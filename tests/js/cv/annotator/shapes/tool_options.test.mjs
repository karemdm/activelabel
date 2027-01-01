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
    assert.equal(o.element.hidden, false, id);
    assert.equal(o.element.querySelector('.tool-options-group').hidden, true);
  }
  o.setTool('select');
  assert.equal(o.element.hidden, true);
});

test('#4469: Split and Clean up show with a tool without options of its own, each only when it can act, and Split says its key', () => {
  const pressed = [];
  const o = createToolOptions({ pick: () => {}, pieces: { split: () => pressed.push('split'), clean: () => pressed.push('clean') }, store: memory() });
  const split = o.element.querySelector('.tool-split');
  const clean = o.element.querySelector('.tool-clean');
  assert.equal(split.getAttribute('aria-keyshortcuts'), 'Shift+J');
  o.setTool('select');
  assert.equal(o.element.hidden, true, 'nothing to show yet');
  o.setPieces({ split: false, clean: true });
  assert.equal(o.element.hidden, false);
  assert.deepEqual([split.hidden, clean.hidden], [true, false]);
  o.setPieces({ split: true, clean: true });
  split.click();
  clean.click();
  assert.deepEqual(pressed, ['split', 'clean']);
  for (const id of ['brush', 'eraser', 'sam']) {
    o.setTool(id);
    assert.deepEqual([split.hidden, clean.hidden], [true, true], `${id}: its own options take the strip, as in Continuous Learning`);
  }
  assert.equal(o.element.hidden, true, 'Segment by click has no options in the strip');
  o.setTool('select');
  assert.deepEqual([split.hidden, clean.hidden, o.element.hidden], [false, false, false]);
  o.setPieces({ split: false, clean: false });
  assert.equal(o.element.hidden, true, 'a tool without options and nothing to clean: no strip');
  o.setTool('polygon');
  assert.equal(o.element.hidden, false);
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
