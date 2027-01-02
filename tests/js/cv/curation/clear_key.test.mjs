import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { clearOnEscape, escapeTaken } = await import('../../../../src/activelabel/web/static/js/cv/curation/clear_key.js');

// the listeners of a panel that left the page go on their own key press; clearing the page keeps each test alone
afterEach(() => document.body.replaceChildren());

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

test('#4426: Esc clears the selection from anywhere on the page, not only with the focus in the panel', () => {
  const node = document.createElement('section');
  const field = document.createElement('input');
  const outside = document.createElement('button');
  document.body.append(node, field, outside);
  const grid = { selected: new Set(['a']), setSelected(ids) { this.selected = new Set(ids); } };
  clearOnEscape({ node, grid });
  const press = (target) => {
    const e = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e;
  };
  press(field);
  assert.equal(grid.selected.size, 1, 'typing in a field keeps the selection');
  const menu = document.createElement('button');
  menu.setAttribute('aria-haspopup', 'menu');
  menu.setAttribute('aria-expanded', 'true');
  document.body.append(menu);
  press(outside);
  assert.equal(grid.selected.size, 1, 'an open menu takes Esc first');
  menu.remove();
  const dialog = document.createElement('dialog');
  dialog.setAttribute('open', '');
  document.body.append(dialog);
  press(outside);
  assert.equal(grid.selected.size, 1, 'an open dialog takes Esc first');
  dialog.remove();
  node.hidden = true;
  press(outside);
  assert.equal(grid.selected.size, 1, 'a hidden panel does not listen');
  node.hidden = false;
  const taken = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  taken.preventDefault();
  outside.dispatchEvent(taken);
  assert.equal(grid.selected.size, 1, 'a key already handled is left alone');
  const e = press(outside);
  assert.equal(grid.selected.size, 0);
  assert.equal(e.defaultPrevented, true);
  grid.selected = new Set(['a']);
  node.remove();
  press(outside);
  assert.equal(grid.selected.size, 1, 'a panel that left the page no longer listens');
});

test('#4478: one guard says when Esc belongs to a text field, an open dialog or an open menu', () => {
  const field = document.createElement('input');
  const box = document.createElement('input');
  box.type = 'checkbox';
  const outside = document.createElement('button');
  document.body.append(field, box, outside);
  const on = (target) => ({ target });
  assert.equal(escapeTaken(on(field)), true, 'typing in a field');
  assert.equal(escapeTaken(on(box)), false, 'a checkbox is no text field');
  assert.equal(escapeTaken(on(outside)), false);
  const menu = document.createElement('button');
  menu.setAttribute('aria-haspopup', 'menu');
  menu.setAttribute('aria-expanded', 'true');
  document.body.append(menu);
  assert.equal(escapeTaken(on(outside)), true, 'an open menu');
  menu.setAttribute('aria-expanded', 'false');
  assert.equal(escapeTaken(on(outside)), false, 'a closed menu');
  const dialog = document.createElement('dialog');
  dialog.setAttribute('open', '');
  document.body.append(dialog);
  assert.equal(escapeTaken(on(outside)), true, 'an open dialog');
});
