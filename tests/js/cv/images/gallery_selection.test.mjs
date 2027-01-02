import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, localStorage: window.localStorage })) {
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
const { clearOnPageEscape, clearSelection, drawSelection, followRename, knownTags, openSelectionTags, rareActions, refreshDataSteps } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_selection.js');

/** A step whose grid has `ids` selected out of `total` images. */
function makeStep(ids, total) {
  const step = {
    selBar: document.createElement('div'), selCount: document.createElement('span'),
    selLead: document.createElement('div'), selActions: document.createElement('div'),
    selToggle: document.createElement('span'),
    gridTitle: document.createElement('h2'), galleryTotal: total,
    bulk: { node: document.createElement('div'), update: () => {} },
    canEditInApp: () => true, canAnnotate: () => true, projectId: 3, editImages: () => {},
    refreshCounts: () => { step.counted = (step.counted || 0) + 1; }, ctx: { panels: {} },
  };
  step.gridTitle.tabIndex = -1;
  step.grid = { selected: new Set(ids), items: () => ids.map((id) => ({ id, video: '' })), setSelected: (list) => { step.grid.selected = new Set(list); }, page: () => 2, refresh: () => { step.refreshed = (step.refreshed || 0) + 1; return Promise.resolve(); }, reload: (page) => { step.reloaded = (step.reloaded || 0) + 1; step.reloadedPage = page; step.grid.selected = new Set(); } };
  document.body.replaceChildren(step.selBar, step.selLead, step.selActions, step.gridTitle);
  return step;
}

test('nothing selected hides the bar', () => {
  const step = makeStep([], 10);
  drawSelection(step);
  assert.equal(step.selBar.hidden, true);
  assert.equal(step.selActions.childNodes.length, 0);
});

test('#3569: a selection shows the count, the primary action and the others behind one ⋯ menu', () => {
  const step = makeStep(['a', 'b'], 10);
  drawSelection(step);
  assert.equal(step.selBar.hidden, false);
  assert.ok(step.selActions.querySelector('#gallery-annotate'));
  assert.equal(step.selActions.querySelector('#gallery-exclude'), null, 'behind the menu');
  const more = step.selActions.querySelector('#gallery-more');
  more.click();
  assert.deepEqual([...step.selActions.querySelectorAll('[role="menuitem"]')].map((b) => b.id), ['gallery-edit', 'gallery-exclude']);
  more.click();
});

test('#3569, #3754: the toggle at the top is the shared button: Select all (N), Clear selection (n), disabled with no image', () => {
  setMessages({ 'cur.select_all_n': 'Select all ({n})', 'gal.clear_n': 'Clear selection ({n})' }, 'en');
  const step = makeStep([], 10);
  drawSelection(step);
  const all = step.selToggle.querySelector('button');
  assert.equal(all.textContent, 'Select all (10)');
  assert.equal(all.dataset.act, 'all');
  assert.equal(all.disabled, false);
  step.grid.selected = new Set(['a', 'b']);
  drawSelection(step);
  assert.equal(step.selToggle.querySelector('button').textContent, 'Select all (10)', '#4399: a partial selection keeps Select all');
  assert.ok(step.selLead.querySelector('#gallery-clear'), 'and the × of the bar');
  step.galleryTotal = 2;
  drawSelection(step);
  assert.equal(step.selLead.querySelector('#gallery-clear'), null, '#4399: the × leaves when the top button clears');
  assert.ok(step.selLead.contains(step.selCount), 'the count stays');
  assert.equal(step.selToggle.querySelectorAll('button').length, 1);
  assert.equal(step.selToggle.querySelector('button').textContent, 'Clear selection (2)');
  assert.equal(step.selToggle.querySelector('button').dataset.act, 'clear');
  step.selToggle.querySelector('button').click();
  assert.equal(step.grid.selected.size, 0);
  const empty = makeStep([], 0);
  drawSelection(empty);
  assert.equal(empty.selToggle.querySelector('button').disabled, true, 'an empty gallery has nothing to select');
});

test('#3569, #1635: with one action besides the primary one it is a button, never a menu of one item', () => {
  const step = makeStep(['a', 'b'], 2);
  step.canEditInApp = () => false;
  drawSelection(step);
  assert.equal(step.selActions.querySelector('#gallery-more'), null);
  assert.equal(step.selActions.querySelector('#gallery-exclude').tagName, 'BUTTON');
  assert.deepEqual(rareActions(step).map((a) => a.id), ['gallery-exclude']);
  step.canEditInApp = () => true;
  step.canAnnotate = () => false;
  assert.deepEqual(rareActions(step).map((a) => a.id), ['gallery-exclude'], 'FiftyOne is then the primary action');
});

test('#4295: Keep 1 in N is offered while the selection may hold frames of a video', () => {
  const step = makeStep(['a', 'b'], 10);
  step.canEditInApp = () => false;
  assert.deepEqual(rareActions(step).map((a) => a.id), ['gallery-exclude'], 'no frame of a video selected');
  step.grid.items = () => [{ id: 'a', video: '' }, { id: 'b', video: 'v1' }];
  assert.deepEqual(rareActions(step).map((a) => a.id), ['gallery-keep-one-in', 'gallery-exclude']);
  step.grid.items = () => [{ id: 'a', video: '' }];
  assert.deepEqual(rareActions(step).map((a) => a.id), ['gallery-keep-one-in', 'gallery-exclude'], 'b is on a page not read');
});

test('clearing empties the selection and focuses the title of the grid', () => {
  const step = makeStep(['a'], 1);
  clearSelection(step);
  assert.equal(step.grid.selected.size, 0);
  assert.equal(document.activeElement, step.gridTitle);
});

test('refreshDataSteps reads Curation (and its map) again only when it is mounted', () => {
  const seen = [];
  const panel = (name, mounted) => ({ mounted, refresh: () => seen.push(name) });
  refreshDataSteps({ ctx: { panels: { curation: panel('curation', false) } } });
  refreshDataSteps({ ctx: { panels: {} } });
  assert.deepEqual(seen, []);
  refreshDataSteps({ ctx: { panels: { curation: panel('curation', true) } } });
  assert.deepEqual(seen, ['curation']);
});

test('#1678: the selection opens in the annotator (a link with those images), and FiftyOne is the secondary action', () => {
  const step = makeStep(['a', 'b', 'c'], 10);
  drawSelection(step);
  const link = step.selActions.querySelector('#gallery-annotate');
  assert.equal(link.getAttribute('href'), '/projects/3/annotate?ids=a%2Cb%2Cc&from=images%2Fgallery', '"Back" returns to the gallery');
  assert.ok(link.classList.contains('primary'));
  step.selActions.querySelector('#gallery-more').click();
  assert.ok(!step.selActions.querySelector('#gallery-edit').classList.contains('primary'));
  step.selActions.querySelector('#gallery-more').click();
});

test('#1678: more images than the address holds give a disabled button, and a project the annotator cannot label has none', () => {
  const many = makeStep(Array.from({ length: 201 }, (_, i) => `i${i}`), 300);
  drawSelection(many);
  assert.equal(many.selActions.querySelector('#gallery-annotate').getAttribute('aria-disabled'), 'true');
  const none = makeStep(['a'], 5);
  none.canAnnotate = () => false;
  drawSelection(none);
  assert.equal(none.selActions.querySelector('#gallery-annotate'), null);
  assert.ok(none.selActions.querySelector('#gallery-edit').classList.contains('primary'));
});

test('#4119: the bar starts with the × that clears the selection and has Tags and Delete N images', () => {
  setMessages({ 'cur.clear_selection': 'Clear selection', 'tags.button': 'Tags', 'gal.delete_n_other': 'Delete {n} images' }, 'en');
  const step = makeStep(['a', 'b'], 10);
  drawSelection(step);
  const clear = step.selLead.querySelector('#gallery-clear');
  assert.equal(clear.getAttribute('aria-label'), 'Clear selection');
  assert.equal(step.selLead.firstElementChild, clear, 'first, before the count');
  assert.equal(step.selActions.querySelector('#gallery-tags').textContent, 'Tags');
  const del = step.selActions.querySelector('#gallery-delete');
  assert.equal(del.getAttribute('aria-label'), 'Delete 2 images', 'a trash button; its name says how many go');
  assert.equal(del.title, 'Delete 2 images');
  assert.equal(del.parentElement.lastElementChild, del, 'last of the bar');
  clear.click();
  assert.equal(step.grid.selected.size, 0);
  assert.equal(document.activeElement, step.gridTitle);
});

test('#4119: Tags opens a dialog with the tags of the selected images; a change reloads the grid and the counts once it closes', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push([String(url), JSON.parse(init.body)]);
    const answer = String(url).endsWith('/tags/of') ? { images: { a: ['night'] } } : { total: 2, changed: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try {
    setMessages({ 'tags.dialog_title_other': 'Tags of {n} images', 'tags.count': '{n} of {total}' }, 'en');
    const step = makeStep(['a', 'b'], 10);
    await openSelectionTags(step);
    const dlg = document.querySelector('dialog.tags-dialog');
    assert.equal(dlg.querySelector('h2').textContent, 'Tags of 2 images');
    assert.equal(dlg.querySelector('.tag-count').textContent, '1 of 2');
    dlg.querySelector('.tag-off').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(asked.map((a) => a[0]), ['/api/projects/3/images/tags/of', '/api/projects/3/curation/scope/untag']);
    assert.deepEqual(asked[0][1], { ids: ['a', 'b'] });
    assert.equal(step.refreshed, undefined, 'not while the dialog is open');
    dlg.close();
    assert.equal(step.refreshed, 1, '#4531: the grid reads the same page again and keeps the selection it still shows');
    assert.equal(step.reloaded, undefined, 'never back to the first page');
    assert.equal(step.counted, 1);
    assert.equal(document.querySelector('dialog'), null);
  } finally { globalThis.fetch = real; }
});

test('#4119: a dialog closed without a change reads nothing again, and the tags offered are the ones the grid counted', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ images: {} }) });
  try {
    const step = makeStep(['a'], 1);
    step.facets = { tags: { night: 2, dusk: 1 } };
    assert.deepEqual(knownTags(step), ['dusk', 'night']);
    assert.deepEqual(knownTags(makeStep(['a'], 1)), []);
    await openSelectionTags(step);
    document.querySelector('dialog').close();
    assert.equal(step.refreshed, undefined);
  } finally { globalThis.fetch = real; }
});

