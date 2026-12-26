import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const imported = await import('../../../../src/activelabel/web/static/js/cv/models/compare.js');
const { bestOf, isBestFold, compareBar, compareCheck, compareTable, comparisonRows } = imported;

setMessages({
  'tr.val': 'Validation', 'tr.test': 'Test', 'tr.metric.f1': 'F1', 'tr.metric.accuracy': 'Accuracy', 'md.size': 'Size', 'md.metric': 'Metric',
  'cmp.per_class': 'Per class · {metric}', 'cmp.zero_classes_one': '{n} class with 0', 'cmp.zero_classes_other': '{n} classes with 0',
  'cmp.choose': 'Compare {name}', 'cmp.bar': 'Comparison', 'cmp.select_all': 'Select all ({n})',
  'cmp.chosen_one': '{n} chosen', 'cmp.chosen_other': '{n} chosen', 'cmp.need_one_more': 'One more', 'cmp.need_two': 'Two or more', 'cmp.clear': 'Clear', 'cmp.mixed_splits': 'Different dataset versions: {versions}', 'cmp.same_data': 'Same data: {version}', 'cmp.mixed_folds': 'Different folds: {folds}',
  'cmp.stale_version_one': '{version}: {n} image changed', 'cmp.stale_version_other': '{version}: {n} images changed', 'ds.fold': 'fold {n}', 'tr.fold_all': 'all folds', 'cmp.no_fold': 'no fold',
  'cmp.config': 'Configuration', 'cmp.field': 'Field', 'cmp.config_differs_one': '{n} differs', 'cmp.config_differs_other': '{n} differ', 'cmp.config_same': 'Same configuration',
  'cmp.config_all_one': 'Show {n} equal', 'ci.range': '{level}% CI: {low}–{high}', 'cmpd.title': 'Difference on the same test images', 'cmpd.help': 'vs {a}', 'cmp.config_all_other': 'Show {n} equal', 'tr.model': 'Model', 'tr.start': 'Start',
  'cmp.kfold_note': 'K-fold values are the best fold', 'md.best_fold': 'best fold',
  'tr.folds_optimistic': 'The mean is optimistic.', 'tr.folds_test_plain': 'Trust the test.', 'tr.folds_last': 'Each fold kept its last epoch.',
}, 'en');

const A = { n: 1, results: { val: { accuracy: 0.8, loss: 0.5, images: 10, per_class: { cat: { f1: 0.9 }, dog: { f1: 0 }, owl: { f1: 0 } } }, test: { accuracy: 0.7 } }, size: 2048 };
const B = { n: 2, results: { val: { accuracy: 0.9, loss: 0.4, images: 10, per_class: { cat: { f1: 0.8 }, dog: { f1: 0.1 } } } }, size: 1024 };

test('one row per metric, grouped by part; classes with 0 in every column are folded away', () => {
  const { groups, zeroClasses } = comparisonRows([A, B], (c) => c.results, (c) => c.size);
  assert.deepEqual(groups.map((g) => g.title), ['Validation', 'Per class · F1', 'Test', 'Size'], '#2365: the classes of the validation right under it');
  assert.deepEqual(groups[0].rows.map((r) => r.label), ['Accuracy', 'loss']);  // `images` is not a metric
  assert.deepEqual(groups[2].rows[0].values, [0.7, undefined]);
  assert.deepEqual(groups[1].rows.map((r) => r.label), ['cat', 'dog']);
  assert.deepEqual(zeroClasses, ['owl']);
});

test('the best of a row is the highest, the lowest for a loss or a size, and none for a tie', () => {
  assert.equal(bestOf({ values: [0.8, 0.9] }), 0.9);
  assert.equal(bestOf({ values: [0.5, 0.4], lower: true }), 0.4);
  assert.equal(bestOf({ values: [0.5, 0.5] }), null);
  assert.equal(bestOf({ values: [0.5, undefined] }), null);
});

test('errors such as RMSE and MAE are best when lowest, like the loss (#619)', () => {
  const R1 = { results: { val: { rmse: 2.5, mae: 1.5, r2: 0.6 } } };
  const R2 = { results: { val: { rmse: 3.0, mae: 1.0, r2: 0.7 } } };
  const rows = comparisonRows([R1, R2], (c) => c.results).groups[0].rows;
  assert.deepEqual(rows.map((r) => [r.label, r.lower, bestOf(r)]), [['rmse', true, 2.5], ['mae', true, 1.0], ['r2', false, 0.7]]);
});

