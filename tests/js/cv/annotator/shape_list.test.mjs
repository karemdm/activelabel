import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const s = await import('../../../../src/activelabel/web/static/js/cv/annotator/shape_list.js');

const BASE = { 'annotator.shapes_count_one': '{n} shape', 'annotator.shapes_count_other': '{n} shapes', 'annotator.shapes_empty': 'No shapes.', 'annotator.shape_points_one': '{n} point', 'annotator.shape_points_other': '{n} points', 'annotator.shape_placed': '{n} of {total} points', 'annotator.shape_suggested': 'suggestion',
  'annotator.boxes_count_one': '{n} box', 'annotator.boxes_count_other': '{n} boxes', 'annotator.shapes_suggestions_one': '{n} suggestion', 'annotator.shapes_suggestions_other': '{n} suggestions',
  'annotator.box_duplicate_one': 'Duplicate box {number} of {name}', 'annotator.box_delete_one': 'Delete box {number} of {name}', 'annotator.box_reject_one': 'Reject suggestion {number} of {name}',
  'annotator.shape_duplicate_one': 'Duplicate shape {number} of {name}', 'annotator.shape_delete_one': 'Delete shape {number} of {name}', 'annotator.shape_reject_one': 'Reject suggestion {number} of {name}',
  'annotator.shape_source_human': 'you', 'annotator.shape_source_confirmed': 'confirmed', 'annotator.shape_source_corrected': 'corrected', 'annotator.shape_source_accepted_batch': 'accepted in a batch' };
setMessages(BASE, 'en');

const key = (node, name) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));

test('#1661: a row per shape of the type, with its size or its points; a label without a shape gets none', () => {
  const size = { width: 640, height: 480 };
  assert.deepEqual(s.shapeRows('detection', [{ label: 'cat', bbox: [0, 0, 0.5, 0.25] }, { label: 'dog' }, { label: 'cat', bbox: [0, 0, 0.1, 0.1], score: 0.8 }], size), [
    { place: 0, name: 'cat', detail: '320 × 120 px', suggested: false, source: 'human' },
    { place: 2, name: 'cat', detail: '64 × 48 px', suggested: true, source: 'human' },
  ]);
  assert.equal(s.boxSize([0, 0, 0.5, 0.25], null), '50 × 25 %');
  assert.equal(s.shapeDetail('segmentation', { polygons: [[[0, 0], [1, 0], [1, 1]], [[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]]] }, size), '7 points');
  assert.equal(s.shapeDetail('segmentation', { polygons: [] }, size), null);
  assert.equal(s.shapeDetail('keypoints', { keypoints: [[0.1, 0.1, 2], [0, 0, 0], [0.2, 0.2, 1]] }, size), '2 of 3 points');
  assert.equal(s.shapeDetail('classification', { label: 'cat' }, size), null);
});

