import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { groupOutlines, idsInside, labelText, labelX, pointerOn } = await import('../../../../src/activelabel/web/static/js/cv/map/map_outline.js');

const SQUARE = [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6], [0.2, 0.6]];
const POINTS = { ids: ['a', 'b', 'c', 'd'], xy: [[0.3, 0.3], [0.5, 0.5], [0.9, 0.9], [0.1, 0.5]], group: [0, 0, 1, -1] };

test('#1290: the images inside an outline follow the even-odd rule, as the server counts them', () => {
  const bow = [[0, 0], [1, 1], [1, 0], [0, 1]];   // crosses itself in the middle
  const dots = { ids: ['in', 'twice'], xy: [[0.9, 0.5], [0.5, 0.9]] };
  assert.deepEqual(idsInside(dots, bow), ['in']);
  assert.deepEqual(idsInside(POINTS, SQUARE), ['a', 'b']);
  assert.deepEqual(idsInside(POINTS, SQUARE.slice(0, 2)), []);   // fewer than 3 points: no outline yet
});

test('#1290: the outlines of the groups are drawn in their colour; past 3 groups only the picked one is named', () => {
  const g = (id, status = 'ok') => ({ id, name: id, color_index: 1, status, polygon: SQUARE, size: 1 });
  const few = groupOutlines([g('a'), { ...g('b'), polygon: [] }], 'a');
  assert.equal(few.querySelectorAll('.sim-outline').length, 1);   // a group without an outline is not drawn
  assert.ok(few.querySelector('.sim-outline').classList.contains('is-picked'));
  assert.match(few.querySelector('.sim-outline').getAttribute('style'), /--group-2/);
  assert.equal(few.querySelector('text').textContent, 'a');
  const many = groupOutlines([g('a'), g('b'), g('c'), g('d')], 'c');
  assert.deepEqual([...many.querySelectorAll('text')].map((n) => n.textContent), ['c']);
});

test('#1290: a pointer on the overlay is a point of the map (jsdom lays nothing out: the overlay counts as 400 px)', () => {
  const overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  assert.deepEqual(pointerOn(overlay, { clientX: 24, clientY: 366 }), [0, 0]);
  assert.deepEqual(pointerOn(overlay, { clientX: 376, clientY: 24 }), [1, 1]);
});

test('#1365: a name stays inside the map when its outline touches the edge', () => {
  assert.equal(labelX(0, 'Roses'), 3.6 * 5 + 2);
  assert.equal(labelX(400, 'Roses'), 400 - (3.6 * 5 + 2));
  assert.equal(labelX(200, 'Roses'), 200);
});

test('#3641: a name too long for the map ends in an ellipsis and stays inside it', () => {
  assert.equal(labelText('Roses'), 'Roses');
  const long = labelText('x'.repeat(100));
  assert.ok(long.endsWith('…') && long.length <= 53);
  assert.ok(labelX(0, long) - 3.6 * long.length >= 0);   // the whole text is inside the overlay
});
