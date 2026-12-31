import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(v) { this.returnValue = v || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { CLUSTER_PAGE, FILTER_FROM, GROUP_LIMIT, UNDO_MS, clusterList, clusterPageOf, drawnList, focusAfterDelete, focusRow, loadDrawn, markRows, noClusterNote } = await import('../../../../src/activelabel/web/static/js/cv/map/map_groups.js');

setMessages({
  'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.all': 'All', 'scope.clusters': 'Clusters',
  'groups.title': 'Drawn groups', 'groups.filter': 'Filter groups by name',
  'groups.empty_hint': 'Draw around images with the Lasso.', 'groups.actions': 'Actions of {name}', 'groups.rename': 'Rename', 'groups.rename_label': 'New name of {name}', 'groups.change_colour': 'Change colour', 'groups.colour_n': 'Colour {n}', 'groups.delete': 'Delete group', 'groups.deleted': 'Group "{name}" deleted.', 'groups.restored': 'Group "{name}" is back.', 'groups.view': 'View images', 'groups.tag': 'Create tag', 'bulk.undo': 'Undo', 'groups.edit_outline': 'Edit outline', 'scopeact.tag_title': 'Tag {name}', 'scopeact.tag_label': 'Tag', 'scopeact.tag_apply': 'Apply', 'scopeact.tag_where': 'where', 'scopeact.tag_text_one': '{n} image', 'scopeact.tag_text_other': '{n} images', 'scopeact.tagged_one': 'Tagged {n} image.', 'scopeact.tagged_other': 'Tagged {n} images.', 'common.cancel': 'Cancel', 'error.group_name_taken': 'A group with this name already exists.', 'error.group_name_empty': 'Give the group a name.', 'groups.empty': 'No drawn groups.', 'error.group_limit': 'Limit of {max} groups per project.', 'groups.ids_only_help': 'no outline', 'sim.images_n_one': '{n} image', 'sim.images_n_other': '{n} images',
  'groups.edit_outline': 'Edit outline', 'sim.regroup.none_found': 'No cluster has at least {min} images.',
  'grid.range': '{from}–{to} of {total}', 'grid.prev': 'Previous page', 'grid.next': 'Next page', 'grid.pages': 'Pages',
  'sim.top_of': 'Dominant class: {name} ({share} of the classes annotated).', 'sim.cov_none': 'no annotation', 'sim.cov_of_one': '{done} of {n} image annotated', 'sim.cov_of_other': '{done} of {n} images annotated',
}, 'en');

const INFO = { total: 4, clusters: [{ group: 0, size: 3 }, { group: 1, size: 0 }], noise: 1 };

/** A list in the page, with the scopes its rows picked. */
function mounted() {
  const picked = [];
  const panel = clusterList({ projectId: 3, info: INFO, typical: new Map([[0, 'a']]), stats: new Map(), order: 'size', onOrder: () => {}, onPick: (s) => picked.push(s) });
  document.body.replaceChildren(panel);
  return { panel, picked, buttons: [...panel.querySelectorAll('.sim-row-main')] };
}

test('#1289: one row per cluster then the images without one, with the typical image and the count', () => {
  const { panel, buttons } = mounted();
  assert.deepEqual([...panel.querySelectorAll('.sim-row')].map((r) => r.getAttribute('data-scope')), ['cluster:0', 'cluster:1', 'none']);
  assert.equal(panel.querySelector('h2').textContent, 'Clusters');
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
  { id: 'g2', name: 'Rain', color_index: 1, size: 2, status: 'ok' },
  { id: 'g3', name: 'Snow', color_index: 2, size: 1, status: 'ok' },
];

test('#1290: the drawn groups list their name, images and state, and a row picks the group', () => {
  const picked = [];
  const panel = drawnList({ info: { ...INFO, drawn: GROUPS }, onPick: (s) => picked.push(s) });
  document.body.replaceChildren(panel);
  const rows = [...panel.querySelectorAll('.sim-row')];
  assert.deepEqual(rows.map((r) => r.getAttribute('data-scope')), ['group:g1', 'group:g2', 'group:g3']);
  assert.equal(panel.querySelector('h2').textContent, 'Drawn groups');
  assert.ok(rows.every((r) => !r.querySelector('.badge, .sim-row-fix')), 'no state to fix on any row');
  assert.equal(rows[0].querySelector('.sim-row-name').getAttribute('title'), 'Night');
  assert.equal(rows[0].querySelector('.sim-row-name').dataset.tip, 'Night', '#3856: the name cut short shows whole in the tip of the row button');
  assert.ok(rows[0].querySelector('.sim-row-main').classList.contains('tip-row'));
  assert.equal(panel.querySelector('.sim-filter'), null);   // few groups: no filter
  rows[0].querySelector('button').click();
  assert.deepEqual(picked, ['group:g1']);
});

test('#1290: each list keeps its own Tab stop when both are marked', () => {
  const both = document.createElement('div');
  both.append(clusterList({ projectId: 3, info: INFO, typical: new Map(), stats: new Map(), order: 'size', onOrder: () => {}, onPick: () => {} }), drawnList({ info: { ...INFO, drawn: GROUPS }, onPick: () => {} }));
  markRows(both, 'group:g2', null);
  const stops = [...both.querySelectorAll('.sim-row-main[tabindex="0"]')].map((b) => b.closest('.sim-row').getAttribute('data-scope'));
  assert.deepEqual(stops, ['cluster:0', 'group:g2']);
});

test('#1290: past FILTER_FROM groups a field filters them by name and the arrows skip the hidden rows', () => {
  const many = Array.from({ length: FILTER_FROM + 1 }, (_, k) => ({ id: `g${k}`, name: k === 3 ? 'Night rain' : `G${k}`, color_index: k, size: 1, status: 'ok' }));
  const panel = drawnList({ info: { ...INFO, drawn: many }, onPick: () => {} });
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
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ groups: GROUPS, limit: 7 }) });
    assert.deepEqual(await loadDrawn(3), { groups: GROUPS, limit: 7 });
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
    assert.deepEqual(await loadDrawn(3), { groups: [], limit: GROUP_LIMIT });
  } finally { globalThis.fetch = real; }
});

