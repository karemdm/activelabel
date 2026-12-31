import test from 'node:test';
import assert from 'node:assert/strict';

const s = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_snap.js');

test('#1663: the targets are every vertex of every polygon of the image; boxes and points have none', () => {
  const labels = [{ polygons: [[[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]], [[0.5, 0.5], [0.6, 0.5], [0.6, 0.6]]] }, { bbox: [0, 0, 1, 1] }];
  assert.equal(s.snapTargets(labels).length, 6);
  assert.deepEqual(s.snapTargets([]), []);
  assert.equal(s.snapTargets([{ ...labels[0], holes: [[[0.12, 0.12], [0.15, 0.12], [0.15, 0.15]]] }]).length, 9, 'and of their holes');
});

test('#1663: a point snaps to the nearest target within the distance on screen, else stays', () => {
  const frame = { width: 1000, height: 500 };
  const targets = [[0.5, 0.5], [0.505, 0.5]];
  assert.deepEqual(s.snapPoint({ x: 0.506, y: 0.5 }, targets, frame), { x: 0.505, y: 0.5 }, 'the nearest of two');
  assert.deepEqual(s.snapPoint({ x: 0.515, y: 0.5 }, targets, frame), { x: 0.515, y: 0.5 }, '10 px away: no snap');
  assert.deepEqual(s.snapPoint({ x: 0.5, y: 0.51 }, targets, frame, 4), { x: 0.5, y: 0.51 }, '5 px with 4 allowed');
  assert.equal(s.SNAP > 0, true);
});

test('#4088: Snap to edges takes the nearest point of an edge of any ring, holes included, within the distance on screen', () => {
  const frame = { width: 1000, height: 500 };
  const labels = [{ polygons: [[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]], holes: [[[0.2, 0.3], [0.3, 0.3], [0.3, 0.4]]] }, { bbox: [0, 0, 1, 1] }];
  const rings = s.edgeTargets(labels);
  assert.equal(rings.length, 2);
  const top = s.snapToEdge({ x: 0.3, y: 0.105 }, rings, frame);
  assert.ok(Math.abs(top.x - 0.3) < 1e-9 && top.y === 0.1, 'onto the top edge (2.5 px away)');
  assert.deepEqual(s.snapToEdge({ x: 0.3, y: 0.13 }, rings, frame), { x: 0.3, y: 0.13 }, '15 px away: no snap');
  const back = s.snapToEdge({ x: 0.302, y: 0.35 }, rings, frame);
  assert.ok(Math.abs(back.x - 0.3) < 1e-9 && Math.abs(back.y - 0.35) < 1e-9, 'onto the edge of the hole');
  assert.deepEqual(s.snapToEdge({ x: 0.6, y: 0.1 }, rings, frame), { x: 0.6, y: 0.1 }, 'past the end of a segment: 100 px from its corner');
});