test('#4119: Delete N images asks first, deletes them for good and reads the grid and the counts again', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url).split('/api')[1]);
    const answer = String(url).endsWith('/delete-impact') ? { versions: [] } : { deleted: JSON.parse(init.body).ids.length };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  try {
    const step = makeStep(['a', 'b'], 5);
    drawSelection(step);
    step.selActions.querySelector('#gallery-delete').click();
    while (!document.querySelector('dialog')) await settle();
    assert.deepEqual(asked, ['/projects/3/images/delete-impact'], 'nothing is deleted before the question');
    document.querySelector('dialog form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    while (step.refreshed === undefined) await settle();
    assert.deepEqual(asked, ['/projects/3/images/delete-impact', '/projects/3/images/delete']);
    assert.equal(step.reloaded, undefined, '#4531: the grid stays on its page');
    assert.equal(step.counted, 1);
  } finally { globalThis.fetch = real; }
});

test('#4178: Export N selected sits before Delete and opens the export dialog', () => {
  setMessages({ 'gal.export_n_other': 'Export {n} selected', 'gal.export_go': 'Export' }, 'en');
  const step = makeStep(['a', 'b'], 10);
  step.ctx.project = { id: 3, task: 'detection', capabilities: { export_formats: ['yolo', 'coco'] } };
  drawSelection(step);
  const exportBtn = step.selActions.querySelector('#gallery-export');
  assert.equal(exportBtn.textContent, 'Export', 'the word alone keeps the bar on one line (#4339)');
  assert.equal(exportBtn.title, 'Export 2 selected');
  assert.equal(exportBtn.nextElementSibling.id, 'gallery-delete');
  exportBtn.click();
  assert.ok(document.querySelector('.sel-export-dialog'));
  document.querySelector('.sel-export-dialog').close();
});

