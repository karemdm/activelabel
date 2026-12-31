import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { PICK_RADIUS, groupTip, mapPicker, nearestPoint, pickedScope, pointIndex, steppedGroup } = await import('../../../../src/activelabel/web/static/js/cv/map/map_pick.js');
const { MAP_DRAWN, mapPosition } = await import('../../../../src/activelabel/web/static/js/cv/map/map_canvas.js');

setMessages({
  'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'sim.map_keys': 'Use the arrow keys',
  'sim.tip_keys_one': '{name} · {n} image · Enter to pick', 'sim.tip_keys_other': '{name} · {n} images · Enter to pick',
  'sim.tip_one': '{name} · {n} image · click to pick', 'sim.tip_other': '{name} · {n} images · click to pick',
}, 'en');

const POINTS = { ids: ['a', 'b', 'c', 'd'], xy: [[0.1, 0.1], [0.12, 0.1], [0.9, 0.9], [0.5, 0.5]], group: [0, 0, 1, -1] };
const INFO = { total: 4, clusters: [{ group: 0, size: 2 }, { group: 1, size: 1 }], noise: 1 };

test('#1289: the index finds the nearest dot within the radius, and none farther', () => {
  const index = pointIndex(POINTS);
  assert.equal(nearestPoint(index, [0.115, 0.1], 0.05), 1);
  assert.equal(nearestPoint(index, [0.89, 0.91], 0.05), 2);
  assert.equal(nearestPoint(index, [0.3, 0.3], 0.05), -1);
  assert.equal(nearestPoint(index, [0.35, 0.35], 0.3), 3);   // a radius wider than a cell looks in the cells around
  assert.equal(nearestPoint(pointIndex(null), [0, 0], 1), -1);
});

test('#1289: a large map indexes only the dots it draws', () => {
  const xy = Array.from({ length: MAP_DRAWN + 10 }, (_, i) => [i / (MAP_DRAWN + 10), 0.5]);
  assert.equal(pointIndex({ xy, group: xy.map(() => 0) }).xy.length, MAP_DRAWN);
});

test('#1289: a click picks the cluster, the images without one, or every image again', () => {
  assert.equal(pickedScope(2, 'all'), 'cluster:2');
  assert.equal(pickedScope(-1, 'all'), 'none');
  assert.equal(pickedScope(2, 'cluster:2'), 'all');   // the cluster picked already
  assert.equal(pickedScope(null, 'cluster:2'), 'all');   // nothing under the click
});

test('#1289: the arrow keys go round the clusters, then the images without one', () => {
  assert.equal(steppedGroup(INFO, null, 1), 0);
  assert.equal(steppedGroup(INFO, null, -1), -1);
  assert.equal(steppedGroup(INFO, 0, 1), 1);
  assert.equal(steppedGroup(INFO, 1, 1), -1);
  assert.equal(steppedGroup(INFO, -1, 1), 0);
  assert.equal(steppedGroup({ total: 0, clusters: [], noise: 0 }, null, 1), null);
  assert.equal(groupTip(0, INFO), 'Cluster 1 · 2 images · click to pick');
  assert.equal(groupTip(1, INFO), 'Cluster 2 · 1 image · click to pick');
  assert.equal(groupTip(-1, INFO), 'No group · 1 image · click to pick');
  assert.equal(groupTip(0, INFO, true), 'Cluster 1 · 2 images · Enter to pick');   // #1365: the keys say Enter, not a click
});

/** A picker over a canvas of 400 CSS pixels, recording what it draws and picks. */
function picker(scope = 'all', clusters = true) {
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'clientWidth', { value: 400 });
  const seen = { picks: [], draws: [], points: [] };
  const p = mapPicker({ canvas, points: () => POINTS, info: () => INFO, scope: () => scope, onPick: (s) => seen.picks.push(s), draw: (h) => seen.draws.push(h), clusters: () => clusters, onPoint: (id) => seen.points.push(id) });
  return { canvas, p, seen };
}
/** A pointer event at the pixel of a point of the map. */
function at(type, point) {
  const [x, y] = mapPosition(point, 400);
  const e = new window.MouseEvent(type, { bubbles: true });
  Object.defineProperty(e, 'offsetX', { value: x });
  Object.defineProperty(e, 'offsetY', { value: y });
  return e;
}

test('#1289: the pointer over a dot shows the tip of its cluster and makes it stand out; a click picks it', () => {
  const { canvas, p, seen } = picker();
  assert.equal(canvas.getAttribute('tabindex'), '0');
  canvas.dispatchEvent(at('pointermove', [0.9, 0.9]));
  assert.equal(p.hover(), 1);
  assert.deepEqual(seen.draws, [1]);
  const tip = p.node.querySelector('.sim-tip');
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /Cluster 2/);
  assert.equal(canvas.style.cursor, 'pointer');
  canvas.dispatchEvent(at('pointermove', [0.9 + PICK_RADIUS / 400 / 4, 0.9]));
  assert.deepEqual(seen.draws, [1]);   // the same cluster: no new drawing
  canvas.dispatchEvent(at('click', [0.9, 0.9]));
  canvas.dispatchEvent(at('click', [0.3, 0.7]));
  assert.deepEqual(seen.picks, ['cluster:1', 'all']);
  canvas.dispatchEvent(new window.Event('pointerleave'));
  assert.equal(tip.hidden, true);
  assert.equal(p.hover(), null);
});

test('#1289: the keys move between the clusters, Enter picks the one standing out and Esc clears', () => {
  const { canvas, p, seen } = picker('cluster:0');
  const key = (k) => canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true }));
  key('Enter');
  assert.deepEqual(seen.picks, []);   // nothing stands out yet
  key('ArrowRight');
  key('ArrowRight');
  assert.equal(p.hover(), 1);
  assert.match(p.node.querySelector('[aria-live]').textContent, /Cluster 2/);
  key(' ');
  key('ArrowLeft');
  key('ArrowLeft');
  key('Enter');
  key('Escape');
  assert.deepEqual(seen.picks, ['cluster:1', 'none', 'all']);
});

test('#3988: with the clusters hidden no cluster stands out and a click picks the image of its dot', () => {
  const { canvas, p, seen } = picker('all', false);
  canvas.dispatchEvent(at('pointermove', POINTS.xy[2]));
  assert.equal(p.hover(), null);
  assert.equal(/** @type {HTMLElement} */ (p.node.querySelector('.sim-tip')).hidden, true);
  canvas.dispatchEvent(at('click', POINTS.xy[2]));
  assert.deepEqual(seen.picks, []);
  assert.deepEqual(seen.points, ['c']);
  canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.equal(p.hover(), null);   // the arrows do not walk the clusters either
});

test('#3988: the index keeps the image of each dot when the map names them', () => {
  assert.deepEqual(pointIndex(POINTS).ids, ['a', 'b', 'c', 'd']);
  assert.equal(pointIndex({ xy: [[0, 0]], group: [0] }).ids, undefined);
});
