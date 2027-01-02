import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { selectAll } = await import('../../../../src/activelabel/web/static/js/shell/select_toggle.js');
const { lineText, partsText, readParts, scopeLabel, selectSuggested, selectionLine, suggestedIds } = await import('../../../../src/activelabel/web/static/js/cv/explore/selection_line.js');

setMessages({
  'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.group_unknown': 'Group',
  'sel.scope': 'Scope: {scope}.', 'sel.everything': 'every image', 'sel.none': 'Nothing selected.',
  'sel.from.grid_one': 'Selection: {n} image picked on the grid.', 'sel.from.grid_other': 'Selection: {n} images picked on the grid.',
  'sel.from.all_other': 'Selection: {n} images, all of this filter.', 'sel.from.suggested_other': 'Selection: {n} images suggested by the analysis.',
  'sel.from.task_one': 'Selection: {n} image kept when the task changed.', 'sel.from.task_other': 'Selection: {n} images kept when the task changed.',
  'maptask.dropped_one': '{n} image outside the task left the selection.', 'maptask.dropped_other': '{n} images outside the task left the selection.',
  'sel.on_map_one': 'Selected on the map: {n} image.', 'sel.on_map_other': 'Selected on the map: {n} images.',
  'cur.suggested_n_other': '{n} suggested.', 'cur.suggested_none': 'None suggested.',
  'sel.shown_one': 'Selection: {name} ({n} image).', 'sel.shown_other': 'Selection: {name} ({n} images).',
  'sel.part_annotated_one': '{n} annotated', 'sel.part_annotated_other': '{n} annotated',
  'sel.part_unannotated_one': '{n} not annotated', 'sel.part_unannotated_other': '{n} not annotated',
  'sel.part_pre_one': '{n} pre-annotated', 'sel.part_pre_other': '{n} pre-annotated',
  'sel.part_classes_one': '{n} class', 'sel.part_classes_other': '{n} classes',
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

test('#1739, #3975: the images picked on the map with the Box or the Lasso are named on the line until some are ticked on the grid', () => {
  const line = selectionLine({ scope: () => 'every image' });
  line.map(20);
  assert.equal(line.node.textContent, 'Scope: every image. Selected on the map: 20 images.');
  line.selected(2);
  assert.equal(line.node.textContent, 'Scope: every image. Selection: 2 images picked on the grid.');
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
    const asked = [];
    globalThis.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ kinds: { blurry: ['a'] } }) }; };
    await selectSuggested(1, grid, line, '?task=2&issue=blurry');
    assert.match(asked[0], /\/projects\/1\/curation\/suggested\?task=2&issue=blurry$/, '#4115: only the suggestions of what the grid shows');
  } finally { globalThis.fetch = real; }
  assert.deepEqual(suggestedIds({ kinds: { blurry: ['x', 'y'], near_duplicate: ['y'] } }), ['x', 'y']);
  assert.deepEqual(suggestedIds(null), []);
});

test('#3977: the tile the grid shows is the selection offered; with images ticked it joins the scope', () => {
  const shown = { name: 'Blurry', n: 4 };
  assert.equal(lineText({ scope: 'every image', n: 0, source: 'grid', dropped: 0, shown }), 'Scope: every image. Selection: Blurry (4 images).');
  assert.equal(lineText({ scope: 'every image', n: 2, source: 'grid', dropped: 0, shown, parts: '1 annotated, 1 not annotated; 1 class' }),
    'Scope: Blurry. Selection: 2 images picked on the grid. 1 annotated, 1 not annotated; 1 class.');
  assert.equal(lineText({ scope: 'Task 2', n: 1, source: 'grid', dropped: 0, shown }), 'Scope: Task 2 · Blurry. Selection: 1 image picked on the grid.');
});

test('#3977: what a selection holds leaves out the parts at zero', () => {
  assert.equal(partsText({ size: 11, annotated: 4 / 11, preannotated: 1, mix: { classes: [{ name: 'a' }], others: { count: 1 } } }),
    '4 annotated, 6 not annotated, 1 pre-annotated; 2 classes');
  assert.equal(partsText({ size: 3, annotated: 0, preannotated: 0, mix: { classes: [], others: { count: 0 } } }), '3 not annotated');
  assert.equal(partsText({ size: 1, annotated: 1, values: [] }), '1 annotated', 'a regression project has no classes');
  assert.equal(partsText(null), '');
  assert.equal(partsText({ size: 0 }), '');
});

test('#3977: the composition is read once per selection and an answer for an older one is dropped', async () => {
  const line = selectionLine({ scope: () => 'every image' });
  line.selected(2);
  const real = globalThis.fetch;
  const asked = [];
  const answer = () => ({ size: 2, annotated: 0.5, preannotated: 0, mix: { classes: [{ name: 'a' }], others: { count: 0 } } });
  globalThis.fetch = async (url, init) => { asked.push([url, JSON.parse(init.body)]); return { ok: true, status: 200, text: async () => JSON.stringify(answer()) }; };
  const o = { projectId: 3, line, last: '' };
  try {
    await readParts(o, ['a', 'b'], 2);
    assert.equal(line.node.textContent, 'Scope: every image. Selection: 2 images picked on the grid. 1 annotated, 1 not annotated; 1 class.');
    await readParts(o, ['a', 'b'], 2);
    assert.equal(asked.length, 1, 'the same selection is not read again');
    assert.match(asked[0][0], /\/projects\/3\/curation\/selection\/summary$/);
    assert.deepEqual(asked[0][1], { ids: ['a', 'b'], task: 2 });
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
    line.selected(1);
    await readParts(o, ['a'], 2);
    assert.equal(line.node.textContent, 'Scope: every image. Selection: 1 image picked on the grid.', 'without an answer the line keeps its counts');
    await readParts(o, [], 2);
    assert.equal(o.last, '2|', 'nothing selected: nothing is read');
  } finally { globalThis.fetch = real; }
});

test('#4574: the summary read is handed over for the counts of the buttons, null while it is read', async () => {
  const line = selectionLine({ scope: () => 'every image' });
  const real = globalThis.fetch;
  const got = [];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ size: 2, to_keep: 1 }) });
  const o = { projectId: 3, line, last: '', onData: (data) => got.push(data && data.to_keep) };
  try {
    await readParts(o, ['a', 'b'], null);
    assert.deepEqual(got, [null, 1]);
    await readParts(o, [], null);
    assert.deepEqual(got, [null, 1, null], 'nothing selected: no count');
  } finally { globalThis.fetch = real; }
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
