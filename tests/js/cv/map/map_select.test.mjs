import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { boxPolygon, idsInBox, idsInScope, idsOfCluster, keysHint, selectionBar, toolOfKey, toolSwitch } = await import('../../../../src/activelabel/web/static/js/cv/map/map_select.js');

setMessages({
  'sel.box_hint': 'Drag a box over the points', 'groups.draw_keys': 'Click to add a corner; Enter finishes',
  'groups.select': 'Select', 'sel.pan': 'Pan', 'sel.box': 'Box', 'groups.draw': 'Lasso', 'groups.mode': 'Map mode', 'sel.bar': 'Selection', 'sel.clear': 'Clear',
  'sel.clear_key': 'Clear (Esc)', 'sel.count_one': '{n} selected', 'sel.count_other': '{n} selected', 'sel.view_one': 'View images ({n})', 'sel.view_other': 'View images ({n})', 'sel.save': 'Save as group', 'sel.annotate_one': 'Annotate {n}', 'sel.annotate_other': 'Annotate {n}',
}, 'en');

const POINTS = { ids: ['a', 'b', 'c', 'd'], xy: [[0.3, 0.3], [0.5, 0.5], [0.9, 0.9], [0.1, 0.5]], group: [0, 0, 1, -1] };

test('#1406: the box takes the points inside it, edges included, from any corner', () => {
  assert.deepEqual(idsInBox(POINTS, boxPolygon([0.6, 0.6], [0.3, 0.3])), ['a', 'b']);
  assert.deepEqual(idsInBox(POINTS, boxPolygon([0.95, 0.95], [0.95, 0.95])), []);
  assert.deepEqual(idsInBox(null, boxPolygon([0, 0], [1, 1])), []);
});

test('#1407: a click on a cluster takes its points, the images without a cluster included', () => {
  assert.deepEqual(idsOfCluster(POINTS, 0), ['a', 'b']);
  assert.deepEqual(idsOfCluster(POINTS, -1), ['d']);
});

test('#1538: a box or a lasso keeps only the points of the scope', () => {
  const all = ['a', 'b', 'c', 'd'];
  assert.deepEqual(idsInScope(all, POINTS, { group: null, drawn: null }), all);
  assert.deepEqual(idsInScope(all, POINTS, { group: 0, drawn: null }), ['a', 'b']);
  assert.deepEqual(idsInScope(all, POINTS, { group: -1, drawn: null }), ['d']);
  assert.deepEqual(idsInScope(all, POINTS, { group: null, drawn: new Set(['b', 'c']) }), ['b', 'c']);
});

test('#1406, #2251: V, B, L and H are the keys of Select, Box, Lasso and Pan', () => {
  assert.deepEqual(['v', 'B', 'l', 'h', 'x'].map(toolOfKey), ['move', 'box', 'lasso', 'pan', null]);
});

test('#1406: the segmented control marks the tool in use and turns Box and Lasso off together', () => {
  const picked = [];
  const sw = toolSwitch((tool) => picked.push(tool));
  assert.equal(sw.node.querySelector('[aria-pressed="true"]').getAttribute('aria-label'), 'Select');
  assert.equal(sw.node.querySelectorAll('button svg').length, 4, 'each tool has its icon, as in Continuous Learning (#2251)');
  sw.node.querySelector('#sim-tool-box').click();
  sw.press('box');
  assert.deepEqual(picked, ['box']);
  assert.equal(sw.node.querySelector('[aria-pressed="true"]').getAttribute('aria-label'), 'Box');
  sw.disable(true);
  assert.deepEqual([...sw.node.querySelectorAll('button')].map((b) => b.disabled), [false, true, true, false], 'Pan only moves the view: never off');
});

test('#1406: the bar counts the images and offers clear, view and save (no save without an outline)', () => {
  const calls = [];
  const on = { clear: () => calls.push('clear'), view: () => calls.push('view'), save: () => calls.push('save') };
  const bar = selectionBar(12, on, null);
  assert.equal(bar.querySelector('#sim-sel-count').textContent, '12 selected');
  assert.equal(bar.querySelector('#sim-sel-view').textContent, 'View images (12)', 'one name, with the count (#2998)');
  for (const id of ['clear', 'view', 'save']) bar.querySelector(`#sim-sel-${id}`).click();
  assert.deepEqual(calls, ['clear', 'view', 'save']);
  assert.equal(selectionBar(3, { ...on, save: null }, null).querySelector('#sim-sel-save'), null);
});

test('#1410: the bar ends with the primary "Annotate N", only when the page can do it', () => {
  const calls = [];
  const bar = selectionBar(8, { clear() {}, view() {}, save: null, annotate: () => calls.push('annotate') }, null);
  const button = bar.querySelector('#sim-sel-annotate');
  assert.equal(button.textContent, 'Annotate 8');
  assert.ok(button.classList.contains('primary'));
  assert.equal(bar.lastElementChild, button);
  button.click();
  assert.deepEqual(calls, ['annotate']);
  assert.equal(selectionBar(8, { clear() {}, view() {}, save: null }, null).querySelector('#sim-sel-annotate'), null);
});

test('#2247: the tools say what they do on hover and the keys are an info mark, not a line that pushes the bar', () => {
  const sw = toolSwitch(() => {});
  const title = (id) => sw.node.querySelector(`#sim-tool-${id}`).title;
  assert.equal(title('move'), 'Select (V)');
  assert.equal(title('box'), 'Box (B) · Drag a box over the points');
  assert.equal(title('lasso'), 'Lasso (L) · Click to add a corner; Enter finishes');
  const mark = keysHint('Enter finishes');
  assert.equal(mark.tagName, 'SPAN');
  assert.equal(mark.id, 'sim-draw-keys', 'the overlay still names it with aria-describedby');
  assert.equal(mark.title, 'Enter finishes');
  assert.equal(mark.tabIndex, 0, 'reachable by keyboard');
  assert.equal(mark.querySelector('.sr-only').textContent, 'Enter finishes');
  assert.equal(mark.querySelector('p'), null);
});
