import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/projects/3' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, KeyboardEvent: window.KeyboardEvent, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close() {
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { filterOf, nothingFilters, renameTagIn, sameFilter, savedFilters } = await import('../../../../src/activelabel/web/static/js/cv/images/saved_filters.js');

setMessages({
  'views.button': 'Saved filters', 'views.applied': 'Saved filter: {name}', 'views.empty': 'No saved filters yet.', 'views.save': 'Save these filters',
  'views.save_hint': 'Pick a filter first.', 'views.save_same': 'These filters are already saved as "{name}".', 'views.deleted': 'Saved filter deleted: {name}.', 'views.saved': 'Filters saved: {name}.',
  'views.rename': 'Rename the saved filter {name}', 'views.delete': 'Delete the saved filter {name}', 'bulk.undo': 'Undo',
  'error.view_not_found': 'This saved filter no longer exists.', 'error.view_name_taken': 'A saved filter named "{name}" already exists.',
}, 'en');
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const NONE = { annotated: [], issue: false, flagged: false, classes: [], tags: [], size: [], objects: null, scope: 'all', name: '' };
const NIGHT = { id: 'v001', name: 'Night', filter: { ...NONE, tags: ['night'] } };

/** Answers the requests from `routes` ("METHOD path" -> [status, body]), keeping what was asked. */
function serve(routes) {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url), 'http://localhost').pathname;
    asked.push([init.method, path, init.body ? JSON.parse(init.body) : null]);
    const [status, body] = routes[`${init.method} ${path}`] || [200, {}];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  return asked;
}

/** A gallery whose filters `apply` replaces. */
function gallery(start = NONE) {
  const g = { f: { ...start }, applied: 0 };
  g.chip = savedFilters({ projectId: 3, filters: () => g.f, apply: (f) => { g.f = f; g.applied += 1; } });
  document.querySelectorAll(".saved-filters").forEach((n) => n.remove());   // the toasts stay where they are drawn
  document.body.append(g.chip.node);
  return g;
}

test('#3993: a saved filter keeps the groups of the side filters, compares them in any order and knows when nothing filters', () => {
  const f = { ...NONE, classes: ['b', 'a'], scope: 2 };
  assert.deepEqual(Object.keys(filterOf(f)), ['annotated', 'issue', 'flagged', 'classes', 'tags', 'size', 'objects', 'name', 'split'], 'the cluster of the map is not kept');
  assert.ok(sameFilter(f, { ...NONE, classes: ['a', 'b'] }));
  assert.ok(!sameFilter(f, { ...NONE, classes: ['a'] }));
  assert.ok(sameFilter({ ...NONE, name: ' cat ' }, { ...NONE, name: 'cat' }), 'spaces around the name do not count');
  assert.ok(nothingFilters(NONE));
  assert.ok(!nothingFilters({ ...NONE, issue: true }));
  assert.ok(!nothingFilters({ ...NONE, flagged: true }), 'the images flagged for review (#4078)');
  assert.ok(sameFilter({ ...NONE, flagged: undefined }, NONE), 'a filter saved before #4078 has no flagged');
});

test('#3993: the address names a saved filter: it is applied once the list is read, the chip says its name and a change leaves it', async () => {
  window.history.replaceState(null, '', '/projects/3?view=v001#images');
  serve({ 'GET /api/projects/3/views': [200, { views: [NIGHT] }] });
  const g = gallery();
  g.chip.sync();   // the grid answered before the list: the saved filter of the address stays
  assert.equal(window.location.search, '?view=v001');
  await g.chip.load();
  assert.equal(g.applied, 1);
  assert.deepEqual(g.f.tags, ['night']);
  assert.equal(g.f.scope, 'all', 'what a saved filter does not keep stays');
  const button = document.getElementById('gallery-views');
  assert.equal(button.textContent, 'Saved filter: Night');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(window.location.search, '?view=v001');
  assert.equal(window.location.hash, '#images');
  g.f = { ...g.f, classes: ['cat'] };
  g.chip.sync();
  assert.equal(button.textContent, 'Saved filters');
  assert.equal(window.location.search, '', 'the address no longer names it');
});

