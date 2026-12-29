import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { colourPicker, drawTool, freeColour, nameProblem, suggestedName } = await import('../../../../src/activelabel/web/static/js/cv/map/map_draw.js');

setMessages({
  'groups.suggest': 'Group {n}', 'groups.select': 'Select', 'groups.draw': 'Lasso', 'sel.box': 'Box', 'sel.box_label': 'Box', 'sel.box_hint': 'Drag', 'groups.mode': 'Map mode',
  'sel.lassoing': 'Drawing with the Lasso', 'sel.save': 'Save as group', 'groups.draw_keys': 'keys', 'groups.undo': 'Undo point', 'groups.finish': 'Finish outline',
  'groups.min_points': 'Place at least 3 points.', 'groups.points_one': '{n} point', 'groups.points_other': '{n} points',
  'groups.inside_one': '{n} image inside', 'groups.inside_other': '{n} images inside', 'groups.name': 'Name', 'groups.colour': 'Colour',
  'groups.colour_n': 'Colour {n}', 'groups.save': 'Save group', 'common.cancel': 'Cancel',
  'error.group_name_empty': 'Give the group a name.', 'error.group_name_long': 'At most {max} characters.',
  'error.group_name_taken': 'A group with this name already exists.', 'error.group_outline_empty': 'No image inside the outline.',
  'error.group_limit': 'Limit of {max} groups per project.',
  'groups.edit_count_one': '{before} → {n} image', 'groups.edit_count_other': '{before} → {n} images',
  'groups.save_outline': 'Save outline',
}, 'en');

const SQUARE = [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6], [0.2, 0.6]];
const POINTS = { ids: ['a', 'b', 'c', 'd'], xy: [[0.3, 0.3], [0.5, 0.5], [0.9, 0.9], [0.1, 0.5]], group: [0, 0, 1, -1] };

test('#1290: a new group is offered a free name and the first colour no group uses', () => {
  assert.equal(suggestedName([]), 'Group 1');
  assert.equal(suggestedName([{ name: 'group 2' }]), 'Group 3');
  assert.equal(freeColour([{ color_index: 0 }, { color_index: 2 }]), 1);
  assert.equal(freeColour(Array.from({ length: 9 }, (_, c) => ({ color_index: c % 8 }))), 1);   // every color used: round again
});

test('#1290: a name is refused empty, too long or taken by another group (case aside)', () => {
  const groups = [{ id: 'g1', name: 'Night' }];
  assert.equal(nameProblem('  ', groups), 'Give the group a name.');
  assert.equal(nameProblem('x'.repeat(101), groups), 'At most 100 characters.');
  assert.equal(nameProblem('NIGHT', groups), 'A group with this name already exists.');
  assert.equal(nameProblem('Night', groups, 'g1'), '');   // its own name
});

test('#1290: the colours are eight radio buttons', () => {
  const seen = [];
  const picker = colourPicker(2, (c) => seen.push(c));
  const radios = [...picker.querySelectorAll('input[type="radio"]')];
  assert.equal(radios.length, 8);
  assert.ok(radios[2].checked);
  radios[5].dispatchEvent(new window.Event('change'));
  assert.deepEqual(seen, [5]);
});

/** A drawing tool in the page, with what it asked of the map. */
function tool({ groups = [], limit = 50, save = async () => ({}) } = {}) {
  const calls = { drafts: 0, modes: [], saved: [], outlines: [], changed: [], selected: [] };
  const dw = drawTool({
    points: () => POINTS, groups: () => groups, limit: () => limit, onDraft: () => { calls.drafts += 1; },
    onSave: async (body) => { calls.saved.push(body); return save(body); }, onMode: (on) => calls.modes.push(on),
    onSaveOutline: async (g, polygon) => { calls.outlines.push([g.id, polygon.length]); }, onChanged: (id) => calls.changed.push(id),
    onSelect: (ids, polygon) => calls.selected.push([ids, polygon.length]),
  });
  document.body.replaceChildren(dw.tools, dw.bar, dw.overlay);
  return { dw, calls };
}
const key = (node, k, extra = {}) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, ...extra }));
/** A click on the overlay at a point of the map (jsdom lays nothing out: the overlay counts as 400 px). */
const clickAt = (dw, [x, y]) => dw.overlay.dispatchEvent(new window.MouseEvent('click', { clientX: 8 + x * 384, clientY: 366 - y * 358, bubbles: true }));

