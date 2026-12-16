import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(v) { this.returnValue = v || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { FILTER_FROM, GROUP_LIMIT, clusterList, drawnList, focusRow, loadDrawn, markRows } = await import('../../../src/activelabel/web/static/js/cv/map_groups.js');

setMessages({
  'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.all': 'All', 'scope.clusters': 'Clusters',
  'groups.title': 'Drawn groups', 'groups.filter': 'Filter groups by name', 'groups.outdated_badge': 'Outdated',
  'groups.ids_only_badge': 'Images only', 'groups.new': 'New group', 'groups.actions': 'Actions of {name}', 'groups.rename': 'Rename', 'groups.rename_label': 'New name of {name}', 'groups.change_colour': 'Change colour', 'groups.colour_n': 'Colour {n}', 'groups.delete_more': 'Delete group…', 'groups.delete': 'Delete group', 'groups.delete_title': 'Delete the group "{name}"?', 'groups.delete_text_one': 'The group has {n} image.', 'groups.delete_text_other': 'The group has {n} images.', 'groups.deleted': 'Group "{name}" deleted.', 'common.cancel': 'Cancel', 'error.group_name_taken': 'A group with this name already exists.', 'error.group_name_empty': 'Give the group a name.', 'groups.empty': 'No drawn groups.', 'error.group_limit': 'Limit of {max} groups per project.', 'groups.ids_only_help': 'no outline', 'sim.images_n_one': '{n} image', 'sim.images_n_other': '{n} images',
  'groups.redraw': 'Redraw', 'groups.keep_images': 'Keep the images', 'groups.edit_outline': 'Edit outline',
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
  both.append(clusterList({ projectId: 3, info: INFO, typical: new Map(), stats: new Map(), order: 'size', onOrder: () => {}, onPick: () => {} }), drawnList({ info: { ...INFO, drawn: GROUPS }, onPick: () => {}, onNew: () => {}, limit: 50 }));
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

/** A list of the drawn groups in the page with the server answering `answer` (or `status`), and what it was asked. */
function actions({ status = 200, answer = {} } = {}) {
  const seen = { asked: [], changed: [], deleted: [], picked: [], edited: [], redrawn: [] };
  globalThis.fetch = async (url, opts) => {
    seen.asked.push([opts.method, url, opts.body ? JSON.parse(opts.body) : undefined]);
    return { ok: status < 300, status, text: async () => JSON.stringify(answer) };
  };
  const panel = drawnList({
    info: { ...INFO, drawn: GROUPS }, onPick: (s) => seen.picked.push(s), onNew: () => {}, limit: 50, projectId: 3,
    onChanged: (id) => seen.changed.push(id), onDeleted: (g) => seen.deleted.push(g.id),
    onEdit: (g) => seen.edited.push(g.id), onRedraw: (g) => seen.redrawn.push(g.id),
  });
  document.body.replaceChildren(panel);
  return { panel, seen, row: (i) => panel.querySelectorAll('.sim-row')[i] };
}
const press = (node, key) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const settle = () => new Promise((r) => setTimeout(r, 0));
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
    assert.equal(document.activeElement, buttons[1]);   // its colour now
    buttons[4].click();
    await settle();
    assert.deepEqual(seen.asked, [['PATCH', '/api/projects/3/curation/groups/g2', { color_index: 4 }]]);
    assert.deepEqual(seen.changed, ['g2']);
  } finally { globalThis.fetch = real; }
});

test('#1290: a group is deleted after a confirmation that starts on Cancel; one deleted already counts', async () => {
  const real = globalThis.fetch;
  try {
    const { seen, row } = actions({ status: 404, answer: { detail: { code: 'group_not_found' } } });
    menuItem(row(0), 'Delete group').click();
    const dialog = document.querySelector('dialog');
    assert.equal(dialog.querySelector('h2').textContent, 'Delete the group "Night"?');
    assert.match(dialog.textContent, /The group has 3 images\./);
    assert.equal(document.activeElement.textContent, 'Cancel');
    dialog.close('ok');
    await settle();
    await settle();
    assert.deepEqual(seen.asked, [['DELETE', '/api/projects/3/curation/groups/g1', undefined]]);
    assert.deepEqual(seen.deleted, ['g1']);
  } finally { globalThis.fetch = real; }
});

test('#1290: the focus goes back to the row of a group drawn again', () => {
  const { panel, row } = actions();
  focusRow(panel, 'group:g3');
  assert.equal(document.activeElement, row(2).querySelector('.sim-row-main'));
});

test('#1290: an outdated group is drawn again or kept by its images from its row; the menu redraws a group without outline', async () => {
  const real = globalThis.fetch;
  try {
    const { seen, row } = actions();
    assert.equal(row(0).querySelector('.sim-row-fix'), null);   // a group with its outline: nothing to fix
    assert.equal(row(2).querySelector('.sim-row-fix'), null);   // kept by its images already
    const [redraw, keep] = row(1).querySelectorAll('.sim-row-fix button');
    redraw.click();
    assert.deepEqual(seen.redrawn, ['g2']);
    keep.click();
    await settle();
    assert.deepEqual(seen.asked, [['PATCH', '/api/projects/3/curation/groups/g2', { status: 'ids_only' }]]);
    assert.deepEqual(seen.changed, ['g2']);
    menuItem(row(2), 'Redraw').click();
    assert.deepEqual(seen.redrawn, ['g2', 'g3']);
    assert.equal(menuItem(row(2), 'Edit outline'), undefined);
    menuItem(row(0), 'Edit outline').click();
    assert.deepEqual(seen.edited, ['g1']);
  } finally { globalThis.fetch = real; }
});

test('#1360: "New group" is off, with its reason, while no group can be drawn', () => {
  const blocked = drawnList({ info: { ...INFO, drawn: [] }, onPick: () => {}, onNew: () => {}, limit: 50, blocked: 'why' });
  const add = blocked.querySelector('.sim-new');
  assert.equal(add.disabled, true);
  assert.equal(add.getAttribute('aria-describedby'), 'why');
  assert.equal(drawnList({ info: { ...INFO, drawn: [] }, onPick: () => {}, onNew: () => {}, limit: 50 }).querySelector('.sim-new').disabled, false);
});