test('#4379: a reload whose address already has the filters of the saved filter does not read the grid again', async () => {
  window.history.replaceState(null, '', '/projects/3?view=v001&page=4#images');
  serve({ 'GET /api/projects/3/views': [200, { views: [NIGHT] }] });
  const g = gallery({ ...NONE, tags: ['night'] });
  await g.chip.load();
  assert.equal(g.applied, 0, 'the filters are already its own: no reload, so the page and the selection stay');
  assert.equal(document.getElementById('gallery-views').textContent, 'Saved filter: Night');
  assert.equal(window.location.search, '?view=v001&page=4');
});

test('#3993: a saved filter the address names that is gone is said, and the gallery stays as it is', async () => {
  window.history.replaceState(null, '', '/projects/3?view=v009');
  serve({ 'GET /api/projects/3/views': [200, { views: [NIGHT] }] });
  const g = gallery();
  await g.chip.load();
  assert.equal(g.applied, 0);
  assert.match(document.body.textContent, /no longer exists/);
  assert.equal(window.location.search, '');
});

test('#3993: the panel lists the saved filters; one is applied with a click; Save is off while nothing filters', async () => {
  window.history.replaceState(null, '', '/projects/3');
  serve({ 'GET /api/projects/3/views': [200, { views: [NIGHT] }] });
  const g = gallery();
  await g.chip.load();
  const button = document.getElementById('gallery-views');
  button.click();
  const panel = document.getElementById('gallery-views-panel');
  assert.equal(panel.hidden, false);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(document.getElementById('gallery-views-save').disabled, true);
  assert.match(panel.textContent, /Pick a filter first/);
  panel.querySelector('.saved-filters-apply').click();
  assert.equal(panel.hidden, true);
  assert.deepEqual(g.f.tags, ['night']);
  await tick();   // the filters put, the chip follows them
  g.chip.sync();
  assert.equal(window.location.search, '?view=v001');
  button.click();
  panel.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(panel.hidden, true, 'Esc closes the panel');
  assert.equal(document.activeElement, button);
});

test('#3993: Save these filters asks a name, saves the filters and applies the new saved filter; a refusal is said in the dialog', async () => {
  window.history.replaceState(null, '', '/projects/3');
  const asked = serve({ 'GET /api/projects/3/views': [200, { views: [] }], 'POST /api/projects/3/views': [409, { detail: 'taken', code: 'view_name_taken', params: { name: 'Night' } }] });
  const g = gallery({ ...NONE, tags: ['night'] });
  await g.chip.load();
  document.getElementById('gallery-views').click();
  assert.match(document.getElementById('gallery-views-panel').textContent, /No saved filters yet/);
  document.getElementById('gallery-views-save').click();
  const input = document.getElementById('gallery-view-name');
  input.value = 'Night';
  input.form.requestSubmit();
  await tick();
  assert.match(document.querySelector('dialog .field-error').textContent, /already exists/);
  serve({ 'GET /api/projects/3/views': [200, { views: [NIGHT] }], 'POST /api/projects/3/views': [200, NIGHT] });
  input.form.requestSubmit();
  await tick();
  assert.equal(document.querySelector('dialog'), null);
  assert.deepEqual(asked[1][2], { name: 'Night', filter: filterOf({ ...NONE, tags: ['night'] }) });
  assert.equal(document.getElementById('gallery-views').textContent, 'Saved filter: Night');
  assert.equal(window.location.search, '?view=v001');
});

test('#3993: Delete takes a saved filter away at once; Undo saves it again', async () => {
  window.history.replaceState(null, '', '/projects/3');
  serve({ 'GET /api/projects/3/views': [200, { views: [NIGHT] }] });
  const g = gallery();
  await g.chip.load();
  document.getElementById('gallery-views').click();
  const asked = serve({ 'GET /api/projects/3/views': [200, { views: [] }], 'DELETE /api/projects/3/views/v001': [200, { ok: true }] });
  document.querySelector('.saved-filters-row [aria-label="Delete the saved filter Night"]').click();
  await tick();
  assert.deepEqual(asked.map((a) => `${a[0]} ${a[1]}`), ['DELETE /api/projects/3/views/v001', 'GET /api/projects/3/views']);
  const undo = document.querySelector('[data-act="undo-view"]');
  assert.ok(undo, 'the toast offers Undo');
  undo.click();
  await tick();
  assert.deepEqual(asked[2], ['POST', '/api/projects/3/views', { name: 'Night', filter: filterOf(NIGHT.filter) }]);
});

