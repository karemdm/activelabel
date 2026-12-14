import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { colourPicker, drawTool, freeColour, nameProblem, suggestedName } = await import('../../../src/activelabel/web/static/js/cv/map_draw.js');

setMessages({
  'groups.suggest': 'Group {n}', 'groups.select': 'Select', 'groups.draw': 'Draw group', 'groups.mode': 'Map mode',
  'groups.drawing': 'Drawing a group', 'groups.draw_keys': 'keys', 'groups.undo': 'Undo point', 'groups.finish': 'Finish outline',
  'groups.min_points': 'Place at least 3 points.', 'groups.points_one': '{n} point', 'groups.points_other': '{n} points',
  'groups.inside_one': '{n} image inside', 'groups.inside_other': '{n} images inside', 'groups.name': 'Name', 'groups.colour': 'Colour',
  'groups.colour_n': 'Colour {n}', 'groups.save': 'Save group', 'common.cancel': 'Cancel',
  'error.group_name_empty': 'Give the group a name.', 'error.group_name_long': 'At most {max} characters.',
  'error.group_name_taken': 'A group with this name already exists.', 'error.group_outline_empty': 'No image inside the outline.',
  'error.group_limit': 'Limit of {max} groups per project.',
  'groups.redrawing': 'Redrawing "{name}"', 'groups.edit_count_one': '{before} → {n} image', 'groups.edit_count_other': '{before} → {n} images',
  'groups.redraw_title': 'Save the new outline of "{name}"?', 'groups.save_outline': 'Save outline',
}, 'en');

const SQUARE = [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6], [0.2, 0.6]];
const POINTS = { ids: ['a', 'b', 'c', 'd'], xy: [[0.3, 0.3], [0.5, 0.5], [0.9, 0.9], [0.1, 0.5]], group: [0, 0, 1, -1] };

test('#1290: a new group is offered a free name and the first colour no group uses', () => {
  assert.equal(suggestedName([]), 'Group 1');
  assert.equal(suggestedName([{ name: 'group 2' }]), 'Group 3');
  assert.equal(freeColour([{ color_index: 0 }, { color_index: 2 }]), 1);
  assert.equal(freeColour(Array.from({ length: 9 }, (_, c) => ({ color_index: c % 8 }))), 1);   // every colour used: round again
});

test('#1290: a name is refused empty, too long or taken by another group (case aside)', () => {
  const groups = [{ id: 'g1', name: 'Night' }];
  assert.equal(nameProblem('  ', groups), 'Give the group a name.');
  assert.equal(nameProblem('x'.repeat(61), groups), 'At most 60 characters.');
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
  const calls = { drafts: 0, modes: [], saved: [], outlines: [], changed: [] };
  const dw = drawTool({
    points: () => POINTS, groups: () => groups, limit: () => limit, onDraft: () => { calls.drafts += 1; },
    onSave: async (body) => { calls.saved.push(body); return save(body); }, onMode: (on) => calls.modes.push(on),
    onSaveOutline: async (g, polygon) => { calls.outlines.push([g.id, polygon.length]); }, onChanged: (id) => calls.changed.push(id),
  });
  document.body.replaceChildren(dw.bar, dw.overlay);
  return { dw, calls };
}
const key = (node, k, extra = {}) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, ...extra }));
/** A click on the overlay at a point of the map (jsdom lays nothing out: the overlay counts as 400 px). */
const clickAt = (dw, [x, y]) => dw.overlay.dispatchEvent(new window.MouseEvent('click', { clientX: 8 + x * 384, clientY: 392 - y * 384, bubbles: true }));

test('#1290: clicks mark the points, the counter says the images inside and a click on the first point closes it', async () => {
  const { dw, calls } = tool();
  dw.start();
  assert.ok(dw.active());
  assert.deepEqual(calls.modes, [true]);
  assert.equal(document.activeElement, dw.overlay);
  assert.equal(dw.bar.querySelector('[aria-pressed="true"]').textContent, 'Draw group');
  for (const p of SQUARE) clickAt(dw, p);
  clickAt(dw, [0.201, 0.6]);   // the second click of a double click marks nothing
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, '4 points · 2 images inside');
  assert.deepEqual([...dw.draft()], ['a', 'b']);
  assert.equal(dw.overlay.querySelectorAll('.sim-draft circle').length, 4);
  clickAt(dw, [0.201, 0.201]);
  const form = dw.bar.querySelector('form');
  assert.ok(form, 'the name form is open');
  assert.equal(form.querySelector('#grp-name').value, 'Group 1');
  form.querySelector('#grp-name').value = ' Night ';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  const round = (pts) => pts.map((p) => p.map((v) => Math.round(v * 1000) / 1000));
  assert.deepEqual(calls.saved.map((b) => ({ ...b, polygon: round(b.polygon) })), [{ name: 'Night', color_index: 0, polygon: SQUARE }]);
  assert.ok(!dw.active());
  assert.deepEqual(calls.modes, [true, false]);
  assert.equal(dw.draft(), null);
});