test('#1290, #1739: the panel without groups says how to make one; the Lasso is the one way to draw', () => {
  const empty = drawnList({ info: { ...INFO, drawn: [] }, onPick: () => {} });
  assert.match(empty.textContent, /No drawn groups\./);
  assert.match(empty.textContent, /Lasso/);
  assert.equal(empty.querySelector('.sim-rows'), null);
  assert.equal(empty.querySelector('.sim-new'), null, 'no "New group" button');
});

/** A list of the drawn groups in the page with the server answering `answer` (or `status`), and what it was asked. */
function actions({ status = 200, answer = {} } = {}) {
  const seen = { asked: [], changed: [], deleted: [], picked: [], edited: [] };
  globalThis.fetch = async (url, opts) => {
    seen.asked.push([opts.method, url, opts.body ? JSON.parse(opts.body) : undefined]);
    return { ok: status < 300, status, text: async () => JSON.stringify(answer) };
  };
  const panel = drawnList({
    info: { ...INFO, drawn: GROUPS }, onPick: (s) => seen.picked.push(s), projectId: 3,
    onChanged: (id) => seen.changed.push(id), onDeleted: (g) => seen.deleted.push(g.id),
    onEdit: (g) => seen.edited.push(g.id),
  });
  document.body.replaceChildren(panel);
  return { panel, seen, row: (i) => panel.querySelectorAll('.sim-row')[i] };
}
const press = (node, key) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const menuItem = (row, label) => {
  row.querySelector('.sim-row-menu').click();
  return [...row.querySelectorAll('.menu-item')].find((b) => b.textContent.startsWith(label));
};

test('#1290: F2 renames a group in its row: Enter saves, a name taken is said in the field, Esc cancels', async () => {
  const real = globalThis.fetch;
  try {
    const { seen, row } = actions();
    press(row(0).querySelector('.sim-row-main'), 'F2');
    const input = row(0).querySelector('.sim-rename');
    assert.equal(document.activeElement, input);
    input.value = 'rain';
    press(input, 'Enter');
    assert.equal(input.getAttribute('aria-invalid'), 'true');   // refused here, as the server would
    assert.equal(row(0).querySelector('.sim-rename-error').textContent, 'A group with this name already exists.');
    markRows(row(0).parentElement, 'group:g1', null);   // the map is drawn again while the row is renamed
    input.value = 'Dusk';
    press(input, 'Enter');
    await settle();
    assert.deepEqual(seen.asked, [['PATCH', '/api/projects/3/curation/groups/g1', { name: 'Dusk' }]]);
    assert.deepEqual(seen.changed, ['g1']);
    const other = actions();
    menuItem(other.row(1), 'Rename').click();
    press(other.row(1).querySelector('.sim-rename'), 'Escape');
    assert.equal(other.row(1).querySelector('.sim-rename'), null);
    assert.equal(document.activeElement, other.row(1).querySelector('.sim-row-main'));
    assert.deepEqual(other.seen.asked, []);
  } finally { globalThis.fetch = real; }
});