test('#1290, #1739: clicks mark the points, the counter says the images inside, a click on the first point closes it and the selection is saved with a name', async () => {
  const { dw, calls } = tool();
  dw.tool('lasso');
  assert.ok(dw.active());
  assert.deepEqual(calls.modes, [true]);
  assert.equal(document.activeElement, dw.overlay);
  assert.equal(dw.tools.querySelector('[aria-pressed="true"]').getAttribute('aria-label'), 'Lasso');
  assert.equal(dw.bar.querySelector('.sim-mode-status strong').textContent, 'Drawing with the Lasso');
  for (const p of SQUARE) clickAt(dw, p);
  clickAt(dw, [0.201, 0.6]);   // the second click of a double click marks nothing
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, '4 points · 2 images inside');
  assert.deepEqual([...dw.draft()], ['a', 'b']);
  assert.equal(dw.overlay.querySelectorAll('.sim-draft circle').length, 4);
  clickAt(dw, [0.201, 0.201]);
  assert.deepEqual(calls.selected, [[['a', 'b'], 4]], 'the Lasso selects; it does not save');
  dw.saveAs(SQUARE, ['a', 'b']);
  const form = dw.bar.querySelector('form');
  assert.ok(form, 'the name form is open');
  assert.equal(form.querySelector('#grp-name').value, 'Group 1');
  form.querySelector('#grp-name').value = ' Night ';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await settle();
  const round = (pts) => pts.map((p) => p.map((v) => Math.round(v * 1000) / 1000));
  assert.deepEqual(calls.saved.map((b) => ({ ...b, polygon: round(b.polygon) })), [{ name: 'Night', color_index: 0, polygon: SQUARE, ids: ['a', 'b'] }]);
  assert.ok(!dw.active());
  assert.deepEqual(calls.modes, [true, false, true, false]);
  assert.equal(dw.draft(), null);
});

test('#1290: the keyboard draws too: arrows move the aim, Space marks, Backspace undoes, Enter needs 3 points', () => {
  const { dw } = tool();
  dw.tool('lasso');
  key(dw.overlay, ' ');
  key(dw.overlay, 'ArrowRight', { shiftKey: true });
  key(dw.overlay, ' ');
  key(dw.overlay, 'Enter');
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, 'Place at least 3 points.');
  key(dw.overlay, 'z', { ctrlKey: true });
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, '1 point · 0 images inside');
  assert.equal(dw.bar.querySelector('.sim-finish').disabled, true);
  key(dw.overlay, 'Escape');
  assert.ok(!dw.active());
});

test('#1290: an outline without images is not closed, and a name taken shows in the field', async () => {
  const taken = Object.assign(new Error('taken'), { status: 409, code: 'group_name_taken' });
  const { dw } = tool({ save: async () => { throw taken; } });
  dw.tool('lasso');
  for (const p of [[0.8, 0.1], [0.95, 0.1], [0.95, 0.2]]) clickAt(dw, p);
  key(dw.overlay, 'Enter');
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, 'No image inside the outline.');
  key(dw.overlay, 'Escape');
  dw.saveAs(SQUARE, ['a', 'b']);
  const form = dw.bar.querySelector('form');
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(form.querySelector('#grp-name').getAttribute('aria-invalid'), 'true');
  assert.equal(form.querySelector('[role="alert"]').textContent, 'A group with this name already exists.');
  assert.ok(dw.active());   // the outline is kept to try another name
});

test('#1290: no group saved past the limit of groups, and no Lasso while the map is computed', () => {
  const { dw } = tool({ groups: [{ id: 'g', name: 'G', color_index: 0 }], limit: 1 });
  dw.saveAs(SQUARE, ['a']);
  assert.ok(!dw.active());
  dw.tool('lasso');
  assert.ok(dw.active(), 'selecting is not limited');
  dw.cancel();
  dw.allow(false);
  dw.tool('lasso');
  assert.ok(!dw.active());
  assert.equal(dw.tools.querySelectorAll('.tab')[1].disabled, true);
});

test('#1360: a drawing that cannot start names the text that says why', () => {
  const { dw } = tool({ groups: [] });
  dw.allow(false, 'why');
  const button = dw.tools;
  assert.equal(button.getAttribute('aria-describedby'), 'why');
  dw.allow(true, 'why');
  assert.equal(button.hasAttribute('aria-describedby'), false);
});

test('#1365: the stroke of the drawing takes the colour offered, then the one picked', () => {
  const { dw } = tool({ groups: [{ id: 'g', name: 'G', color_index: 0 }] });
  dw.tool('lasso');
  assert.match(dw.overlay.querySelector('.sim-draft').getAttribute('style'), /--group-2/);   // 0 is taken: the next is offered
});

/** A pointer event on the overlay at a point of the map. */
const pointerAt = (dw, type, [x, y]) => dw.overlay.dispatchEvent(new window.MouseEvent(type, { clientX: 8 + x * 384, clientY: 366 - y * 358, bubbles: true }));

