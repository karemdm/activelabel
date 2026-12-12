import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { sideView } = await import('../../../src/activelabel/web/static/js/cv/map_side.js');

setMessages({
  'cur.side_map_legend': 'Each colour is a group.', 'cur.side_map_group': 'Group "{name}" highlighted',
  'cur.side_map_marked_one': '{n} image of the filter highlighted', 'cur.side_map_marked_other': '{n} images of the filter highlighted',
}, 'en');

const POINTS = { ids: ['a', 'b', 'c', 'd'], xy: [[0, 0], [0.2, 0.2], [0.8, 0.8], [1, 1]], group: [0, 0, 1, -1] };
const INFO = {
  total: 4, clusters: [{ group: 0, size: 2 }, { group: 1, size: 1 }], noise: 1,
  drawn: [
    { id: 'g1', name: 'Night', color_index: 0, size: 2, status: 'ok', ids: ['a', 'b'] },
    { id: 'g2', name: 'Rain', color_index: 1, size: 2, status: 'outdated', ids: ['c', 'd'] },
  ],
};

test('#865: a cluster as the scope stands out and the images of the problem are marked', () => {
  const plain = sideView(POINTS, 'cluster:1', INFO, null);
  assert.deepEqual([plain.marked, plain.look, plain.count, plain.legend], [null, { scope: 1 }, 0, 'Each colour is a group.']);
  const problem = sideView(POINTS, 'all', INFO, new Set(['a', 'c']));
  assert.deepEqual([problem.look.scope, problem.count, problem.legend], [null, 2, '2 images of the filter highlighted']);
});

test('#1290: a drawn group as the scope highlights its images, only those of the problem with one', () => {
  const group = sideView(POINTS, 'group:g1', INFO, null);
  assert.deepEqual([...group.marked], ['a', 'b']);
  assert.deepEqual([group.look.dim, group.look.ring, group.count, group.legend], [true, null, 2, 'Group "Night" highlighted']);
  assert.equal(sideView(POINTS, 'group:g1', INFO, new Set()).legend, 'Group "Night" highlighted', 'no problem chosen');
  const both = sideView(POINTS, 'group:g1', INFO, new Set(['b', 'c']));
  assert.deepEqual([[...both.marked], both.count, both.legend], [['b'], 1, '1 image of the filter highlighted']);
});

test('#1290: a group without an outline on this map has its images ringed', () => {
  const stale = sideView(POINTS, 'group:g2', INFO, null);
  assert.equal(stale.marked, null);
  assert.deepEqual([...stale.look.ring], ['c', 'd']);
  assert.equal(stale.legend, 'Group "Rain" highlighted');
});
