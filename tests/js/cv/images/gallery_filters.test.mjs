import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TASKS, projectOf } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { activeChips, filterQuery, galleryFilters, noFilters, splitParts, toggled, withoutValue } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_filters.js');

setMessages({
  'scope.chip_group': 'Group {name}', 'gal.tag_chip': 'Tag: {name}',
  'gal.annotated': 'Annotated', 'gal.not_annotated': 'Not annotated', 'gal.status_no': 'Not annotated', 'gal.issue': 'With a curation issue', 'gal.flagged': 'Flagged for review', 'gal.objects_0': 'No objects',
  'gal.objects_2_3': '2 to 3 objects', 'dist.area.tiny': 'Tiny', 'gal.results_one': '{n} image', 'gal.results_other': '{n} images',
  'gal.remove': 'Remove the filter {name}', 'gal.filters': 'Filters',
  'scope.label': 'Cluster', 'scope.all': 'All', 'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'gal.clear_group': 'Clear',
  'gal.split': 'Split v{n}', 'gal.split_any': 'Every part', 'ds.fold': 'Fold {n}', 'ds.part_train': 'Train', 'ds.part_test': 'Test', 'ds.part_none': 'Outside the split',
}, 'en');

test('#863: no filter adds nothing to the query; several status values keep an image in any of them (#3671)', () => {
  assert.deepEqual(filterQuery(noFilters()), { annotated: '', issue: '', flagged: false, classes: [], tags: [], size: [], objectsMin: null, objectsMax: null, group: null, drawn: null, name: '' });
  const both = { ...noFilters(), annotated: ['yes', 'no'] };
  assert.equal(filterQuery(both).annotated, 'yes,no');
  assert.equal(filterQuery({ ...noFilters(), annotated: ['progress'] }).annotated, 'progress');
  assert.equal(filterQuery({ ...noFilters(), annotated: ['no'] }).annotated, 'no');
});

test('#863: classes and sizes are OR lists, objects per image is one range, a curation issue is "any"', () => {
  let f = toggled(noFilters(), 'classes', 'car', true);
  f = toggled(f, 'classes', 'bus', true);
  f = toggled(f, 'size', 'tiny', true);
  f = { ...f, objects: '0', issue: true };
  assert.deepEqual(filterQuery(f), { annotated: '', issue: 'any', flagged: false, classes: ['car', 'bus'], tags: [], size: ['tiny'], objectsMin: 0, objectsMax: 0, group: null, drawn: null, name: '' });
  assert.deepEqual(filterQuery({ ...noFilters(), objects: '11+' }), { annotated: '', issue: '', flagged: false, classes: [], tags: [], size: [], objectsMin: 11, objectsMax: null, group: null, drawn: null, name: '' });
  assert.deepEqual(toggled(f, 'classes', 'car', false).classes, ['bus']);
});

test('#863: one chip per value in use, and its × takes only that value away', () => {
  const f = { annotated: ['no'], issue: true, classes: ['car'], tags: ['night'], size: ['tiny'], objects: '2-3' };
  const chips = activeChips(f);
  assert.deepEqual(chips.map((c) => c.label), ['Not annotated', 'With a curation issue', 'car', 'Tag: night', 'Tiny', '2 to 3 objects']);
  assert.deepEqual(withoutValue(f, 'classes', 'car'), { ...f, classes: [] });
  assert.deepEqual(withoutValue(f, 'tags', 'night'), { ...f, tags: [] });
  assert.deepEqual(withoutValue(f, 'issue', 'any'), { ...f, issue: false });
  assert.deepEqual(withoutValue(f, 'objects', '2-3'), { ...f, objects: null });
  assert.deepEqual(activeChips(noFilters()), []);
});