test('#4394: a saved filter keeps the part of a dataset version; one saved before the parts has none', async () => {
  window.history.replaceState(null, '', '/projects/3?view=v002');
  const TRAIN = { id: 'v002', name: 'Train', filter: { ...NONE, split: '3:train' } };
  serve({ 'GET /api/projects/3/views': [200, { views: [TRAIN] }] });
  assert.ok(!sameFilter({ ...NONE, split: '3:train' }, NONE));
  assert.ok(!nothingFilters({ ...NONE, split: '3:train' }), 'a part alone is something to save');
  assert.ok(sameFilter(NONE, { ...NONE, split: undefined }));
  assert.equal(filterOf(NONE).split, null);
  const g = gallery();
  await g.chip.load();
  assert.equal(g.applied, 1);
  assert.equal(g.f.split, '3:train', 'the part reaches the gallery');
  g.f = { ...g.f, split: null };
  g.chip.sync();
  assert.equal(document.getElementById('gallery-views').textContent, 'Saved filters', 'taking the part away leaves the saved filter');
});

test('#4585: a tag renamed in the saved filters keeps the one applied and its address', async () => {
  window.history.replaceState(null, '', '/projects/3?view=v001');
  serve({ 'GET /api/projects/3/views': [200, { views: [structuredClone(NIGHT)] }] });
  const g = gallery({ ...NONE, tags: ['night'] });
  await g.chip.load();
  g.chip.renameTag('night', 'dark');
  g.f = { ...g.f, tags: ['dark'] };   // the gallery follows the rename too (followRename)
  g.chip.sync();
  assert.equal(document.getElementById('gallery-views').textContent, 'Saved filter: Night');
  assert.equal(window.location.search, '?view=v001');
  const views = [{ filter: { tags: ['a', 'b'] } }, { filter: { tags: ['c'] } }];
  renameTagIn(views, 'a', 'b');
  assert.deepEqual(views.map((v) => v.filter.tags), [['b'], ['c']], 'joined with the new name, as the server does');
});

test('#4586: the values that no longer exist leave the saved filter for good; it stays the one applied', async () => {
  window.history.replaceState(null, '', '/projects/3');
  const stale = { id: 'v001', name: 'Night', filter: { ...NONE, classes: ['cat', 'gone'], split: '9:train' } };
  const asked = serve({ 'GET /api/projects/3/views': [200, { views: [stale] }] });
  const g = { f: { ...NONE } };
  g.chip = savedFilters({ projectId: 3, filters: () => g.f, apply: async (f) => { g.f = { ...f, classes: ['cat'], split: null }; return g.f; } });
  document.querySelectorAll('.saved-filters').forEach((n) => n.remove());
  document.body.append(g.chip.node);
  await g.chip.load();
  document.getElementById('gallery-views').click();
  document.querySelector('.saved-filters-apply').click();
  await tick();
  const patch = asked.find(([method]) => method === 'PATCH');
  assert.deepEqual(patch.slice(0, 2), ['PATCH', '/api/projects/3/views/v001']);
  assert.deepEqual([patch[2].filter.classes, patch[2].filter.split], [['cat'], null]);
  g.chip.sync();
  assert.equal(document.getElementById('gallery-views').textContent, 'Saved filter: Night');
  assert.equal(window.location.search, '?view=v001');
});

test('#4596: Save these filters is off while the filters are those of the saved filter applied; the notice names it', async () => {
  window.history.replaceState(null, '', '/projects/3?view=v001');
  serve({ 'GET /api/projects/3/views': [200, { views: [NIGHT] }] });
  const g = gallery({ ...NIGHT.filter });
  await g.chip.load();
  document.getElementById('gallery-views').click();
  assert.equal(document.getElementById('gallery-views-save').disabled, true);
  assert.match(document.getElementById('gallery-views-panel').textContent, /already saved as "Night"/);
  document.getElementById('gallery-views').click();
  g.f = { ...g.f, classes: ['cat'] };
  g.chip.sync();
  document.getElementById('gallery-views').click();
  assert.equal(document.getElementById('gallery-views-save').disabled, false, 'a change of filter can be saved');
  document.getElementById('gallery-views').click();
});