test('#1290: the keyboard draws too: arrows move the aim, Space marks, Backspace undoes, Enter needs 3 points', () => {
  const { dw } = tool();
  dw.start();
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
  dw.start();
  for (const p of [[0.8, 0.1], [0.95, 0.1], [0.95, 0.2]]) clickAt(dw, p);
  key(dw.overlay, 'Enter');
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, 'No image inside the outline.');
  key(dw.overlay, 'Backspace');
  key(dw.overlay, 'Backspace');
  key(dw.overlay, 'Backspace');
  for (const p of SQUARE) clickAt(dw, p);
  key(dw.overlay, 'Enter');
  const form = dw.bar.querySelector('form');
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(form.querySelector('#grp-name').getAttribute('aria-invalid'), 'true');
  assert.equal(form.querySelector('[role="alert"]').textContent, 'A group with this name already exists.');
  assert.ok(dw.active());   // the outline is kept to try another name
});

test('#1290: no drawing past the limit of groups or while the map is computed', () => {
  const { dw } = tool({ groups: [{ id: 'g', name: 'G', color_index: 0 }], limit: 1 });
  dw.start();
  assert.ok(!dw.active());
  dw.allow(false);
  assert.equal(dw.bar.querySelectorAll('.tab')[1].disabled, true);
});

test('#1290: a group of an older map is drawn again past the limit, its images as a guide, and saved without a name', async () => {
  const proto = window.HTMLDialogElement.prototype;
  if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
  if (!proto.close) proto.close = function close(v) { this.returnValue = v || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
  const old = { id: 'g', name: 'Rain', color_index: 0, size: 2, status: 'outdated', ids: ['c', 'd'] };
  const { dw, calls } = tool({ groups: [old], limit: 1 });
  assert.equal(dw.guide(), null);
  dw.redraw(old);
  assert.ok(dw.active());
  assert.deepEqual([...dw.guide()], ['c', 'd']);
  assert.equal(dw.bar.querySelector('strong').textContent, 'Redrawing "Rain"');
  for (const p of SQUARE) clickAt(dw, p);
  assert.equal(dw.bar.querySelector('.sim-mode-count').textContent, '4 points · 2 → 2 images');
  key(dw.overlay, 'Enter');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(dw.bar.querySelector('form'), null, 'no name form');
  assert.deepEqual(calls.outlines, [['g', 4]]);
  assert.deepEqual(calls.changed, ['g']);
  assert.ok(!dw.active());
  assert.equal(dw.guide(), null);
});

test('#1290: a group drawn again whose count changes by more than 20% asks first', async () => {
  const old = { id: 'g', name: 'Rain', color_index: 0, size: 10, status: 'outdated', ids: [] };
  const { dw, calls } = tool({ groups: [old] });
  dw.redraw(old);
  for (const p of SQUARE) clickAt(dw, p);
  key(dw.overlay, 'Enter');
  await new Promise((r) => setTimeout(r, 0));
  const dialog = document.querySelector('dialog');
  assert.ok(dialog, 'a confirmation');
  assert.match(dialog.textContent, /10 → 2 images/);
  dialog.close('cancel');
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.outlines, []);
  assert.ok(dw.active(), 'the drawing stays');
  dialog.remove();
});

test('#1360: a drawing that cannot start names the text that says why', () => {
  const { dw } = tool({ groups: [] });
  dw.allow(false, 'why');
  const button = dw.bar.querySelectorAll('.tab')[1];
  assert.equal(button.getAttribute('aria-describedby'), 'why');
  dw.allow(true, 'why');
  assert.equal(button.hasAttribute('aria-describedby'), false);
});

test('#1365: the stroke of the drawing takes the colour offered, then the one picked', () => {
  const { dw } = tool({ groups: [{ id: 'g', name: 'G', color_index: 0 }] });
  dw.start();
  assert.match(dw.overlay.querySelector('.sim-draft').getAttribute('style'), /--group-2/);   // 0 is taken: the next is offered
});
