import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { clearOnEscape } = await import('../../../src/activelabel/web/static/js/cv/clear_key.js');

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
