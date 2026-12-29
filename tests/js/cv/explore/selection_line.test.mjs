import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { lineText, scopeLabel, selectAll, selectSuggested, selectToggle, selectionLine, suggestedIds } = await import('../../../../src/activelabel/web/static/js/cv/explore/selection_line.js');

setMessages({
  'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.group_unknown': 'Group',
  'sel.scope': 'Scope: {scope}.', 'sel.everything': 'every image', 'sel.none': 'Nothing selected.',
  'sel.from.grid_one': 'Selection: {n} image picked on the grid.', 'sel.from.grid_other': 'Selection: {n} images picked on the grid.',
  'sel.from.all_other': 'Selection: {n} images, all of this filter.', 'sel.from.suggested_other': 'Selection: {n} images suggested by the analysis.',
  'sel.from.task_one': 'Selection: {n} image kept when the task changed.', 'sel.from.task_other': 'Selection: {n} images kept when the task changed.',
  'maptask.dropped_one': '{n} image outside the task left the selection.', 'maptask.dropped_other': '{n} images outside the task left the selection.',
  'sel.on_map_one': 'Selected on the map: {n} image.', 'sel.on_map_other': 'Selected on the map: {n} images.',
  'cur.suggested_n_other': '{n} suggested.', 'cur.suggested_none': 'None suggested.',
}, 'en');

const INFO = { total: 9, clusters: [{ group: 0, size: 5 }], noise: 4, drawn: [{ id: 'g', name: 'Night', color_index: 0, size: 2, status: 'ok' }] };

test('the scope names the task and the cluster or drawn group', () => {
  assert.equal(scopeLabel('', 'all', INFO), 'every image');
  assert.equal(scopeLabel('Task 2', 'all', INFO), 'Task 2');
  assert.equal(scopeLabel('Task 2', 'cluster:0', INFO), 'Task 2 · Cluster 1');
  assert.equal(scopeLabel('', 'group:g', INFO), 'Night');
  assert.equal(scopeLabel('', 'all', INFO, 'Border a × b'), 'Border a × b');   // #1740
});

test('the line says what is selected and where it came from, in singular or plural', () => {
  assert.equal(lineText({ scope: 'Cluster 1', n: 0, source: 'grid', dropped: 0 }), 'Scope: Cluster 1. Nothing selected.');
  assert.equal(lineText({ scope: 'Cluster 1', n: 1, source: 'grid', dropped: 0 }), 'Scope: Cluster 1. Selection: 1 image picked on the grid.');
  assert.equal(lineText({ scope: 'Task 2', n: 3, source: 'task', dropped: 1 }),
    'Scope: Task 2. Selection: 3 images kept when the task changed. 1 image outside the task left the selection.');
});

test('a selection keeps its source until the next one is picked on the grid', () => {
  const line = selectionLine({ scope: () => 'Task 2' });
  line.from('task', 2);
  line.selected(1);
  assert.equal(line.node.textContent, 'Scope: Task 2. Selection: 1 image kept when the task changed. 2 images outside the task left the selection.');
  line.selected(2);
  assert.equal(line.node.textContent, 'Scope: Task 2. Selection: 2 images picked on the grid.');
  assert.equal(line.node.getAttribute('role'), 'status');
});

test('#1739: the images picked on the map with the Box or the Lasso are named on the line', () => {
  const line = selectionLine({ scope: () => 'every image' });
  line.map(20);
  assert.equal(line.node.textContent, 'Scope: every image. Selected on the map: 20 images.');
  line.selected(2);
  assert.equal(line.node.textContent, 'Scope: every image. Selection: 2 images picked on the grid. Selected on the map: 20 images.');
  line.selected(0);
  line.map(0);
  assert.equal(line.node.textContent, 'Scope: every image. Nothing selected.');
});

test('#1741: the line follows what the grid shows when it is read again', () => {
  let scope = 'every image';
  const line = selectionLine({ scope: () => scope });
  line.selected(0);
  scope = 'Best images for “a dog”';
  line.draw();
  assert.equal(line.node.textContent, 'Scope: Best images for “a dog”. Nothing selected.');
});

test('selecting every image of the filter or the suggested ones names the source', async () => {
  const line = selectionLine({ scope: () => 'every image' });
  const grid = { allIds: async () => ['a', 'b'], setSelected: (ids) => line.selected(ids.length) };
  await selectAll(grid, line);
  assert.equal(line.node.textContent, 'Scope: every image. Selection: 2 images, all of this filter.');
  await selectAll({ ...grid, allIds: async () => null }, line);   // the filter changed meanwhile: nothing happens
  assert.match(line.node.textContent, /all of this filter/);
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ kinds: { blurry: ['a', 'b'], near_duplicate: ['c'] } }) });
  try {
    await selectSuggested(1, grid, line);
    assert.equal(line.node.textContent, 'Scope: every image. Selection: 3 images suggested by the analysis.');
  } finally { globalThis.fetch = real; }
  assert.deepEqual(suggestedIds({ kinds: { blurry: ['x', 'y'], near_duplicate: ['y'] } }), ['x', 'y']);
  assert.deepEqual(suggestedIds(null), []);
});

test('#2013: the line is drawn again in the new language, with the name of the scope', () => {
  let name = 'every image';
  const line = selectionLine({ scope: () => name });
  document.body.append(line.node);
  line.selected(0);
  setMessages({ 'sel.scope': 'Escopo: {scope}.', 'sel.none': 'Nada selecionado.' }, 'pt-BR');
  name = 'todas as imagens';
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(line.node.textContent, 'Escopo: todas as imagens. Nada selecionado.');
  line.node.remove();
});

test('#3569: one button selects every image of the filter and, with a selection, clears it', async () => {
  setMessages({ 'cur.select_all_n': 'Select all ({n})', 'gal.clear_n': 'Clear selection ({n})' }, 'en');
  const froms = [];
  const grid = { selected: new Set(), allIds: async () => ['a', 'b', 'c'], setSelected: (ids) => { grid.selected = new Set(ids); } };
  const line = { from: (source) => froms.push(source) };
  const all = selectToggle(grid, line, 3);
  assert.equal(all.dataset.act, 'all');
  assert.equal(all.textContent, 'Select all (3)');
  all.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([...grid.selected], ['a', 'b', 'c']);
  assert.deepEqual(froms, ['all']);
  const clear = selectToggle(grid, line, 3);
  assert.equal(clear.dataset.act, 'clear');
  assert.equal(clear.textContent, 'Clear selection (3)');
  assert.equal(clear.getAttribute('aria-pressed'), 'true');
  clear.click();
  assert.equal(grid.selected.size, 0);
  assert.equal(selectToggle(grid, line, 0).disabled, true, 'an empty filter has nothing to select');
});