test('#1661: a click or Enter selects the shape, the arrows move between the rows and Delete deletes', () => {
  const done = [];
  const list = s.createShapeList({ colorOf: () => 'red', onSelect: (place) => done.push(['select', place]), onDelete: (place) => done.push(['delete', place]) });
  document.body.append(list.element);
  assert.equal(list.element.querySelector('.annot-shapes-empty').hidden, false);
  list.update([{ place: 0, name: 'cat', detail: '1 × 1 px', suggested: false }, { place: 3, name: 'dog', detail: '2 × 2 px', suggested: true }], 3);
  assert.equal(list.count(), 2);
  assert.equal(list.element.querySelector('.annot-shapes-title').textContent, '1 shape · 1 suggestion', '#4085: the suggestions are counted apart');
  const rows = [...list.element.querySelectorAll('[role="option"]')];
  assert.equal(rows[1].getAttribute('aria-selected'), 'true');
  assert.equal(rows[1].tabIndex, 0);
  assert.match(rows[1].getAttribute('aria-label'), /dog #2, 2 × 2 px, suggestion/);
  rows[0].click();
  rows[1].focus();
  key(rows[1], 'ArrowUp');
  assert.equal(document.activeElement, rows[0]);
  key(rows[0], 'Enter');
  key(rows[0], 'Delete');
  assert.deepEqual(done, [['select', 0], ['select', 0], ['delete', 0]]);
  list.element.remove();
});

test('#1667: the place under the list shows what belongs to the selected shape and keeps the focus of its control', () => {
  const list = s.createShapeList({ colorOf: () => '#000', onSelect: () => {}, onDelete: () => {} });
  document.body.append(list.element);
  const form = () => { const box = document.createElement('div'); const input = document.createElement('input'); input.setAttribute('data-attr', 'color'); box.append(input); return box; };
  list.setDetails(form());
  const box = list.element.querySelector('.annot-shape-details');
  assert.equal(box.hidden, false);
  box.querySelector('input').focus();
  list.setDetails(form());
  assert.equal(document.activeElement, box.querySelector('input'), 'the new control has the focus');
  list.setDetails(null);
  assert.equal(box.hidden, true);
  assert.equal(box.children.length, 0);
});

test('area8 r2: a saved attribute change keeps the form on screen, so Tab and typing keep their control', () => {
  const list = s.createShapeList({ colorOf: () => '#000', onSelect: () => {}, onDelete: () => {} });
  document.body.append(list.element);
  const form = (key, note, flag) => {
    const box = document.createElement('fieldset');
    box.dataset.key = key;
    const text = document.createElement('input');
    text.setAttribute('data-attr', 'note');
    text.value = note;
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.setAttribute('data-attr', 'flag');
    check.checked = flag;
    box.append(text, check);
    return box;
  };
  list.setDetails(form('k', 'a', false));
  const box = list.element.querySelector('.annot-shape-details');
  const shown = box.firstElementChild;
  const text = box.querySelector('[data-attr="note"]');
  text.focus();
  text.value = 'typing';
  list.setDetails(form('k', 'saved', true));
  assert.equal(box.firstElementChild, shown, 'the same form stays');
  assert.equal(document.activeElement, text);
  assert.equal(text.value, 'typing', 'what is being typed stays');
  assert.equal(box.querySelector('[data-attr="flag"]').checked, true, 'the other values follow the labels');
  list.setDetails(form('other', 'b', false));
  assert.notEqual(box.firstElementChild, shown, 'another class or attribute set replaces it');
  list.element.remove();
});

test('annot r3: the eye of a row hides its shape without selecting it, Shift is passed, and the eye of the header acts as H', () => {
  setMessages({ 'annotator.shapes_count_one': '{n} shape', 'annotator.shapes_count_other': '{n} shapes', 'annotator.shape_hide_one': 'Hide shape {number} of {name}', 'annotator.shape_hide_hint': 'Shift+click: only this class', 'annotator.shape_hidden': 'hidden', 'annotator.shapes_hide_all': 'Hide all shapes (H)', 'annotator.shapes_show_all': 'Show all shapes (H)', 'annotator.shapes_empty': 'No shapes.' }, 'en');
  const done = [];
  const list = s.createShapeList({ colorOf: () => '#f00', onSelect: (p) => done.push(['select', p]), onDelete: () => {}, onEye: (p, alone) => done.push(['eye', p, alone]), onEyeAll: () => done.push(['all']) });
  const rows = [{ place: 0, name: 'cat', detail: '1 × 1 px', suggested: false }, { place: 1, name: 'dog', detail: '2 × 2 px', suggested: false }];
  list.update(rows, null, { hidden: new Set([1]), all: false });
  const eyes = list.element.querySelectorAll('.annot-shape-eye');
  assert.equal(eyes[0].getAttribute('aria-label'), 'Hide shape #1 of cat');
  assert.equal(eyes[1].getAttribute('aria-pressed'), 'true');
  assert.match(list.element.querySelectorAll('.annot-shape')[1].getAttribute('aria-label'), /, hidden$/);
  assert.ok(list.element.querySelectorAll('.annot-shape')[1].classList.contains('is-hidden'));
  eyes[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true, shiftKey: true }));
  const all = list.element.querySelector('.annot-shapes-eye');
  assert.equal(all.getAttribute('aria-label'), 'Hide all shapes (H)');
  all.click();
  assert.deepEqual(done, [['eye', 0, true], ['all']], 'the eye does not select the row');
  list.update(rows, null, { all: true });
  assert.equal(all.getAttribute('aria-pressed'), 'true');
  assert.equal(all.title, 'Show all shapes (H)');
  list.update([], null);
  assert.equal(list.element.querySelector('.annot-shapes-head').hidden, true);
});

test('#3175: the eye says its hint once, in brackets, and the row whose eye was pressed keeps the focus after the redraw', () => {
  setMessages({ 'annotator.shapes_count_one': '{n} shape', 'annotator.shapes_count_other': '{n} shapes', 'annotator.shape_hide_one': 'Hide shape {number} of {name}', 'annotator.shape_hide_hint': 'Shift+click: only this class', 'annotator.shape_hidden': 'hidden', 'annotator.shapes_hide_all': 'Hide all shapes (H)', 'annotator.shapes_show_all': 'Show all shapes (H)', 'annotator.shapes_empty': 'No shapes.' }, 'en');
  const list = s.createShapeList({ colorOf: () => '#f00', onSelect: () => {}, onDelete: () => {} });
  document.body.append(list.element);
  const rows = [0, 1, 2].map((place) => ({ place, name: place ? 'car' : 'person', detail: '1 × 1 px', suggested: false }));
  list.update(rows, null);
  const eye = list.element.querySelectorAll('.annot-shape-eye')[2];
  assert.equal(eye.title, 'Hide shape #3 of car (Shift+click: only this class)');
  eye.focus();
  list.update(rows, null, { hidden: new Set([0]) });   // Shift+click: the person is hidden, the cars stay
  const focused = document.activeElement;
  assert.equal(focused.dataset.place, '2', 'the focus stays on the row of the eye, not on the hidden first row');
  assert.equal(focused.tabIndex, 0);
  assert.equal(list.element.querySelectorAll('.annot-shape')[0].tabIndex, -1);
  list.element.remove();
});

