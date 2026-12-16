import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
const d = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_drag.js');

const layer = window.document.createElement('div');
layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
layer.innerHTML = '<div class="shape-box" data-place="1"><span class="shape-tag">x</span></div><div class="shape-handle" data-handle="se"></div><p class="other"></p>';
const state = (o = {}) => ({ editable: true, selected: 1, labels: [{ label: 'a' }, { label: 'b', bbox: [0.1, 0.1, 0.5, 0.5] }], canvas: { layer: () => layer }, ...o });
const down = (selector, o = {}) => ({ target: layer.querySelector(selector), button: 0, clientX: 10, clientY: 10, pointerId: 3, ...o });

test('#1423: a press on a box (or its tag) grabs it to move; on a handle, to resize the selected box', () => {
  const move = d.startDrag(state({ selected: null }), down('.shape-tag'));
  assert.equal(move.kind, 'move');
  assert.equal(move.place, 1);
  assert.equal(move.width, 200);
  const resize = d.startDrag(state(), down('.shape-handle'));
  assert.deepEqual([resize.kind, resize.handle, resize.place], ['resize', 'se', 1]);
});

test('#1423: nothing is grabbed read only, with another button, or beside the shapes', () => {
  assert.equal(d.startDrag(state({ editable: false }), down('.shape-box')), null);
  assert.equal(d.startDrag(state(), down('.shape-box', { button: 2 })), null);
  assert.equal(d.startDrag(state(), down('.other')), null);
  assert.equal(d.startDrag(state({ selected: null }), down('.shape-handle')), null);
});

test('#1423: the box follows the pointer in image units after a few pixels, at any zoom', () => {
  const move = d.startDrag(state(), down('.shape-box'));
  assert.equal(d.dragTo(move, { clientX: 12, clientY: 11 }, { w: 0.01, h: 0.01 }).moved, false);
  const went = d.dragTo(move, { clientX: 30, clientY: 20 }, { w: 0.01, h: 0.01 });
  assert.ok(went.moved);
  assert.deepEqual(went.box.map((v) => Math.round(v * 1000) / 1000), [0.2, 0.2, 0.5, 0.5]);
  const resize = d.dragTo(d.startDrag(state(), down('.shape-handle')), { clientX: 30, clientY: 20 }, { w: 0.01, h: 0.01 });
  assert.deepEqual(resize.box.map((v) => Math.round(v * 1000) / 1000), [0.1, 0.1, 0.6, 0.6]);
});