test('#4426: Esc clears the selection from anywhere on the page, but not in a text field, with a dialog or menu open, or once the grid took it', () => {
  const step = makeStep(['a', 'b'], 2);
  step.grid.node = document.createElement('div');
  const field = document.createElement('input');
  const outside = document.createElement('button');
  document.body.append(step.grid.node, field, outside);
  clearOnPageEscape(step);
  const press = (target, opts = {}) => {
    const e = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...opts });
    target.dispatchEvent(e);
    return e;
  };
  press(field);
  assert.equal(step.grid.selected.size, 2, 'typing in a field keeps the selection');
  const menu = document.createElement('button');
  menu.setAttribute('aria-haspopup', 'menu');
  menu.setAttribute('aria-expanded', 'true');
  document.body.append(menu);
  press(outside);
  assert.equal(step.grid.selected.size, 2, 'an open menu takes Esc first');
  menu.remove();
  const dialog = document.createElement('dialog');
  dialog.setAttribute('open', '');
  document.body.append(dialog);
  press(outside);
  assert.equal(step.grid.selected.size, 2, 'an open dialog takes Esc first');
  dialog.remove();
  const taken = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  taken.preventDefault();
  outside.dispatchEvent(taken);
  assert.equal(step.grid.selected.size, 2, 'a key already handled is left alone');
  const e = press(outside);
  assert.equal(step.grid.selected.size, 0);
  assert.equal(e.defaultPrevented, true);
  step.grid.selected = new Set(['a']);
  step.grid.node.remove();
  press(outside);
  assert.equal(step.grid.selected.size, 1, 'a gallery that left the page no longer listens');
});

