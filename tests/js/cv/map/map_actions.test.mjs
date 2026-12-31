import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { actionItems, scopeActions, scopeBody, tagDialog } = await import('../../../../src/activelabel/web/static/js/cv/map/map_actions.js');

setMessages({
  'common.cancel': 'Cancel', 'common.close': 'Close', 'scopeact.head_one': 'On the {n} image of {name}', 'scopeact.head_other': 'On the {n} images of {name}',
  'scopeact.tag': 'Apply tag…', 'scopeact.untag': 'Remove tag…', 'scopeact.untag_title': 'Remove a tag from the images of {name}', 'scopeact.untag_text_other': 'The tag is taken off the {n} images.', 'scopeact.untag_apply': 'Remove tag', 'scopeact.exclude': 'Exclude the images of {name}…', 'scopeact.save_check': 'Save as group and check the labels',
  'scopeact.check': 'Check labels', 'scopeact.check_save': 'Save the selection as a group to check its labels.', 'scopeact.empty': 'No image in this scope.',
  'scopeact.tag_title': 'Apply a tag to the images of {name}', 'scopeact.tag_text_other': 'The tag goes to the {n} images.', 'scopeact.tag_title_sel': 'Apply a tag to the selected images', 'scopeact.tag_text_sel_other': 'The tag goes to the {n} selected images.', 'scopeact.tag_label': 'Tag', 'scopeact.tag_apply': 'Apply tag', 'scopeact.tag_where': 'Shows in FiftyOne.',
}, 'en');

const ENV = { projectId: 1, onDone: () => {}, onCheck: () => {} };

test('the menu is headed by the size of the scope, has a separator and opens with the keyboard', () => {
  const checked = [];
  const wrap = scopeActions({ ...ENV, onCheck: (s, name) => checked.push([s, name]) })({ scope: 'cluster:2', n: 175, name: 'Cluster 3', label: 'Actions' });
  document.body.appendChild(wrap);
  const trigger = wrap.querySelector('button');
  assert.equal(trigger.textContent, 'Actions ▾', 'a button with its name, the arrow hidden from screen readers');
  trigger.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  const menu = wrap.querySelector('[role="menu"]');
  assert.equal(menu.getAttribute('aria-label'), 'On the 175 images of Cluster 3');
  assert.equal(menu.querySelector('.menu-head').textContent, 'On the 175 images of Cluster 3');
  assert.equal(menu.querySelectorAll('[role="separator"]').length, 1);
  const items = [...menu.querySelectorAll('[role="menuitem"]')];
  assert.deepEqual(items.map((i) => i.querySelector('.menu-label').textContent), ['Apply tag…', 'Remove tag…', 'Exclude the images of Cluster 3…', 'Check labels']);
  assert.equal(document.activeElement, items[0]);
  items[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  assert.equal(document.activeElement, items[3]);
  items[3].click();
  assert.deepEqual(checked, [['cluster:2', 'Cluster 3']]);
  assert.equal(document.activeElement, trigger);
  wrap.remove();
});

test('#4115: images ticked on the grid head the menu with their own title, not the name of a map scope', () => {
  const wrap = scopeActions(ENV)({ scope: 'all', n: 3, name: 'map selection', label: 'Actions', ids: ['a', 'b', 'c'], head: () => 'On the 3 selected images' });
  document.body.appendChild(wrap);
  wrap.querySelector('button').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(wrap.querySelector('[role="menu"] .menu-head').textContent, 'On the 3 selected images');
  wrap.remove();
});

test('every item of an empty scope says why it cannot run', () => {
  const items = actionItems(ENV, { scope: 'group:g1', n: 0, name: 'Night', label: 'Group actions' }).filter((i) => !i.separator);
  assert.ok(items.every((i) => i.disabled && i.reason === 'No image in this scope.'));
  const full = actionItems(ENV, { scope: 'group:g1', n: 4, name: 'Night', label: 'Group actions' });
  assert.deepEqual(full.map((i) => !!i.disabled), [false, false, false, false, false]);
  assert.ok(!full.some((i) => /task/i.test(i.label || '')));  // no "Send to a task" (#1339)
});

test('#3974: in the bar of Curation the menu leaves Exclude to its button and saves a drawn selection as a group', () => {
  const saved = [];
  const items = actionItems(ENV, { scope: 'all', n: 2, name: 'Selection', label: 'Actions', ids: ['a', 'b'], save: () => saved.push('save') }, false).filter((i) => !i.separator);
  assert.deepEqual(items.map((i) => i.label), ['sel.save', 'Apply tag…', 'Remove tag…', 'Check labels']);
  items[0].onclick();
  assert.deepEqual(saved, ['save']);
  assert.ok(items[3].disabled, 'a selection is saved as a group before its labels are checked');
});

test('the body names the cluster, the images without one or the drawn group', () => {
  assert.deepEqual(scopeBody('cluster:3'), { group: 3, drawn: '' });
  assert.deepEqual(scopeBody('none'), { group: -1, drawn: '' });
  assert.deepEqual(scopeBody('group:abc'), { group: null, drawn: 'abc' });
  assert.deepEqual(scopeBody('all', 4, ['a', 'b']), { ids: ['a', 'b'], task: 4 });   // a selection of the map (#1406)
});

test('the tag dialog gives the tag typed, or nothing when cancelled', async () => {
  const typed = tagDialog({ scope: 'cluster:0', n: 3, name: 'Cluster 1', label: '' });
  const dlg = document.querySelector('dialog');
  dlg.querySelector('input').value = '  night ';
  dlg.close('ok');
  assert.equal(await typed, 'night');
  const cancelled = tagDialog({ scope: 'cluster:0', n: 3, name: 'Cluster 1', label: '' });
  document.querySelector('dialog').close('cancel');
  assert.equal(await cancelled, '');
});

test('the tag dialog says where the tag shows (Images, Curation and FiftyOne)', async () => {
  const typed = tagDialog({ scope: 'cluster:0', n: 3, name: 'Cluster 1', label: '' });
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.querySelector('p.hint').textContent, 'Shows in FiftyOne.');
  dlg.close('cancel');
  assert.equal(await typed, '');
});