test('the table highlights the best value and lists the folded classes', () => {
  const node = compareTable({ id: 'x', title: 'Comparison', help: 'help', cols: [A, B], head: (c) => [`m${c.n}`], resultsOf: (c) => c.results });
  assert.deepEqual([...node.querySelectorAll('thead th')].map((th) => th.textContent), ['Metric', 'm1', 'm2']);
  assert.ok([...node.querySelectorAll('tr.cmp-group')].length >= 2);
  assert.deepEqual([...node.querySelectorAll('td.best')].map((td) => td.textContent), ['0.900', '0.400', '0.900', '0.100']);
  assert.match(node.querySelector('.cmp-zero summary').textContent, /1 class with 0/);
});

test('a card checkbox and the bar change the choice; the bar says how many are chosen', () => {
  const seen = [];
  const check = compareCheck({ id: 'c1', label: 'm1', checked: false, onChange: (on) => seen.push(on) });
  const input = check.querySelector('input');
  assert.equal(input.getAttribute('aria-label'), 'Compare m1');
  input.checked = true;
  input.dispatchEvent(new window.Event('change'));
  assert.deepEqual(seen, [true]);
  const bar = compareBar({ prefix: 'p', chosen: 1, total: 3, onAll: (on) => seen.push(`all:${on}`), onClear: () => seen.push('clear') });
  const all = bar.querySelector('#p-all');
  assert.equal(all.indeterminate, true);
  assert.match(bar.textContent, /Select all \(3\)/);
  assert.match(bar.textContent, /One more/);
  all.checked = true;
  all.dispatchEvent(new window.Event('change'));
  bar.querySelector('[data-act="compare-clear"]').click();
  assert.deepEqual(seen, [true, 'all:true', 'clear']);
  assert.match(compareBar({ prefix: 'q', chosen: 2, total: 3, onAll: () => {}, onClear: () => {} }).textContent, /2 chosen/);
  const none = compareBar({ prefix: 'r', chosen: 0, total: 3, onAll: () => {}, onClear: () => {} });
  assert.equal(none.querySelector('[data-act="compare-clear"]').disabled, true);   // kept in place, so choosing moves nothing (#2246)
  assert.equal(bar.querySelector('[data-act="compare-clear"]').disabled, false);
});

test('the table warns about models of different dataset versions and only then (#257)', () => {
  const mk = (dataset) => compareTable({
    id: 'x', title: 'Comparison', help: 'help', cols: [{ ...A, dataset }, { ...B, dataset: 2 }], head: (c) => [`m${c.n}`],
    resultsOf: (c) => c.results, versionOf: (c) => c.dataset,
  });
  assert.equal(mk(3).querySelector('.cmp-mixed').textContent, 'Different dataset versions: v2, v3');
  assert.equal(mk(3).querySelector('.cmp-same-data'), null);
  assert.equal(mk(2).querySelector('.cmp-mixed'), null);
  assert.equal(mk(2).querySelector('.cmp-same-data').textContent.trim(), 'Same data: v2');
});

test('the table warns about different folds and a version changed after it was made (#958)', () => {
  const cols = [{ ...A, dataset: 2, fold: 0 }, { ...B, dataset: 2, fold: 1 }];
  const node = compareTable({ id: 'x', title: 'T', help: 'h', cols, head: (c) => [`m${c.n}`], resultsOf: (c) => c.results,
    versionOf: (c) => c.dataset, foldOf: (c) => c.fold, staleOf: (v) => (v === 2 ? 3 : 0) });
  assert.deepEqual([...node.querySelectorAll('.cmp-mixed li')].map((li) => li.textContent), ['Different folds: fold 1, fold 2', 'v2: 3 images changed']);
});

test('the configuration fields are shown under the table when asked for, the equal ones hidden (#958)', () => {
  const fieldsOf = (c) => new Map([['model', { label: 'Model', value: 'ResNet' }], ['start', { label: 'Start', value: c.n === 1 ? 'transfer' : 'scratch' }]]);
  const node = compareTable({ id: 'x', title: 'T', help: 'h', cols: [A, B], head: (c) => [`m${c.n}`], resultsOf: (c) => c.results, fieldsOf });
  const rows = [...node.querySelectorAll('#x-config tbody tr')];
  assert.deepEqual(rows.map((r) => r.hidden), [true, false]);
  assert.equal(compareTable({ id: 'y', title: 'T', help: 'h', cols: [A, B], head: () => ['c'], resultsOf: (c) => c.results }).querySelector('.cmp-config'), null);
});

