import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { activeChips, filterQuery, galleryFilters, noFilters, toggled, withoutValue } = await import('../../../src/activelabel/web/static/js/cv/gallery_filters.js');

setMessages({
  'gal.annotated': 'Annotated', 'gal.not_annotated': 'Not annotated', 'gal.issue': 'With a curation issue', 'gal.objects_0': 'No object',
  'gal.objects_2_3': '2 to 3 objects', 'dist.area.tiny': 'Tiny', 'gal.results_one': '{n} image', 'gal.results_other': '{n} images',
  'gal.remove': 'Remove the filter {name}', 'gal.filters': 'Filters',
}, 'en');

test('#863: no filter adds nothing to the query; both status values keep every image', () => {
  assert.deepEqual(filterQuery(noFilters()), { annotated: '', issue: '', classes: [], size: [], objectsMin: null, objectsMax: null });
  const both = { ...noFilters(), annotated: ['yes', 'no'] };
  assert.equal(filterQuery(both).annotated, '');
  assert.equal(filterQuery({ ...noFilters(), annotated: ['no'] }).annotated, 'no');
});

test('#863: classes and sizes are OR lists, objects per image is one range, a curation issue is "any"', () => {
  let f = toggled(noFilters(), 'classes', 'car', true);
  f = toggled(f, 'classes', 'bus', true);
  f = toggled(f, 'size', 'tiny', true);
  f = { ...f, objects: '0', issue: true };
  assert.deepEqual(filterQuery(f), { annotated: '', issue: 'any', classes: ['car', 'bus'], size: ['tiny'], objectsMin: 0, objectsMax: 0 });
  assert.deepEqual(filterQuery({ ...noFilters(), objects: '11+' }), { annotated: '', issue: '', classes: [], size: [], objectsMin: 11, objectsMax: null });
  assert.deepEqual(toggled(f, 'classes', 'car', false).classes, ['bus']);
});

test('#863: one chip per value in use, and its × takes only that value away', () => {
  const f = { annotated: ['no'], issue: true, classes: ['car'], size: ['tiny'], objects: '2-3' };
  const chips = activeChips(f);
  assert.deepEqual(chips.map((c) => c.label), ['Not annotated', 'With a curation issue', 'car', 'Tiny', '2 to 3 objects']);
  assert.deepEqual(withoutValue(f, 'classes', 'car'), { ...f, classes: [] });
  assert.deepEqual(withoutValue(f, 'issue', 'any'), { ...f, issue: false });
  assert.deepEqual(withoutValue(f, 'objects', '2-3'), { ...f, objects: null });
  assert.deepEqual(activeChips(noFilters()), []);
});

test('#863: the panel shows the counts of the server, and a click filters, chips it and asks again', () => {
  let changes = 0;
  const side = galleryFilters({ task: () => 'detection', classes: () => ['car', 'bus'], onChange: () => { changes += 1; } });
  document.body.append(side.panel, side.bar);
  side.setFacets({ annotated: { yes: 3, no: 2 }, classes: { car: 3, bus: 0 }, size: { tiny: 1, small: 2, medium: 0, large: 0 }, objects: { 0: 2, 1: 1, '2-3': 2, '4-10': 0, '11+': 0 } }, 5);
  const row = (id) => side.panel.querySelector(`#${id}`).closest('label');
  assert.equal(row('gf-class-0').querySelector('.gf-count').textContent, '3');
  assert.ok(row('gf-class-1').classList.contains('is-zero'));          // a value with no image is shown dimmed, not hidden
  assert.ok(row('gf-class-0').querySelector('.gf-dot'));              // the class keeps its colour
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

test('#863: sizes and objects per image only for boxes; no classes group for regression', () => {
  const ids = (task, classes) => [...galleryFilters({ task: () => task, classes: () => classes, onChange: () => {} }).panel.querySelectorAll('legend')].map((n) => n.id);
  assert.deepEqual(ids('detection', ['a']), ['gf-h-status', 'gf-h-classes', 'gf-h-size', 'gf-h-objects']);
  assert.deepEqual(ids('classification', ['a']), ['gf-h-status', 'gf-h-classes']);
  assert.deepEqual(ids('regression', ['t']), ['gf-h-status']);
});

test('#863: the Filters button opens the panel on a narrow screen and counts the filters in use', () => {
  const side = galleryFilters({ task: () => 'detection', classes: () => ['car'], onChange: () => {} });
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