test('#1290: the menu changes the colour of a group with one of eight buttons', async () => {
  const real = globalThis.fetch;
  try {
    const { seen, row } = actions();
    menuItem(row(1), 'Change colour').click();
    const buttons = [...row(1).querySelectorAll('.sim-colour-btn')];
    assert.equal(buttons.length, 8);
    assert.equal(document.activeElement, buttons[1]);   // its color now
    buttons[4].click();
    await settle();
    assert.deepEqual(seen.asked, [['PATCH', '/api/projects/3/curation/groups/g2', { color_index: 4 }]]);
    assert.deepEqual(seen.changed, ['g2']);
  } finally { globalThis.fetch = real; }
});

test('#3989: a group is deleted at once, with Undo in the toast for 8 s that brings it back; one deleted already counts', async () => {
  const real = globalThis.fetch;
  try {
    const { seen, row, panel } = actions({ status: 404, answer: { detail: 'x', code: 'group_not_found', params: {} } });
    const box = document.createElement('div');
    box.id = 'toasts';
    document.body.append(box);
    menuItem(row(0), 'Delete group').click();
    await settle();
    await settle();
    assert.equal(document.querySelector('dialog'), null);   // nothing to confirm: the images never change
    assert.deepEqual(seen.asked, [['DELETE', '/api/projects/3/curation/groups/g1', undefined]]);
    assert.deepEqual(seen.deleted, ['g1']);
    assert.equal(UNDO_MS, 8000);
    assert.match(box.textContent, /Group "Night" deleted\./);
    globalThis.fetch = async (url, opts) => {
      seen.asked.push([opts.method, url, opts.body ? JSON.parse(opts.body) : undefined]);
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'g9', name: 'Night' }) };
    };
    /** @type {HTMLElement} */ (box.querySelector('[data-act="undo-delete-group"]')).click();
    await settle();
    await settle();
    assert.deepEqual(seen.asked[1], ['POST', '/api/projects/3/curation/groups', { name: 'Night', color_index: 0, polygon: [], ids: [] }]);
    assert.deepEqual(seen.changed, ['g9']);
    assert.match(box.textContent, /Group "Night" is back\./);
    assert.ok(panel);
  } finally { globalThis.fetch = real; }
});

test('#3989: the menu of a group views its images and tags them, in the order of a region of Continuous Learning', async () => {
  const real = globalThis.fetch;
  try {
    const viewed = [];
    const asked = [];
    globalThis.fetch = async (url, opts) => {
      asked.push([opts.method, url, opts.body ? JSON.parse(opts.body) : undefined]);
      return { ok: true, status: 200, text: async () => JSON.stringify({ total: 3 }) };
    };
    const panel = drawnList({ info: { ...INFO, drawn: GROUPS }, onPick: () => {}, projectId: 3, onChanged: () => {}, onDeleted: () => {}, onEdit: () => {}, onView: (g) => viewed.push(g.id), task: () => 7 });
    document.body.replaceChildren(panel);
    const row = panel.querySelectorAll('.sim-row')[1];
    const view = menuItem(row, 'View images');
    assert.deepEqual([...row.querySelectorAll('.menu-item')].map((b) => b.textContent), ['View images', 'Rename', 'Edit outline', 'Change colour', 'Create tag', 'Delete group']);
    view.click();
    assert.deepEqual(viewed, ['g2']);
    menuItem(row, 'Create tag').click();
    const dialog = document.querySelector('dialog');
    /** @type {HTMLInputElement} */ (dialog.querySelector('#scope-tag')).value = 'rainy';
    dialog.close('ok');
    await settle();
    await settle();
    assert.deepEqual(asked, [['POST', '/api/projects/3/curation/scope/tag', { drawn: 'g2', group: null, task: 7, tag: 'rainy' }]]);
  } finally { globalThis.fetch = real; }
});

test('#1290: the focus goes back to the row of a group drawn again', () => {
  const { panel, row } = actions();
  focusRow(panel, 'group:g3');
  assert.equal(document.activeElement, row(2).querySelector('.sim-row-main'));
});

test('#1290: the menu of a group edits its outline', () => {
  const { seen, row } = actions();
  menuItem(row(0), 'Edit outline').click();
  assert.deepEqual(seen.edited, ['g1']);
  assert.equal(menuItem(row(1), 'Redraw'), undefined);
});