test('#4078: the images flagged for review are a filter of the status, with its chip, its × and flagged in the query', () => {
  const f = { ...noFilters(), flagged: true };
  assert.equal(filterQuery(f).flagged, true);
  assert.deepEqual(activeChips(f).map((c) => [c.group, c.label]), [['flagged', 'Flagged for review']]);
  assert.deepEqual(withoutValue(f, 'flagged', 'any'), noFilters());
});

test('#863: the panel shows the counts of the server, and a click filters, chips it and asks again', () => {
  let changes = 0;
  const side = galleryFilters({ project: () => projectOf('detection'), classes: () => ['car', 'bus'], onChange: () => { changes += 1; } });
  document.body.append(side.panel, side.bar);
  side.setFacets({ annotated: { yes: 3, no: 2 }, classes: { car: 3, bus: 0 }, size: { tiny: 1, small: 2, medium: 0, large: 0 }, objects: { 0: 2, 1: 1, '2-3': 2, '4-10': 0, '11+': 0 } }, 5);
  const row = (id) => side.panel.querySelector(`#${id}`).closest('label');
  assert.equal(row('gf-class-0').querySelector('.gf-count').textContent, '3');
  const fold = side.panel.querySelector('.gf-empty');   // a class with no image waits in the fold, drawn when it opens (#1890)
  assert.equal(side.panel.querySelector('#gf-class-1'), null);
  fold.open = true;
  fold.dispatchEvent(new window.Event('toggle'));
  assert.ok(row('gf-class-1').classList.contains('is-zero'));          // a value with no image is shown dimmed, not hidden
  assert.ok(row('gf-class-0').querySelector('.gf-dot'));              // the class keeps its color
  assert.equal(row('gf-class-0').querySelector('.gf-label').title, row('gf-class-0').querySelector('.gf-label').textContent);   // #2082: a long name is cut by CSS, the title has it all
  assert.equal(side.bar.querySelector('.gf-results').textContent, '');   // no filter: the grid already says the total
  const box = side.panel.querySelector('#gf-class-0');
  box.checked = true;
  box.dispatchEvent(new window.Event('change'));
  assert.equal(changes, 1);
  assert.deepEqual(side.query().classes, ['car']);
  side.setFacets({ classes: { car: 3, bus: 0 } }, 3);
  assert.equal(side.bar.querySelector('.gf-results').textContent, '3 images');
  assert.equal(side.active(), true);
  const chip = side.bar.querySelector('.gf-chips .chip-x');
  assert.equal(chip.getAttribute('aria-label'), 'Remove the filter car');
  chip.click();
  assert.equal(changes, 2);
  assert.equal(side.active(), false);
  assert.equal(side.bar.querySelector('.gf-chips').hidden, true);
  side.panel.remove(); side.bar.remove();
});

test('#863: the parts of a version: train, validation and test with images, or the folds and test', () => {
  assert.deepEqual(splitParts({ version: 3, sizes: { train: 8, val: 0, test: 2 } }).map((p) => [p.key, p.n, p.pick]),
    [['train', 8, { n: 3, part: 'train', fold: null }], ['test', 2, { n: 3, part: 'test', fold: null }]]);
  assert.deepEqual(splitParts({ version: 2, sizes: { folds: [4, 5], test: 0 } }).map((p) => [p.key, p.label, p.pick.fold]),
    [['fold0', 'Fold 1', 0], ['fold1', 'Fold 2', 1]]);
  assert.deepEqual(splitParts(null), []);
});