test('a K-fold column is labelled as the best fold and the table says so (#257)', () => {
  assert.equal(isBestFold({ fold: 'all' }), true);
  assert.equal(isBestFold({ fold: 1 }), false);
  assert.equal(isBestFold({ fold: null }), false);
  assert.equal(isBestFold(null), false);
  const mk = (fold) => compareTable({ id: 'x', title: 'T', help: 'h', cols: [{ ...A, fold }, B], head: (c) => [`m${c.n}`], resultsOf: (c) => c.results });
  const node = mk('all');
  // the mean over the folds is optimistic, and A has a test part, the number without that choice (#980)
  assert.equal(node.querySelector('.cmp-kfold').textContent.trim(), 'K-fold values are the best fold The mean is optimistic. Trust the test.');
  const noTest = compareTable({ id: 'y', title: 'T', help: 'h', cols: [{ ...B, fold: 'all' }], head: (c) => [`m${c.n}`], resultsOf: (c) => c.results });
  assert.equal(noTest.querySelector('.cmp-kfold').textContent.trim(), 'K-fold values are the best fold The mean is optimistic.');
  const last = compareTable({ id: 'z', title: 'T', help: 'h', cols: [{ ...B, fold: 'all', results: { ...B.results, fold_epoch: 'last' } }], head: (c) => [`m${c.n}`], resultsOf: (c) => c.results });
  assert.equal(last.querySelector('.cmp-kfold').textContent.trim(), 'K-fold values are the best fold Each fold kept its last epoch.');
  assert.equal(node.querySelectorAll('.cmp-fold-tag').length, 1);
  assert.match(node.querySelector('.cmp-fold-tag').textContent, /best fold/);
  assert.equal(mk(null).querySelector('.cmp-kfold'), null);
});

test('the source of a mAP: map_source, else Ultralytics for an older YOLO result; none without a mAP (#882)', () => {
  const { mapSource, mixedSources } = imported;
  assert.equal(mapSource({ val: { map50_95: 0.5 }, map_source: 'coco' }, 'ultralytics'), 'coco');
  assert.equal(mapSource({ val: { map50_95: 0.5 } }, 'ultralytics'), 'ultralytics');
  assert.equal(mapSource({ val: { map50: 0.5 } }, 'torchvision'), 'coco');
  assert.equal(mapSource({ val: { accuracy: 0.9 } }, 'ultralytics'), null);
  assert.equal(mapSource(null, 'ultralytics'), null);
  const sources = { 1: 'coco', 2: 'ultralytics', 3: null };
  assert.equal(mixedSources([1, 2], (c) => sources[c]), true);
  assert.equal(mixedSources([1, 3], (c) => sources[c]), false);
});

test('the table tags the columns scored by Ultralytics and warns when the sources mix (#882)', () => {
  setMessages({ 'cmp.mixed_map': 'Different mAP implementations', 'cmp.map_ultralytics': 'Ultralytics mAP', 'cmp.map_ultralytics_help': 'help' }, 'en');
  const yolo = { results: { val: { map50_95: 0.6 } }, family: 'ultralytics' };
  const rcnn = { results: { val: { map50_95: 0.5 }, map_source: 'coco' }, family: 'torchvision' };
  const sourceOf = (c) => imported.mapSource(c.results, c.family);
  const mixed = compareTable({ id: 'x', title: 'T', help: 'h', cols: [yolo, rcnn], head: () => ['c'], resultsOf: (c) => c.results, sourceOf });
  assert.match(mixed.querySelector('.cmp-mixed').textContent, /Different mAP implementations/);
  assert.equal([...mixed.querySelectorAll('thead .cmp-fold-tag')].map((s) => s.textContent).join('|'), 'Ultralytics mAP');
  const same = compareTable({ id: 'y', title: 'T', help: 'h', cols: [rcnn, rcnn], head: () => ['c'], resultsOf: (c) => c.results, sourceOf });
  assert.equal(same.querySelector('.cmp-mixed'), null);
});

test('a keypoint mAP of the old OKS convention is tagged and not ranked with newer ones (#878)', () => {
  const { oksConvention } = imported;
  setMessages({ 'cmp.old_oks': 'Old OKS convention', 'cmp.mixed_oks': 'Different tolerances', 'cmp.oks_old': 'old convention', 'cmp.oks_old_help': 'help' }, 'en');
  const oks = { sigmas: [0.07, 0.07], area_factor: 0.53 };
  assert.equal(oksConvention({ val: { kp_map50: 0.9 } }), 'old');
  assert.equal(oksConvention({ val: { kp_map50: 0.4 }, oks }), JSON.stringify(oks));
  assert.equal(oksConvention({ val: { map50: 0.4 } }), null);
  const old = { results: { val: { map50: 0.5, kp_map50: 0.95 } } };
  const now = { results: { val: { map50: 0.6, kp_map50: 0.4 }, oks } };
  const table = compareTable({ id: 'k', title: 'T', help: 'h', cols: [old, now], head: () => ['c'], resultsOf: (c) => c.results });
  assert.match(table.querySelector('.cmp-mixed').textContent, /Old OKS convention/);
  assert.equal(table.querySelector('thead .cmp-fold-tag').textContent, 'old convention');
  const rows = [...table.querySelectorAll('tbody tr')].filter((r) => !r.classList.contains('cmp-group'));
  const best = (r) => [...r.querySelectorAll('td')].map((c) => c.classList.contains('best'));
  assert.deepEqual(best(rows.find((r) => r.querySelector('th').textContent.includes('kp'))), [false, false]);  // one newer value: no best
  assert.deepEqual(best(rows[0]), [false, true]);  // the box mAP still ranks both
  const alone = compareTable({ id: 'o', title: 'T', help: 'h', cols: [old, old], head: () => ['c'], resultsOf: (c) => c.results });
  assert.equal(alone.querySelector('.cmp-mixed'), null);  // old next to old: compared as before
});

