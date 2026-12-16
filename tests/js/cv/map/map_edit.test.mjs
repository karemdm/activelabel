import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { drawTool } = await import('../../../../src/activelabel/web/static/js/cv/map/map_draw.js');

setMessages({
  'groups.select': 'Select', 'groups.draw': 'Draw group', 'groups.mode': 'Map mode', 'common.cancel': 'Cancel',
  'groups.editing': 'Editing "{name}"', 'groups.edit_count_one': '{before} → {n} image', 'groups.edit_count_other': '{before} → {n} images',
  'groups.edit_keys': 'keys', 'groups.undo_change': 'Undo', 'groups.save_outline': 'Save outline',
  'groups.outline_min': 'At least 3 points.', 'groups.corner': 'Point {n} of {total}', 'error.group_outline_empty': 'No image inside.',
}, 'en');

const SQUARE = [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6], [0.2, 0.6]];
const POINTS = { ids: ['a', 'b', 'c', 'd'], xy: [[0.3, 0.3], [0.5, 0.5], [0.9, 0.9], [0.1, 0.5]] };
const GROUP = { id: 'g1', name: 'Night', color_index: 0, status: 'ok', polygon: SQUARE, size: 2 };

/** A drawing tool in the page, editing GROUP, with what it saved. */
function editing(save = async () => ({})) {
  const calls = { saved: [], changed: [], modes: [] };
  const dw = drawTool({
    points: () => POINTS, groups: () => [GROUP], limit: () => 50, onDraft: () => {}, onSave: async () => ({}),
    onSaveOutline: async (g, polygon) => { calls.saved.push([g.id, polygon.map((p) => p.map((v) => Math.round(v * 100) / 100))]); return save(); },
    onChanged: (id) => calls.changed.push(id), onMode: (on) => calls.modes.push(on),
  });
  document.body.replaceChildren(dw.bar, dw.overlay);
  dw.edit(GROUP);
  return { dw, calls };
}
const key = (node, k, extra = {}) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, ...extra }));
const handles = (dw) => [...dw.overlay.querySelectorAll('.is-handle')];
const count = (dw) => dw.bar.querySelector('.sim-mode-count').textContent;

test('#1290: editing an outline shows a handle per corner, a dot per side and the images before and after', () => {
  const { dw, calls } = editing();
  assert.ok(dw.active());
  assert.deepEqual(calls.modes, [true]);
  assert.equal(handles(dw).length, 4);
  assert.equal(dw.overlay.querySelectorAll('.is-mid').length, 4);
  assert.equal(handles(dw)[0].getAttribute('aria-label'), 'Point 1 of 4');
  assert.equal(count(dw), '2 → 2 images');
  assert.ok(dw.bar.querySelector('.sim-undo').disabled);
});

test('#1290: the keys move and remove a corner, Ctrl+Z undoes and Enter saves the new outline', async () => {
  const { dw, calls } = editing();
  handles(dw)[2].focus();
  for (let i = 0; i < 2; i += 1) key(document.activeElement, 'ArrowDown', { shiftKey: true });   // (0.6, 0.6) to (0.6, 0.5)
  key(document.activeElement, 'ArrowDown', { shiftKey: true });   // to (0.6, 0.45): b (0.5, 0.5) is out
  assert.equal(document.activeElement.getAttribute('data-i'), '2', 'the moved corner keeps the focus');
  assert.equal(count(dw), '2 → 1 image');
  assert.ok(!dw.bar.querySelector('.sim-undo').disabled);
  key(document.activeElement, 'z', { ctrlKey: true });
  assert.equal(count(dw), '2 → 2 images');   // one step back of three
  for (let i = 0; i < 2; i += 1) key(document.activeElement, 'z', { ctrlKey: true });
  assert.equal(count(dw), '2 → 2 images');
  handles(dw)[0].focus();
  key(document.activeElement, 'Delete');
  assert.equal(handles(dw).length, 3);
  key(handles(dw)[0], 'Delete');
  assert.equal(handles(dw).length, 3, 'an outline keeps 3 points');
  assert.equal(count(dw), 'At least 3 points.');
  key(dw.overlay, 'Enter');
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.saved, [['g1', [[0.6, 0.2], [0.6, 0.6], [0.2, 0.6]]]]);
  assert.deepEqual(calls.changed, ['g1']);
  assert.ok(!dw.active());
});

test('#1290: an outline without images is not saved, a refusal of the server keeps the editing and Esc cancels', async () => {
  const { dw, calls } = editing(async () => { throw new Error('no'); });
  handles(dw)[2].focus();
  for (let i = 0; i < 6; i += 1) key(document.activeElement, 'ArrowDown', { shiftKey: true });   // (0.6, 0.6) to (0.6, 0.3)
  for (let i = 0; i < 8; i += 1) key(document.activeElement, 'ArrowLeft', { shiftKey: true });
  assert.ok(dw.bar.querySelector('.sim-save-outline').disabled);
  key(dw.overlay, 'Enter');
  assert.deepEqual(calls.saved, []);
  for (let i = 0; i < 13; i += 1) key(document.activeElement, 'z', { ctrlKey: true });
  dw.bar.querySelector('.sim-save-outline').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.saved.length, 1);
  assert.ok(dw.active(), 'the server refused: the editing stays');
  key(dw.overlay, 'Escape');
  assert.ok(!dw.active());
  assert.deepEqual(calls.changed, []);
});