test('#1740: the list of clusters shows a page at a time, with "N of M", and follows the cluster picked', () => {
  const many = { total: 450, clusters: Array.from({ length: 45 }, (_, g) => ({ group: g, size: 100 - g })), noise: 0 };
  const pages = [];
  const o = { projectId: 3, info: many, typical: new Map(), stats: new Map(), order: 'size', onOrder: () => {}, onPick: () => {}, onPage: (p) => pages.push(p) };
  const first = clusterList(o);
  assert.equal(first.querySelectorAll('.sim-row').length, CLUSTER_PAGE);
  assert.equal(first.querySelector('.count').textContent, '45');
  assert.equal(first.querySelector('.pager-range').textContent, '1–20 of 45');
  first.querySelector('[aria-label="Next page"]').click();
  assert.deepEqual(pages, [1]);
  const last = clusterList({ ...o, page: 9 });   // past the last page: the last one
  assert.equal(last.querySelectorAll('.sim-row').length, 5);
  assert.equal(last.querySelector('.sim-row').getAttribute('data-scope'), 'cluster:40');
  assert.equal(clusterPageOf(o, 'cluster:25'), 1);
  assert.equal(clusterPageOf(o, 'group:x'), null);
  assert.equal(clusterList({ ...o, info: INFO }).querySelector('.pager'), null, 'one page: no pager');
});

test('#1740: a row shows the dominant class; the coverage only while the clusters differ in it', () => {
  const stat = (group, labelled, top) => [group, { group, size: 3, labelled, annotated: labelled / 3, bits: 0, top }];
  const o = { projectId: 3, info: INFO, typical: new Map(), order: 'size', onOrder: () => {}, onPick: () => {} };
  const same = clusterList({ ...o, stats: new Map([stat(0, 3, { name: 'rose', share: 1 }), stat(-1, 3, null)]) });
  assert.equal(same.querySelector('.sim-row-top').textContent, 'rose');
  assert.equal(same.querySelector('.sim-cov'), null, 'every cluster is 100% annotated: not repeated on each row');
  const differ = clusterList({ ...o, stats: new Map([stat(0, 3, { name: 'rose', share: 1 }), stat(-1, 0, null)]) });
  assert.equal(differ.querySelectorAll('.sim-cov').length, 1, 'the cluster without annotation shows its badge, not a 0% bar');
  assert.equal(differ.querySelectorAll('.sim-row-none').length, 1);
});

test('"Clusters of any size" that leaves every image without a cluster says what to change; any cluster or other grouping: no note', () => {
  const hdbscan = { method: 'hdbscan', min_size: 5 };
  const note = noClusterNote({ total: 40, clusters: [], noise: 40, grouping: hdbscan });
  assert.equal(note.textContent, 'No cluster has at least 5 images.');
  assert.equal(note.getAttribute('role'), 'status');
  assert.equal(noClusterNote({ total: 40, clusters: [{ group: 0, size: 6 }], noise: 34, grouping: hdbscan }), null);
  assert.equal(noClusterNote({ total: 40, clusters: [], noise: 40, grouping: { method: 'auto' } }), null);
  assert.equal(noClusterNote({ total: 0, clusters: [], noise: 0, grouping: hdbscan }), null);
  assert.equal(noClusterNote(null), null);
  const o = { projectId: 3, info: { total: 40, clusters: [], noise: 40, grouping: hdbscan }, typical: new Map(), stats: new Map(), order: 'size', onOrder: () => {}, onPick: () => {} };
  const list = clusterList(o);
  assert.ok(list.querySelector('.sim-rows-note'), 'the list shows it above the row of the images without a cluster');
  assert.equal(list.querySelector('.count').textContent, '0', 'the row of the images without a cluster is not a cluster');
});

test('after a group is deleted the focus goes to the next drawn group, else to the first cluster, never to the page', () => {
  const panel = window.document.createElement('div');
  panel.innerHTML = '<section class="sim-clusters"><li class="sim-row"><button class="sim-row-main" id="c0"></button></li></section>'
    + '<section class="sim-drawn"><li class="sim-row"><button class="sim-row-main" id="g1"></button></li></section>';
  window.document.body.append(panel);
  assert.equal(focusAfterDelete(panel).id, 'g1');
  assert.equal(window.document.activeElement.id, 'g1');
  panel.querySelector('.sim-drawn').remove();
  assert.equal(focusAfterDelete(panel).id, 'c0', 'no group left: the first cluster');
  assert.equal(focusAfterDelete(null), null);
  panel.remove();
});
