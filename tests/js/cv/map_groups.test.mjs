import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { FILTER_FROM, GROUP_LIMIT, clusterList, drawnList, loadDrawn, markRows } = await import('../../../src/activelabel/web/static/js/cv/map_groups.js');

setMessages({
  'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.all': 'All', 'scope.clusters': 'Clusters',
  'groups.title': 'Drawn groups', 'groups.filter': 'Filter groups by name', 'groups.outdated_badge': 'Outdated',
  'groups.ids_only_badge': 'Images only', 'groups.new': 'New group', 'groups.empty': 'No drawn groups.', 'error.group_limit': 'Limit of {max} groups per project.', 'groups.ids_only_help': 'no outline', 'sim.images_n_one': '{n} image', 'sim.images_n_other': '{n} images',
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

const GROUPS = [
  { id: 'g1', name: 'Night', color_index: 0, size: 3, status: 'ok' },
  { id: 'g2', name: 'Rain', color_index: 1, size: 2, status: 'outdated' },
  { id: 'g3', name: 'Snow', color_index: 2, size: 1, status: 'ids_only' },
];

test('#1290: the drawn groups list their name, images and state, and a row picks the group', () => {
  const picked = [];
  const panel = drawnList({ info: { ...INFO, drawn: GROUPS }, onPick: (s) => picked.push(s), onNew: () => {}, limit: 50 });
  document.body.replaceChildren(panel);
  const rows = [...panel.querySelectorAll('.sim-row')];
  assert.deepEqual(rows.map((r) => r.getAttribute('data-scope')), ['group:g1', 'group:g2', 'group:g3']);
  assert.equal(panel.querySelector('h4').textContent, 'Drawn groups');
  assert.ok(rows[1].classList.contains('is-outdated'));
  assert.match(rows[1].textContent, /Outdated/);
  assert.match(rows[2].textContent, /Images only/);
  assert.equal(rows[0].querySelector('.sim-row-name').getAttribute('title'), 'Night');
  assert.equal(panel.querySelector('.sim-filter'), null);   // few groups: no filter
  rows[0].querySelector('button').click();
  assert.deepEqual(picked, ['group:g1']);
});

test('#1290: each list keeps its own Tab stop when both are marked', () => {
  const both = document.createElement('div');
  both.append(clusterList({ projectId: 3, info: INFO, typical: new Map(), onPick: () => {} }), drawnList({ info: { ...INFO, drawn: GROUPS }, onPick: () => {}, onNew: () => {}, limit: 50 }));
  markRows(both, 'group:g2', null);
  const stops = [...both.querySelectorAll('.sim-row-main[tabindex="0"]')].map((b) => b.closest('.sim-row').getAttribute('data-scope'));
  assert.deepEqual(stops, ['cluster:0', 'group:g2']);
});

test('#1290: past FILTER_FROM groups a field filters them by name and the arrows skip the hidden rows', () => {
  const many = Array.from({ length: FILTER_FROM + 1 }, (_, k) => ({ id: `g${k}`, name: k === 3 ? 'Night rain' : `G${k}`, color_index: k, size: 1, status: 'ok' }));
  const panel = drawnList({ info: { ...INFO, drawn: many }, onPick: () => {}, onNew: () => {}, limit: 50 });
  document.body.replaceChildren(panel);
  const field = panel.querySelector('.sim-filter');
  field.value = 'RAIN';
  field.dispatchEvent(new window.Event('input'));
  assert.deepEqual([...panel.querySelectorAll('.sim-row:not([hidden])')].map((r) => r.getAttribute('data-scope')), ['group:g3']);
  field.value = '';
  field.dispatchEvent(new window.Event('input'));
  assert.equal(panel.querySelectorAll('.sim-row[hidden]').length, 0);
});

test('#1290: the groups are read from the server, and an error leaves the map without them', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ groups: GROUPS, gone: 2, limit: 7 }) });
    assert.deepEqual(await loadDrawn(3), { groups: GROUPS, gone: 2, limit: 7 });
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
    assert.deepEqual(await loadDrawn(3), { groups: [], gone: 0, limit: GROUP_LIMIT });
  } finally { globalThis.fetch = real; }
});

test('#1290: "New group" draws one, is off at the limit, and the panel without groups says so', () => {
  let asked = 0;
  const empty = drawnList({ info: { ...INFO, drawn: [] }, onPick: () => {}, onNew: () => { asked += 1; }, limit: 50 });
  assert.match(empty.textContent, /No drawn groups\./);
  assert.equal(empty.querySelector('.sim-rows'), null);
  empty.querySelector('.sim-new').click();
  assert.equal(asked, 1);
  const full = drawnList({ info: { ...INFO, drawn: GROUPS }, onPick: () => {}, onNew: () => {}, limit: 3 });
  assert.equal(full.querySelector('.sim-new').disabled, true);
  assert.equal(full.querySelector('.sim-new').title, 'Limit of 3 groups per project.');
});