test('#2998: a selection of the map has the same list; "Check labels" says to save it as a group first', () => {
  const checked = [];
  const env = { projectId: 1, onDone() {}, onCheck: (scope, name) => checked.push([scope, name]) };
  const items = (o) => actionItems(env, o).filter((i) => !i.separator);
  const ofCluster = items({ scope: 'cluster:1', n: 2, name: 'C', label: 'x' });
  const ofPicked = items({ scope: 'all', n: 2, name: 'C', label: 'x', ids: ['a', 'b'] });
  assert.deepEqual(ofPicked.map((i) => i.label), ofCluster.map((i) => i.label));
  const check = ofPicked.at(-1);
  assert.equal(check.disabled, true);
  assert.equal(check.reason, 'Save the selection as a group to check its labels.');
  ofCluster.at(-1).onclick();
  assert.deepEqual(checked, [['cluster:1', 'C']]);
  let opened = 0;
  const withOpen = items({ scope: 'all', n: 2, name: 'S', label: 'x', ids: ['a', 'b'], open: () => { opened += 1; } });
  const open = withOpen.find((i) => i.label === 'sel.open_images');
  assert.ok(open, '#3977: Open in Images, as More of the Continuous Learning');
  open.onclick();
  assert.equal(opened, 1);
});

test('#3962: Exclude names its scope, and a selection saves itself as a group and checks its labels in one click', () => {
  const items = actionItems(ENV, { scope: 'cluster:1', n: 2, name: 'Cluster 2', label: 'x' }).filter((i) => !i.separator);
  assert.ok(items.some((i) => i.label === 'Exclude the images of Cluster 2…'));
  let runs = 0;
  const picked = actionItems(ENV, { scope: 'all', n: 2, name: 'S', label: 'x', ids: ['a', 'b'], saveCheck: () => { runs += 1; } }).filter((i) => !i.separator);
  const check = picked.at(-1);
  assert.equal(check.label, 'Save as group and check the labels');
  assert.ok(!check.disabled);
  check.onclick();
  assert.equal(runs, 1);
  const empty = actionItems(ENV, { scope: 'all', n: 0, name: 'S', label: 'x', ids: [], saveCheck: () => {} }).at(-1);
  assert.deepEqual([empty.disabled, empty.reason], [true, 'No image in this scope.'], 'nothing to save: it says why');
});

test('#1534: the tag dialog of a selection speaks of the selected images, not of a scope', async () => {
  const typed = tagDialog({ scope: '', n: 3, name: 'Selection', label: '', ids: ['a', 'b', 'c'] });
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.querySelector('h2').textContent, 'Apply a tag to the selected images');
  assert.equal(dlg.querySelector('p').textContent, 'The tag goes to the 3 selected images.');
  dlg.close('cancel');
  assert.equal(await typed, '');
});

test('#2520: a tag is taken off the images of the scope with a dialog of its own, and the server says how many had it', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => { asked.push([String(url), JSON.parse(init.body)]); return { ok: true, status: 200, text: async () => JSON.stringify({ total: 3, changed: 2 }) }; };
  try {
    const remove = actionItems({ ...ENV, projectId: 4 }, { scope: 'cluster:0', n: 3, name: 'Cluster 1', label: 'Actions' })[1];
    assert.equal(remove.label, 'Remove tag…');
    remove.onclick();
    const dlg = document.querySelector('dialog');
    assert.equal(dlg.querySelector('h2').textContent, 'Remove a tag from the images of Cluster 1');
    assert.equal(dlg.querySelector('.hint'), null, 'the "where it shows" hint is for applying a tag');
    assert.equal(dlg.querySelector('button[type=submit]').textContent, 'Remove tag');
    dlg.querySelector('input').value = ' night ';
    dlg.close('ok');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(asked.length, 1);
    assert.match(asked[0][0], /\/projects\/4\/curation\/scope\/untag$/);
    assert.deepEqual(asked[0][1], { group: 0, drawn: '', tag: 'night' });
  } finally { globalThis.fetch = real; }
});