test('#863: the panel offers the parts of the version; a pick goes to the gallery, which keeps it', () => {
  let current = null;
  const picked = [];
  const filters = galleryFilters({
    project: () => projectOf('detection'), classes: () => [], onChange: () => {},
    split: { version: () => ({ version: 3, sizes: { train: 8, val: 1, test: 2 } }), current: () => current, choose: (p) => { picked.push(p); current = p; } },
  });
  const panel = filters.panel;
  assert.equal(panel.querySelector('#gf-h-split').textContent, 'Split v3');
  assert.ok(panel.querySelector('#gf-split-any').checked);
  assert.deepEqual([...panel.querySelectorAll('[name="gf-split"]')].map((i) => i.id), ['gf-split-any', 'gf-split-train', 'gf-split-val', 'gf-split-test', 'gf-split-none']);
  const test = panel.querySelector('#gf-split-test');
  test.checked = true;
  test.dispatchEvent(new window.Event('change'));
  assert.deepEqual(picked, [{ n: 3, part: 'test', fold: null }]);
  filters.redraw();
  assert.ok(panel.querySelector('#gf-split-test').checked);
  current = { n: 3, part: 'train' };   // sent by step 4 without a fold
  filters.redraw();
  assert.ok(panel.querySelector('#gf-split-train').checked);
});

test('#4600: the images outside the version are one more part, with the count of the server', () => {
  let current = null;
  const picked = [];
  const filters = galleryFilters({
    project: () => projectOf('detection'), classes: () => [], onChange: () => {},
    split: { version: () => ({ version: 3, sizes: { train: 8, val: 1, test: 2 } }), current: () => current, choose: (p) => { picked.push(p); current = p; } },
  });
  const none = () => filters.panel.querySelector('#gf-split-none');
  assert.equal(none().closest('label').querySelector('.gf-label').textContent, 'Outside the split');
  assert.equal(none().closest('label').querySelector('.gf-count'), null, 'no count until the server says');
  filters.setFacets({ split: { train: 8, val: 1, test: 2, none: 4 } }, 15);
  assert.equal(none().closest('label').querySelector('.gf-count').textContent, '4');
  none().checked = true;
  none().dispatchEvent(new window.Event('change'));
  assert.deepEqual(picked, [{ n: 3, part: 'none', fold: null }]);
  filters.redraw();
  assert.ok(none().checked);
});

test('#4583: the parts count the images the other filters keep, as Status and Classes do', () => {
  const filters = galleryFilters({
    project: () => projectOf('detection'), classes: () => [], onChange: () => {},
    split: { version: () => ({ version: 3, sizes: { train: 8, val: 1, test: 2 } }), current: () => null, choose: () => {} },
  });
  const count = (id) => { const c = filters.panel.querySelector(`#${id}`).closest('label').querySelector('.gf-count'); return c ? c.textContent : null; };
  assert.equal(count('gf-split-train'), '8', 'no filter and no count yet: the size of the part in the version');
  filters.restore({ ...noFilters(), tags: ['a'] });
  assert.equal(count('gf-split-train'), null, 'another filter in use: no size of the whole version');
  filters.setFacets({ split: { train: 0, val: 0, test: 0, none: 0 } }, 0);
  assert.deepEqual(['gf-split-train', 'gf-split-val', 'gf-split-test', 'gf-split-none'].map(count), ['0', '0', '0', '0']);
});

test('#863: no version, no group of parts', () => {
  const panel = galleryFilters({ project: () => projectOf('detection'), classes: () => [], onChange: () => {}, split: { version: () => null, current: () => null, choose: () => {} } }).panel;
  assert.equal(panel.querySelector('#gf-h-split'), null);
});

test('#863: sizes and objects per image only for boxes; no classes group for regression', () => {
  const ids = (task, classes) => [...galleryFilters({ project: () => projectOf(task), classes: () => classes, onChange: () => {} }).panel.querySelectorAll('legend')].map((n) => n.id);
  assert.deepEqual(ids('detection', ['a']), ['gf-h-status', 'gf-h-classes', 'gf-h-size', 'gf-h-objects']);
  assert.deepEqual(ids('classification', ['a']), ['gf-h-status', 'gf-h-classes']);
  assert.deepEqual(ids('regression', ['t']), ['gf-h-status']);
});