test('#1045: runs without final results give an empty state, not a table with only its header', () => {
  setMessages({ 'cmp.no_results': 'No final results to compare.', 'md.metric': 'Metric' }, 'en');
  const none = compareTable({ id: 'c', title: 'Compare', help: 'Help', cols: [A, B], head: (c) => [`#${c.n}`], resultsOf: () => null });
  assert.equal(none.querySelector('table'), null);
  assert.match(none.querySelector('.ds-empty').textContent, /No final results to compare\./);
  const some = compareTable({ id: 'c', title: 'Compare', help: 'Help', cols: [A, B], head: (c) => [`#${c.n}`], resultsOf: (c) => c.results });
  assert.ok(some.querySelector('table'));
  assert.equal(some.querySelector('.ds-empty'), null);
});

test('#1108: the suggested threshold row has a name in the language of the page, in both catalogs', async () => {
  const fs = await import('node:fs');
  for (const [lang, name] of [['pt', 'Limiar sugerido'], ['en', 'Suggested threshold']]) {
    const messages = JSON.parse(fs.readFileSync(new URL(`../../../../src/activelabel/i18n/${lang}.json`, import.meta.url), 'utf8'));
    setMessages(messages, lang);
    const { groups } = comparisonRows([{ n: 1, results: { val: { suggested_threshold: 0.4 } } }, { n: 2, results: { val: { suggested_threshold: 0.5 } } }], (c) => c.results);
    assert.equal(groups[0].rows[0].label, name, lang);
  }
});

test('the test row shows each interval, without the old overlap mark (#964, #2814)', () => {
  const ci = (low, high) => ({ metric: 'accuracy', level: 0.95, low, high, resamples: 200, discarded: 0, images: 30 });
  const cols = [{ ...A, results: { ...A.results, test: { accuracy: 0.7, ci: ci(0.6, 0.8) } } }, { ...B, results: { ...B.results, test: { accuracy: 0.75, ci: ci(0.65, 0.85) } } }];
  const node = compareTable({ id: 'x', title: 'T', help: 'h', cols, head: (c) => [`m${c.n}`], resultsOf: (c) => c.results });
  const row = [...node.querySelectorAll('tbody tr')].find((r) => r.querySelector('.cmp-ci'));
  assert.deepEqual([...row.querySelectorAll('.cmp-ci')].map((s) => s.textContent), ['95% CI: 0.600–0.800', '95% CI: 0.650–0.850']);
  assert.equal(node.querySelector('.cmp-within'), null, 'two overlapping intervals are not a test of the difference');
  const { groups } = comparisonRows([A, B], (c) => c.results);
  assert.equal('cis' in groups[2].rows[0], false);   // results without an interval
});

test('the difference on the same test images is under the table only when the columns share their data (#2814)', () => {
  const urls = [];
  const difference = { nameOf: (c) => `m${c.n}`, urlOf: (a, b) => { urls.push(`${a.n}-${b.n}`); return null; } };
  const C = { ...B, n: 3 };
  const same = compareTable({ id: 'x', title: 'T', help: 'h', cols: [A, B, C], head: (c) => [`m${c.n}`], resultsOf: (c) => c.results, versionOf: () => 1, difference });
  assert.equal(same.querySelector('[data-testid="cmpd-panel"] h4').textContent, 'Difference on the same test images');
  assert.deepEqual(urls, ['1-2', '1-3'], 'each column against the first');
  const mixed = compareTable({ id: 'y', title: 'T', help: 'h', cols: [A, B], head: (c) => [`m${c.n}`], resultsOf: (c) => c.results, versionOf: (c) => c.n, difference });
  assert.equal(mixed.querySelector('[data-testid="cmpd-panel"]'), null, 'other versions: only the warning that already exists');
  assert.equal(compareTable({ id: 'z', title: 'T', help: 'h', cols: [A, B], head: (c) => [`m${c.n}`], resultsOf: (c) => c.results, versionOf: () => 1 }).querySelector('[data-testid="cmpd-panel"]'), null);
});
