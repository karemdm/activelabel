import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { clusterList, markRows } = await import('../../../src/activelabel/web/static/js/cv/map_groups.js');

setMessages({
  'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.all': 'All', 'scope.clusters': 'Clusters',
  'sim.images_n_one': '{n} image', 'sim.images_n_other': '{n} images',
}, 'en');

const INFO = { total: 4, clusters: [{ group: 0, size: 3 }, { group: 1, size: 0 }], noise: 1 };

/** A list in the page, with the scopes its rows picked. */
function mounted() {
  const picked = [];
  const panel = clusterList({ projectId: 3, info: INFO, typical: new Map([[0, 'a']]), onPick: (s) => picked.push(s) });
  document.body.replaceChildren(panel);
  return { panel, picked, buttons: [...panel.querySelectorAll('.sim-row-main')] };
}

test('#1289: one row per cluster then the images without one, with the typical image and the count', () => {
  const { panel, buttons } = mounted();
  assert.deepEqual([...panel.querySelectorAll('.sim-row')].map((r) => r.getAttribute('data-scope')), ['cluster:0', 'cluster:1', 'none']);
  assert.equal(panel.querySelector('h4').textContent, 'Clusters');
  assert.equal(buttons[0].getAttribute('aria-label'), 'Cluster 1, 3 images');
  assert.equal(panel.querySelector('.sim-row-thumb').getAttribute('src'), '/api/projects/3/images/a/thumb');
  assert.equal(panel.querySelectorAll('.sim-row-thumb').length, 1);   // no typical image: no thumbnail
  assert.ok(panel.querySelectorAll('.sim-row')[1].classList.contains('is-zero'));
});

test('#1289: a row picks its scope, and the row already picked gives every image again', () => {
  const { panel, picked, buttons } = mounted();
  buttons[2].click();
  markRows(panel, 'cluster:0', null);
  buttons[0].click();
  assert.deepEqual(picked, ['none', 'all']);
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
  assert.ok(panel.querySelector('.sim-row').classList.contains('is-selected'));
});

test('#1289: the row of the group under the pointer stands out and the picked row is the only Tab stop', () => {
  const { panel, buttons } = mounted();
  markRows(panel, 'all', -1);
  assert.deepEqual(buttons.map((b) => b.getAttribute('tabindex')), ['0', '-1', '-1']);
  assert.ok(panel.querySelectorAll('.sim-row')[2].classList.contains('is-hover'));
  markRows(panel, 'cluster:1', 0);
  assert.deepEqual(buttons.map((b) => b.getAttribute('tabindex')), ['-1', '0', '-1']);
  assert.ok(panel.querySelector('.sim-row').classList.contains('is-hover'));
});

test('#1289: the arrow keys, Home and End move the focus between the rows', () => {
  const { panel, buttons } = mounted();
  markRows(panel, 'all', null);
  const key = (k) => buttons.find((b) => b === document.activeElement)
    .dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true }));
  buttons[0].focus();
  key('ArrowDown');
  assert.equal(document.activeElement, buttons[1]);
  key('End');
  assert.equal(document.activeElement, buttons[2]);
  key('ArrowDown');
  assert.equal(document.activeElement, buttons[2]);   // the last row stays
  key('Home');
  assert.equal(document.activeElement, buttons[0]);
  assert.deepEqual(buttons.map((b) => b.getAttribute('tabindex')), ['0', '-1', '-1']);
});
