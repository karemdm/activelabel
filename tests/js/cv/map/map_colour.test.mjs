import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TASKS, projectOf } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { ANNOTATED, QUIET, colourControl, isClustersKey, legendBox, legendOf, marksOf, modesFor, paintOf, readClusters, readMode, rememberClusters, rememberMode } = await import('../../../../src/activelabel/web/static/js/cv/map/map_colour.js');

setMessages({
  'sim.colour_by': 'Colour by', 'sim.colour.cluster': 'Cluster', 'sim.colour.annotated': 'Annotated × not', 'sim.colour.class': 'Class', 'sim.show_clusters': 'Show clusters',
  'sim.legend': 'Legend', 'sim.legend.annotated': 'Annotated', 'sim.legend.not_annotated': 'Not annotated', 'sim.legend.no_class': 'No class',
}, 'en');

const PROJECT = { classes: ['cat', 'dog', 'bird'], class_colors: { cat: '#aabbcc', dog: 'cat-5' } };
const POINTS = { ids: ['a', 'b', 'c', 'd'] };
const MARKS = marksOf({ classes: ['cat', 'dog'], codes: [2, 3, 3, 0] }, POINTS.ids);

test('a regression project has no class mode; the mode and the outline switch are kept for each project', () => {
  assert.deepEqual(modesFor(projectOf('detection')), ['cluster', 'annotated', 'class']);
  assert.deepEqual(modesFor(projectOf('regression')), ['cluster', 'annotated']);
  localStorage.clear();
  assert.equal(readMode(1, projectOf('detection')), 'cluster');
  rememberMode(1, 'class');
  assert.equal(readMode(1, projectOf('detection')), 'class');
  assert.equal(readMode(2, projectOf('detection')), 'cluster');   // another project
  assert.equal(readMode(1, projectOf('regression')), 'cluster');   // a mode the project does not have
  assert.equal(readClusters(1), true);
  rememberClusters(1, false);
  assert.equal(readClusters(1), false);
  assert.equal(readClusters(2), true);
});

test('#3988: with the clusters hidden the dots are not colored by cluster, and C shows or hides them', () => {
  assert.deepEqual(modesFor(projectOf('detection'), false), ['annotated', 'class']);
  assert.deepEqual(modesFor(projectOf('regression'), false), ['annotated']);
  localStorage.clear();
  rememberClusters(3, false);
  assert.equal(readMode(3, projectOf('detection')), 'annotated');   // nothing kept: the first mode the map offers
  rememberMode(3, 'cluster');
  assert.equal(readMode(3, projectOf('detection')), 'annotated');   // the cluster mode waits for the clusters
  rememberClusters(3, true);
  assert.equal(readMode(3, projectOf('detection')), 'cluster');
  assert.equal(isClustersKey(new window.KeyboardEvent('keydown', { key: 'c' })), true);
  assert.equal(isClustersKey(new window.KeyboardEvent('keydown', { key: 'C' })), true);
  assert.equal(isClustersKey(new window.KeyboardEvent('keydown', { key: 'c', ctrlKey: true })), false);   // Ctrl+C copies
  assert.equal(isClustersKey(new window.KeyboardEvent('keydown', { key: 'v' })), false);
});

test('annotated: the three annotated dots stand out, the rest are quiet', () => {
  const { colour, quiet } = paintOf('annotated', POINTS, MARKS, PROJECT);
  assert.deepEqual(colour, [ANNOTATED, ANNOTATED, ANNOTATED, QUIET]);
  assert.equal(quiet, QUIET);
  assert.deepEqual(paintOf('annotated', POINTS, null, PROJECT).colour, [QUIET, QUIET, QUIET, QUIET]);   // marks still being read
});

test('class: a dot has the colour the project gave its class (the dark variant), no class is quiet; clusters need none', () => {
  const { colour } = paintOf('class', POINTS, MARKS, PROJECT);
  assert.deepEqual(colour, ['#aabbcc', 'var(--cat-5-dark)', 'var(--cat-5-dark)', QUIET]);
  assert.deepEqual(paintOf('cluster', POINTS, MARKS, PROJECT), { colour: null, quiet: null });
});

test('the legend lists what the map shows: two colours, or the classes in use and "No class"', () => {
  assert.deepEqual(legendOf('annotated', MARKS, PROJECT).map((e) => e.label), ['Annotated', 'Not annotated']);
  assert.deepEqual(legendOf('class', MARKS, PROJECT).map((e) => [e.label, e.colour]), [['cat', '#aabbcc'], ['dog', 'var(--cat-5-dark)'], ['No class', QUIET]]);
  assert.deepEqual(legendOf('cluster', MARKS, PROJECT), []);
  const many = { classes: Array.from({ length: 13 }, (_, i) => `c${i}`) };
  const all = marksOf({ classes: ['c12'], codes: [2] }, ['x']);
  assert.equal(legendOf('class', all, many)[0].dashed, true);   // the 13th class is dashed
  const box = legendBox(legendOf('class', MARKS, PROJECT));
  assert.equal(box.hidden, false);
  assert.equal(box.querySelectorAll('li').length, 3);
  assert.equal(legendBox([]).hidden, true);
});

test('the controls offer the modes and tell what was chosen', () => {
  const seen = [];
  const node = colourControl({ mode: 'annotated', modes: ['cluster', 'annotated', 'class'], clusters: true, onMode: (m) => seen.push(m), onClusters: (on) => seen.push(on) });
  document.body.replaceChildren(node);
  const select = /** @type {HTMLSelectElement} */ (node.querySelector('#sim-colour-by'));
  assert.deepEqual([...select.options].map((o) => o.textContent), ['Cluster', 'Annotated × not', 'Class']);
  assert.equal(select.value, 'annotated');
  assert.equal(node.querySelector('label span').textContent, 'Colour by');
  select.value = 'class';
  select.dispatchEvent(new window.Event('change'));
  const box = /** @type {HTMLInputElement} */ (node.querySelector('#sim-show-clusters'));
  assert.equal(box.checked, true);
  assert.equal(box.getAttribute('aria-keyshortcuts'), 'C');   // #3988
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.deepEqual(seen, ['class', false]);
});

test('#1743: the marks are a number per point: 0 not annotated, 1 annotated without a class, 2 + k the class k', () => {
  const marks = marksOf({ classes: ['cat'], codes: [1, 2, 0] }, ['a', 'b', 'c']);
  assert.deepEqual([...marks.annotated], ['a', 'b']);
  assert.deepEqual([...marks.byClass], [['b', 'cat']]);
  assert.equal(marksOf(null, ['a']).annotated.size, 0);
  assert.equal(marksOf({ classes: [], codes: [1] }, ['a', 'b']).annotated.size, 1);   // a point the codes do not reach is not annotated
});

test('#1915: for the 5 tasks only the one whose classes are targets has no class mode', () => {
  for (const task of TASKS) assert.equal(modesFor(projectOf(task)).includes('class'), task !== 'regression', task);
});