test('#4085: a row says where its shape came from and has Duplicate and Delete (Reject on a suggestion); the title says boxes in detection', () => {
  setMessages(BASE, 'en');
  const done = [];
  const list = s.createShapeList({ colorOf: () => 'red', boxes: true, onSelect: (p) => done.push(['select', p]), onDelete: (p) => done.push(['delete', p]), onDuplicate: (p) => done.push(['duplicate', p]) });
  document.body.append(list.element);
  const rows = s.shapeRows('detection', [{ label: 'car', bbox: [0, 0, 0.5, 0.5], source: 'corrected' }, { label: 'car', bbox: [0, 0, 0.1, 0.1] }, { label: 'cat', bbox: [0, 0, 0.2, 0.2], score: 0.7 }], { width: 100, height: 100 });
  list.update(rows, 0);
  assert.equal(list.element.querySelector('.annot-shapes-title').textContent, '2 boxes · 1 suggestion');
  const items = [...list.element.querySelectorAll('[role="option"]')];
  assert.equal(items[0].querySelector('.annot-shape-source').title, 'corrected');
  assert.equal(items[1].querySelector('.annot-shape-source').title, 'you');
  assert.match(items[0].getAttribute('aria-label'), /car #1, 50 × 50 px, corrected/);
  const names = items.map((row) => [...row.querySelectorAll('.annot-shape-actions button')].map((b) => b.getAttribute('aria-label')));
  assert.deepEqual(names, [['Duplicate box #1 of car', 'Delete box #1 of car'], ['Duplicate box #2 of car', 'Delete box #2 of car'], ['Reject suggestion #3 of cat']]);
  assert.equal(items[0].querySelector('.annot-shape-copy').tabIndex, 0, 'the buttons of the row the Tab key lands on are reachable');
  items[1].querySelector('.annot-shape-copy').click();
  items[1].querySelector('.annot-shape-remove').click();
  items[2].querySelector('.annot-shape-reject').click();
  assert.deepEqual(done, [['duplicate', 1], ['delete', 1], ['delete', 2]], 'a button never selects its row first');
  list.element.remove();
});

test('#4085: outside detection the buttons say shape; an unknown origin counts as made by a person', () => {
  setMessages(BASE, 'en');
  const list = s.createShapeList({ colorOf: () => 'red', onSelect: () => {}, onDelete: () => {} });
  list.update([{ place: 0, name: 'dog', detail: '3 points', suggested: false, source: 'something' }], null);
  assert.equal(list.element.querySelector('.annot-shape-copy').getAttribute('aria-label'), 'Duplicate shape #1 of dog');
  assert.equal(list.element.querySelector('.annot-shape-source').title, 'you');
  assert.equal(list.element.querySelector('.annot-shapes-title').textContent, '1 shape');
});

test('#4362: a row of a box of a track says its ID, a filled box says so instead of its origin, and the track group sits under the list', () => {
  setMessages({ ...BASE, 'tracks.mark': 'ID {track}', 'tracks.named': 'track {track}', 'tracks.filled': 'filled between keyframes', 'tracks.filled_short': 'filled', 'tracks.filled_note': 'It does not teach until confirmed.' }, 'en');
  const extra = document.createElement('fieldset');
  const list = s.createShapeList({ colorOf: () => 'red', boxes: true, onSelect: () => {}, onDelete: () => {}, extra });
  const rows = s.shapeRows('detection', [{ label: 'car', bbox: [0, 0, 0.5, 0.5], track: 3 }, { label: 'car', bbox: [0, 0, 0.1, 0.1], track: 3, interpolated: true }, { label: 'cat', bbox: [0, 0, 0.2, 0.2] }], { width: 100, height: 100 });
  assert.deepEqual(rows.map((row) => [row.track, row.filled]), [[3, false], [3, true], [undefined, undefined]], 'a box without a track keeps its row as it was');
  list.update(rows, null);
  const items = [...list.element.querySelectorAll('[role="option"]')];
  assert.equal(items[0].querySelector('.annot-shape-meta').textContent, '#1 · 50 × 50 px · ID 3');
  assert.match(items[0].getAttribute('aria-label'), /car #1, 50 × 50 px, you, track 3$/);
  const mark = items[1].querySelector('.annot-shape-source.is-filled');   // as narrow as the origin icon: the buttons of the row cover it whole
  assert.deepEqual([mark.textContent, mark.title], ['filled', 'It does not teach until confirmed.']);
  assert.ok(mark.querySelector('.annot-track-swatch.is-filled'), 'the same dashed swatch as the legend of the track');
  assert.match(items[1].getAttribute('aria-label'), /car #2, 10 × 10 px, filled between keyframes, track 3$/);
  assert.equal(items[2].querySelector('.annot-shape-meta').textContent, '#3 · 20 × 20 px');
  assert.equal(extra.parentElement, list.element, 'the group of the track is part of the panel');
  assert.equal(list.element.lastElementChild, extra);
});
