import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const {
  hasTargets, pairsOf, targetRows, scatterAxis, scatterChart, regressionBlock, MAX_CHARTS,
} = await import('../../../../src/activelabel/web/static/js/cv/training/regression_results.js');

setMessages({
  'tr.reg_targets': 'Scores per target', 'tr.reg_target': 'Target', 'tr.reg_range': 'Real values', 'tr.reg_help': 'Help',
  'tr.reg_scatter': 'Predicted × actual', 'tr.reg_actual': 'Actual', 'tr.reg_predicted': 'Predicted', 'tr.reg_ident': 'perfect prediction',
  'tr.reg_points_one': '{n} image', 'tr.reg_points_other': '{n} images', 'tr.reg_shown': 'First {n} of {total}.',
  'tr.metric.rmse': 'RMSE', 'tr.metric.mae': 'MAE', 'tr.metric.r2': 'R²', 'tr.metric.support': 'Images',
  'tr.reg_selection_norm': 'Selected by the {metric} of each target divided by its spread.',
}, 'en');

const PART = {
  rmse: 1.5, mae: 1.2, r2: 0.8,
  targets: ['age', 'height'],
  per_target: {
    age: { rmse: 3.21, mae: 2.5, r2: 0.91234, count: 40 },
    height: { rmse: 0.05, mae: 0.04, r2: 0.7, count: 38 },
  },
  points: { age: [[10, 12], [30, 28], [50, 55]], height: [[1.5, 1.55], [1.8, 1.7]] },
};

test('a part without per_target (another task or an older run) has no block', () => {
  assert.equal(hasTargets({ rmse: 1 }), false);
  assert.equal(hasTargets(null), false);
  assert.equal(hasTargets({ per_target: {} }), false);
  assert.equal(regressionBlock({ accuracy: 0.9 }), null);
  assert.equal(hasTargets(PART), true);
});

test('the rows follow the order of the targets and carry the range of the real values', () => {
  const rows = targetRows({ ...PART, targets: ['height', 'age'] });
  assert.deepEqual(rows.map((r) => r.name), ['height', 'age']);
  assert.equal(rows[1].count, 40);
  assert.equal(rows[1].min, 10);
  assert.equal(rows[1].max, 50);
  assert.equal(rows[0].rmse, 0.05);
});

test('a target that only per_target knows still has a row, and one without points no range', () => {
  const rows = targetRows({ per_target: { weight: { rmse: 1, mae: 1, r2: 0, count: 3 } }, targets: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].min, null);
});

test('pairs that are not finite numbers are dropped', () => {
  const part = { points: { a: [[1, 2], [null, 3], ['x', 1], [4, Number.NaN], [5, 6]] } };
  assert.deepEqual(pairsOf(part, 'a'), [[1, 2], [5, 6]]);
  assert.deepEqual(pairsOf(part, 'none'), []);
  assert.deepEqual(pairsOf(null, 'a'), []);
});

test('both axes share one range that holds actual and predicted values', () => {
  const { lo, hi, ticks } = scatterAxis([[10, 12], [50, 55]]);
  assert.ok(lo < 10 && hi > 55);
  assert.ok(ticks.length >= 2 && ticks.every((v) => v >= lo && v <= hi));
  const flat = scatterAxis([[3, 3]]);
  assert.ok(flat.hi > flat.lo);
});

test('the chart draws a dot per pair, the identity line and names the axes', () => {
  const fig = scatterChart('age', PART.points.age, 0.91);
  assert.equal(fig.querySelectorAll('circle.tr-dot').length, 3);
  assert.equal(fig.querySelectorAll('line.tr-ident').length, 1);
  assert.match(fig.querySelector('svg').getAttribute('aria-label'), /Predicted × actual: age \(3 images, R² 0.91\)/);
  const labels = [...fig.querySelectorAll('text')].map((n) => n.textContent);
  assert.ok(labels.includes('Actual') && labels.includes('Predicted'));
  assert.equal(fig.querySelector('circle.tr-dot title').textContent, 'Actual 10 · Predicted 12', 'a point names its values on hover');
  assert.equal(scatterChart('age', [], 0.5), null);
});

test('the block has a table row and a chart per target', () => {
  const block = regressionBlock(PART);
  const rows = [...block.querySelectorAll('tbody tr')];
  assert.equal(rows.length, 2);
  assert.deepEqual([...rows[0].children].map((c) => c.textContent), ['age', '3.21', '2.5', '0.912', '40', '10 – 50']);
  assert.equal(block.querySelectorAll('figure.tr-chart').length, 2);
  assert.deepEqual([...block.querySelectorAll('thead th')].map((c) => c.textContent).slice(1, 4), ['RMSE', 'MAE', 'R²']);
});

test('an older run without points shows the table and no chart', () => {
  const { points, ...old } = PART;
  const block = regressionBlock(old);
  assert.equal(block.querySelectorAll('tbody tr').length, 2);
  assert.equal(block.querySelectorAll('figure').length, 0);
  assert.equal(block.querySelector('tbody tr').lastChild.textContent, '–');
});

test('a score that is not a number is written as a dash', () => {
  const block = regressionBlock({ per_target: { a: { rmse: null, mae: 1, r2: 0.5, count: 2 } }, targets: ['a'] });
  assert.equal(block.querySelector('tbody tr').children[1].textContent, '–');
});

test('with many targets only the first MAX_CHARTS are drawn', () => {
  const names = Array.from({ length: MAX_CHARTS + 3 }, (_, i) => `t${i}`);
  const part = {
    targets: names,
    per_target: Object.fromEntries(names.map((n) => [n, { rmse: 1, mae: 1, r2: 0, count: 2 }])),
    points: Object.fromEntries(names.map((n) => [n, [[1, 1], [2, 3]]])),
  };
  const block = regressionBlock(part);
  assert.equal(block.querySelectorAll('tbody tr').length, MAX_CHARTS + 3);
  assert.equal(block.querySelectorAll('figure').length, MAX_CHARTS);
  assert.match(block.textContent, /First 12 of 15\./);
});

test('a run selected by the normalised error says so; one selected by the metric itself does not (#885)', () => {
  assert.equal(regressionBlock(PART, 'rmse_norm').querySelector('#tr-reg-selection').textContent, 'Selected by the RMSE of each target divided by its spread.');
  assert.equal(regressionBlock(PART, 'rmse').querySelector('#tr-reg-selection'), null);
  assert.equal(regressionBlock(PART).querySelector('#tr-reg-selection'), null);
});