test('#1406: the Box tool picks the images inside a drag and ends; a click only picks nothing', () => {
  const { dw, calls } = tool();
  dw.tool('box');
  assert.ok(dw.active());
  assert.equal(dw.tools.querySelector('[aria-pressed="true"]').getAttribute('aria-label'), 'Box');
  pointerAt(dw, 'pointerdown', [0.2, 0.2]);
  pointerAt(dw, 'pointermove', [0.6, 0.6]);
  assert.equal(dw.overlay.querySelectorAll('.sim-draft polygon').length, 1);
  pointerAt(dw, 'pointerup', [0.6, 0.6]);
  assert.deepEqual(calls.selected, [[['a', 'b'], 4]]);
  assert.ok(!dw.active());
  dw.tool('box');
  pointerAt(dw, 'pointerdown', [0.5, 0.5]);
  pointerAt(dw, 'pointerup', [0.5, 0.5]);
  assert.equal(calls.selected.length, 1);
  assert.ok(dw.active(), 'a click leaves the box tool on');
});

test('#1406: the Lasso picks the images inside the outline without a name form, and V, B and L pick the tools', () => {
  const { dw, calls } = tool();
  assert.ok(dw.toolKey(new window.KeyboardEvent('keydown', { key: 'l' })));   // the key of the map's canvas
  assert.ok(dw.active());
  dw.tool('move');
  dw.tool('lasso');
  for (const p of SQUARE) clickAt(dw, p);
  key(dw.overlay, 'Enter');
  assert.deepEqual(calls.selected, [[['a', 'b'], 4]]);
  assert.ok(!dw.active());
  assert.equal(dw.bar.querySelector('form'), null);
  dw.tool('lasso');
  key(dw.overlay, 'b');
  assert.equal(dw.tools.querySelector('[aria-pressed="true"]').getAttribute('aria-label'), 'Box');
  key(dw.overlay, 'v');
  assert.ok(!dw.active());
  assert.equal(dw.tools.querySelector('[aria-pressed="true"]').getAttribute('aria-label'), 'Select');
});

test('#1406: a selection is saved as a group with its outline, asking for a name', async () => {
  const { dw, calls } = tool();
  dw.saveAs(SQUARE, ['a', 'z']);
  const form = dw.bar.querySelector('form');
  assert.ok(form);
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(calls.saved.length, 1);
  assert.equal(calls.saved[0].polygon.length, 4);
  assert.deepEqual(calls.saved[0].ids, ['a', 'z'], 'the group keeps the ids of the selection, not those found by its outline');
  assert.ok(!dw.active());
});

test('#3482: dragging draws a free line that closes when the mouse is let go; the click after a drag marks nothing', () => {
  const { dw, calls } = tool();
  dw.tool('lasso');
  pointerAt(dw, 'pointerdown', [0.2, 0.2]);
  for (const p of [[0.3, 0.2], [0.45, 0.2], [0.6, 0.2], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6], [0.2, 0.6], [0.2, 0.4]]) pointerAt(dw, 'pointermove', p);
  assert.deepEqual([...dw.draft()], ['a', 'b'], 'the images inside stand out while it grows');
  pointerAt(dw, 'pointerup', [0.2, 0.4]);
  assert.equal(calls.selected.length, 1, 'it closes on release');
  assert.deepEqual(calls.selected[0][0], ['a', 'b']);
  assert.ok(!dw.active());
  dw.tool('lasso');
  clickAt(dw, [0.3, 0.3]);   // the click that follows a drag is no point: here it follows nothing, so it is
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, '1 point · 0 images inside');
});

test('#3482: a drag that ends with no image inside starts over, and a click is still a point', () => {
  const { dw, calls } = tool();
  dw.tool('lasso');
  pointerAt(dw, 'pointerdown', [0.8, 0.1]);
  for (const p of [[0.85, 0.1], [0.9, 0.1], [0.95, 0.1], [0.95, 0.2], [0.95, 0.3]]) pointerAt(dw, 'pointermove', p);
  pointerAt(dw, 'pointerup', [0.95, 0.3]);
  clickAt(dw, [0.95, 0.3]);
  assert.deepEqual(calls.selected, []);
  assert.ok(dw.active());
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, 'No image inside the outline.');
  pointerAt(dw, 'pointerdown', [0.2, 0.2]);
  pointerAt(dw, 'pointerup', [0.2, 0.2]);
  clickAt(dw, [0.2, 0.2]);
  assert.match(dw.bar.querySelector('.sim-mode-count').textContent, /^1 point/);
});
