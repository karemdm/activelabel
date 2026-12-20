import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { clearOnEscape } = await import('../../../../src/activelabel/web/static/js/cv/curation/clear_key.js');

function setup(drawing) {
  const node = document.createElement('section');
  const field = document.createElement('input');
  const button = document.createElement('button');
  node.append(field, button);
  document.body.append(node);
  const grid = { selected: new Set(['a', 'b']), setSelected(ids) { this.selected = new Set(ids); } };
  const map = { drawing: () => drawing.on, cancelDraw: () => { drawing.on = false; } };
  clearOnEscape({ node, grid, map });
  const esc = (from) => from.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  return { grid, esc, button, field };
}

test('Esc clears the selection when nothing is being drawn', () => {
  const s = setup({ on: false });
  s.esc(s.button);
  assert.equal(s.grid.selected.size, 0);
});

test('Esc discards the drawing first and keeps the selection', () => {
  const drawing = { on: true };
  const s = setup(drawing);
  s.esc(s.button);
  assert.equal(drawing.on, false);
  assert.equal(s.grid.selected.size, 2);
  s.esc(s.button);
  assert.equal(s.grid.selected.size, 0);
});

test('Esc typed in a field leaves the selection alone', () => {
  const s = setup({ on: false });
  s.esc(s.field);
  assert.equal(s.grid.selected.size, 2);
});

test('Esc with the focus on a checkbox still clears the selection (#1359)', () => {
  const s = setup({ on: false });
  const box = document.createElement('input');
  box.type = 'checkbox';
  s.button.before(box);
  s.esc(box);
  assert.equal(s.grid.selected.size, 0);
});

test('#1406: Esc clears the images picked on the map before the selection of the grid', () => {
  const drawing = { on: false };
  const picked = { on: true };
  const node = document.createElement('section');
  const button = document.createElement('button');
  node.append(button);
  document.body.append(node);
  const grid = { selected: new Set(['a']), setSelected(ids) { this.selected = new Set(ids); } };
  clearOnEscape({ node, grid, map: { drawing: () => drawing.on, cancelDraw() {}, selected: () => picked.on, clearSelection: () => { picked.on = false; } } });
  const esc = () => button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  esc();
  assert.equal(picked.on, false);
  assert.equal(grid.selected.size, 1);
  esc();
  assert.equal(grid.selected.size, 0);
});

test('a step without a map: Esc clears the selection of the grid', () => {
  const node = document.createElement('section');
  document.body.append(node);
  const grid = { selected: new Set(['a']), setSelected(ids) { this.selected = new Set(ids); } };
  clearOnEscape({ node, grid });
  node.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(grid.selected.size, 0);
});

test('the images picked on the map are cleared before the selection of the grid', () => {
  const node = document.createElement('section');
  document.body.append(node);
  const grid = { selected: new Set(['a']), setSelected(ids) { this.selected = new Set(ids); } };
  const picked = { on: true };
  clearOnEscape({ node, grid, map: { drawing: () => false, cancelDraw: () => {}, selected: () => picked.on, clearSelection: () => { picked.on = false; } } });
  const esc = () => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  esc();
  assert.equal(picked.on, false);
  assert.equal(grid.selected.size, 1);
  esc();
  assert.equal(grid.selected.size, 0);
});