test('#4532: a tag renamed while the Tags filter uses it follows in the filter; other changes leave the filter', () => {
  let f = { tags: ['a', 'b'], classes: [] };
  const renamed = [];
  const step = { side: { state: () => f, restore: (next) => { f = next; } }, saved: { renameTag: (from, to) => renamed.push([from, to]) } };
  followRename(step, { kind: 'rename', name: 'a', to: 'b' });
  assert.deepEqual(f.tags, ['b']);
  assert.deepEqual(renamed, [['a', 'b']], '#4585: the saved filters follow too');
  followRename(step, { kind: 'rename', name: 'zz', to: 'c' });
  followRename(step, { kind: 'remove', name: 'b' });
  assert.deepEqual(f.tags, ['b']);
});

test('#4465: one listener on the page serves the gallery however often it is shown, and it goes with the gallery', () => {
  const added = new Set();
  const removed = [];
  const { addEventListener: add, removeEventListener: remove } = document;
  document.addEventListener = (type, fn) => { if (type === 'keydown') added.add(fn); add.call(document, type, fn); };
  document.removeEventListener = (type, fn) => { if (type === 'keydown') removed.push(fn); remove.call(document, type, fn); };
  try {
    const steps = [];
    for (let i = 0; i < 3; i += 1) {
      steps.at(-1)?.grid.node.remove();
      const step = makeStep(['a'], 1);
      step.grid.node = document.createElement('div');
      document.body.append(step.grid.node);
      steps.push(step);
      clearOnPageEscape(step);
    }
    assert.equal(added.size, 1);
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.deepEqual(steps.map((s) => s.grid.selected.size), [1, 1, 0], 'only the gallery on the page clears');
    steps.at(-1).grid.node.remove();
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'x', bubbles: true }));
    assert.deepEqual(removed, [...added], 'no gallery left: the listener goes');
  } finally {
    Object.assign(document, { addEventListener: add, removeEventListener: remove });
  }
});