test('#1915: for the 5 tasks the groups follow the capabilities as the task names did before', () => {
  const ids = (task) => [...galleryFilters({ project: () => projectOf(task), classes: () => ['a'], onChange: () => {} }).panel.querySelectorAll('legend')].map((n) => n.id);
  const boxes = ['detection', 'segmentation', 'keypoints'];
  for (const task of TASKS) {
    assert.equal(ids(task).includes('gf-h-size') && ids(task).includes('gf-h-objects'), boxes.includes(task), task);
    assert.equal(ids(task).includes('gf-h-classes'), task !== 'regression', task);
  }
});

test('#863: the Filters button opens the panel on a narrow screen and counts the filters in use', () => {
  const side = galleryFilters({ project: () => projectOf('detection'), classes: () => ['car'], onChange: () => {} });
  const toggle = side.bar.querySelector('#gallery-filters-toggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.ok(side.panel.classList.contains('is-open'));
  const issue = side.panel.querySelector('#gf-issue');
  issue.checked = true;
  issue.dispatchEvent(new window.Event('change'));
  assert.equal(toggle.querySelector('.badge').textContent, '1');
  side.clear();
  assert.equal(side.active(), false);
});

test('the drawer has a title and a dim layer that closes it, both gone when it is closed', () => {
  const side = galleryFilters({ project: () => projectOf('detection'), classes: () => ['car'], onChange: () => {} });
  const layout = document.createElement('div');
  layout.append(side.panel, side.bar);
  document.body.append(layout);
  const toggle = side.bar.querySelector('#gallery-filters-toggle');
  assert.equal(side.panel.querySelector('.gf-head .gf-title').textContent, 'Filters');
  toggle.click();
  assert.equal(layout.querySelectorAll('.gf-backdrop').length, 1);
  toggle.click();
  assert.equal(layout.querySelector('.gf-backdrop'), null);
  toggle.click();
  layout.querySelector('.gf-backdrop').click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(layout.querySelector('.gf-backdrop'), null);
  layout.remove();
});

test('#1288: the Cluster group lists the clusters of the map with their sizes, one at a time, and filters by group', () => {
  let changes = 0;
  const side = galleryFilters({ project: () => projectOf('classification'), classes: () => ['car'], onChange: () => { changes += 1; } });
  document.body.append(side.panel, side.bar);
  side.setMap(null);
  assert.equal(side.panel.querySelector('#gf-h-scope'), null);   // no map: no group
  side.setMap({ total: 10, clusters: [{ group: 0, size: 6 }, { group: 1, size: 0 }], noise: 4 });
  const rows = [...side.panel.querySelectorAll('.gf-scroll .gf-opt')];
  assert.deepEqual(rows.map((r) => [r.querySelector('.gf-label').textContent, r.querySelector('.gf-count').textContent]),
    [['All', '10'], ['Cluster 1', '6'], ['Cluster 2', '0'], ['No group', '4']]);
  assert.ok(rows[2].classList.contains('is-zero'));
  assert.ok(rows[3].querySelector('.gf-dot.is-hollow'));
  const radio = side.panel.querySelector('#gf-scope-cluster-0');
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
  assert.equal(changes, 1);
  assert.equal(side.query().group, 0);
  const chip = side.bar.querySelector('.gf-chips .filter-chip');
  assert.match(chip.textContent, /Cluster 1/);
  assert.ok(chip.querySelector('.sim-swatch'));
  chip.querySelector('.chip-x').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Backspace' }));
  assert.equal(changes, 2);
  assert.equal(side.query().group, null);
  side.panel.remove(); side.bar.remove();
});

test('#1288: a cluster the new map no longer has is dropped and the gallery reloads', () => {
  let changes = 0;
  const side = galleryFilters({ project: () => projectOf('classification'), classes: () => [], onChange: () => { changes += 1; } });
  document.body.append(side.panel);
  side.setMap({ total: 10, clusters: [{ group: 3, size: 6 }], noise: 4 });
  side.panel.querySelector('#gf-scope-cluster-3').click();
  assert.equal(side.query().group, 3);
  side.setMap({ total: 10, clusters: [{ group: 3, size: 6 }], noise: 4 });
  assert.equal(changes, 1);
  side.setMap({ total: 10, clusters: [{ group: 0, size: 10 }], noise: 0 });
  assert.equal(changes, 2);
  assert.equal(side.query().group, null);
  side.panel.remove();
});

test('#1290: a drawn group filters the gallery with drawn= and its chip names it', () => {
  const info = { total: 4, clusters: [], noise: 4, drawn: [{ id: 'g1', name: 'Night', color_index: 0, size: 2, status: 'ok' }] };
  const f = { ...noFilters(), scope: 'group:g1' };
  assert.deepEqual(filterQuery(f), { annotated: '', issue: '', flagged: false, classes: [], tags: [], size: [], objectsMin: null, objectsMax: null, group: null, drawn: 'g1', name: '' });
  assert.deepEqual(activeChips(f, info), [{ group: 'scope', value: 'group:g1', label: 'Group Night' }]);
});

test('#1396: the file name is a filter of its own: in the query, one chip, and its × clears it', () => {
  setMessages({ 'gal.search_chip': 'Name: {name}' }, 'en');
  const f = { ...noFilters(), name: 'cat' };
  assert.equal(filterQuery(f).name, 'cat');
  assert.deepEqual(activeChips(f).map((c) => [c.group, c.label]), [['name', 'Name: cat']]);
  assert.equal(withoutValue(f, 'name', 'cat').name, '');
});

test('#1870: restore puts the filters of an address in the panel without asking the grid to load, and state gives them back', () => {
  let changes = 0;
  const side = galleryFilters({ project: () => projectOf('classification'), classes: () => ['car', 'bus'], onChange: () => { changes += 1; } });
  document.body.append(side.panel);
  const f = { ...noFilters(), classes: ['bus'], annotated: ['no'] };
  side.restore(f);
  assert.equal(changes, 0);
  assert.equal(side.state(), f);
  assert.equal(/** @type {HTMLInputElement} */ (side.panel.querySelector('#gf-class-1')).checked, true);
  assert.deepEqual(side.query().classes, ['bus']);
  side.panel.remove();
});

test('the sizes of the scope group are the images the gallery shows, not the sizes on the map (an excluded image is not counted)', () => {
  setMessages({ 'scope.all': 'All', 'scope.cluster': 'Cluster {n}' }, 'en');
  const side = galleryFilters({ project: () => projectOf('classification'), classes: () => ['car'], onChange: () => {} });
  document.body.append(side.panel);
  side.setMap({ total: 10, clusters: [{ group: 0, size: 6 }, { group: 1, size: 4 }], noise: 0, drawn: [{ id: 'g1', name: 'Night', color_index: 0, size: 3, status: 'ok' }] });
  const sizes = () => [...side.panel.querySelectorAll('.gf-scroll .gf-opt')].map((r) => `${r.querySelector('.gf-label').textContent} ${r.querySelector('.gf-count').textContent}`);
  assert.deepEqual(sizes(), ['All 10', 'Cluster 1 6', 'Cluster 2 4', 'Night 3']);   // before the grid answers: the map's sizes
  side.setFacets({ scope: { all: 7, 'cluster:0': 5, 'cluster:1': 0, 'group:g1': 2 } }, 7);
  assert.deepEqual(sizes(), ['All 7', 'Cluster 1 5', 'Cluster 2 0', 'Night 2']);
  side.panel.remove();
});

test('the count of results is written again in the number format of the new language', () => {
  setMessages({ 'gal.results_one': '{n} image', 'gal.results_other': '{n} images', 'gal.filters': 'Filters' }, 'en');
  const side = galleryFilters({ project: () => projectOf('detection'), classes: () => ['car'], onChange: () => {} });
  document.body.append(side.panel, side.bar);
  side.restore({ ...noFilters(), classes: ['car'] });
  side.setFacets({ classes: { car: 1234 } }, 1234);
  assert.equal(side.bar.querySelector('.gf-results').textContent, '1,234 images');
  setMessages({ 'gal.results_other': '{n} imagens', 'gal.results_one': '{n} imagem' }, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(side.bar.querySelector('.gf-results').textContent, '1.234 imagens');
  side.bar.remove();
  side.panel.remove();
});

test('#2520: the tags of the images are a group of the panel with the counts of the server, an OR filter with a chip', () => {
  setMessages({ 'gal.tags': 'Tags', 'gal.tag_chip': 'Tag: {name}', 'gal.clear_group': 'Clear', 'gal.remove': 'Remove the filter {name}', 'gal.filters': 'Filters' }, 'en');
  const queries = [];
  const side = galleryFilters({ project: () => projectOf('classification'), classes: () => [], onChange: () => queries.push(side.query().tags) });
  document.body.append(side.panel, side.bar);
  assert.equal(side.panel.querySelector('#gf-h-tags'), null, 'no group while no image has a tag');
  side.setFacets({ annotated: {}, tags: { night: 3, check: 1 } }, 4);
  assert.deepEqual([...side.panel.querySelectorAll('input[name="gf-tag"]')].map((i) => i.closest('label').textContent), ['check1', 'night3']);
  side.panel.querySelector('#gf-tag-1').click();
  side.panel.querySelector('#gf-tag-0').click();
  assert.deepEqual(queries.at(-1), ['night', 'check']);
  assert.deepEqual(side.bar.querySelectorAll('.filter-chip').length, 2);
  assert.equal(side.bar.querySelector('.filter-chip').textContent.trim(), 'Tag: night');
  side.setFacets({ annotated: {}, tags: {} }, 0);
  assert.equal(side.panel.querySelectorAll('input[name="gf-tag"]').length, 2, 'a tag in use stays in the list when no image has it now');
  side.clear();
  assert.equal(side.panel.querySelector('#gf-h-tags'), null);
  side.panel.remove();
  side.bar.remove();
});

test('#3133: with a class picked, the size group says it counts the objects of that class', () => {
  setMessages({ 'gal.size_of_classes': 'Objects of the selected classes' }, 'en');
  const side = galleryFilters({ project: () => projectOf('detection'), classes: () => ['car', 'bus'], onChange: () => {} });
  document.body.append(side.panel, side.bar);
  side.setFacets({ classes: { car: 4, bus: 1 }, size: { tiny: 3, small: 0, medium: 1, large: 0 } }, 40);
  assert.equal(side.panel.querySelector('#gf-size-scope'), null);   // no class: the sizes of every object
  const box = side.panel.querySelector('#gf-class-0');
  box.checked = true;
  box.dispatchEvent(new window.Event('change'));
  const note = side.panel.querySelector('#gf-size-scope');
  assert.equal(note.textContent, 'Objects of the selected classes');
  assert.equal(note.nextElementSibling.querySelector('#gf-size-tiny') !== null, true);   // above the first size
  side.panel.remove(); side.bar.remove();
});

test('#4584: after Clear this filter the focus stays in the group, and Escape still closes the drawer', () => {
  const filters = galleryFilters({ project: () => projectOf('detection'), classes: () => ['cat', 'dog'], onChange: () => {} });
  document.body.append(filters.bar, filters.panel);
  filters.bar.querySelector('#gallery-filters-toggle').click();
  filters.restore({ ...noFilters(), annotated: ['yes'] });
  const clear = filters.panel.querySelector('fieldset[aria-labelledby="gf-h-status"] .gf-clear');
  clear.focus();
  clear.click();
  assert.equal(document.activeElement.id, 'gf-annotated-yes');
  assert.ok(filters.panel.classList.contains('is-open'));
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(!filters.panel.classList.contains('is-open'));
  filters.bar.remove();
  filters.panel.remove();
});
