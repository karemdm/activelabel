import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { countText, doubleCompensationText, estimateText, gridFactors, levelOf, trainingsOf, DEFAULT_LIMITS } = await import('../../../../src/activelabel/web/static/js/cv/training/grid_plan.js');

setMessages({
  'tr.trainings_one': '{n} training', 'tr.trainings_other': '{n} trainings', 'tr.count_eq': '{total} = {parts}',
  'tr.factor_models_one': '{n} model', 'tr.factor_models_other': '{n} models', 'tr.factor_folds_one': '{n} fold', 'tr.factor_folds_other': '{n} folds', 'tr.factor_values_one': '{n} value of {name}', 'tr.factor_values_other': '{n} values of {name}', 'tr.factor_trials_other': '{n} combinations drawn',
  'tr.est_under_minute': 'under 1 min', 'tr.est_min': '{m} min', 'tr.est_h': '{h} h', 'tr.est_h_min': '{h} h {m} min', 'tr.est_range': '{low} to {high}',
  'tr.est_history_one': 'Time: {range} ({n} earlier)', 'tr.est_history_other': 'Time: {range} ({n} earlier)', 'tr.est_similar_one': 'Rough time: {range} ({n} others)', 'tr.est_similar_other': 'Rough time: {range} ({n} others)', 'tr.est_none': '{trainings}, up to {epochs}', 'tr.est_epochs_one': '{n} epoch', 'tr.est_epochs_other': '{n} epochs', 'tr.est_download': '{mb} MB',
  'tr.double_compensation': "Balanced sampling and inverse class weights are both on: rare classes are drawn more often and also weigh more in the loss, so they are favoured twice and the model leans towards them. Keep one of the two unless this is meant.",
  'tr.double_compensation_some': "{n} of the {total} trainings use rebalanced sampling and inverse class weights together: they favour rare classes twice.",
}, 'en');

const name = (n) => n.replace('_', ' ');

test('the factors are the dimensions with two or more values, models first and folds last (#730)', () => {
  const factors = gridFactors({ models: 3, lists: { lr: 2, batch_size: 2, epochs: 1 }, folds: 2 });
  assert.deepEqual(factors.map((f) => f.name), ['model', 'batch_size', 'lr', 'fold']);
  assert.equal(trainingsOf(factors), 24);
  assert.equal(trainingsOf(gridFactors({ models: 1, lists: { lr: 1 }, folds: 1 })), 1);
});

test('the count sentence names every factor and omits the ones equal to 1 (#730)', () => {
  assert.equal(countText(gridFactors({ models: 3, lists: { lr: 2, batch_size: 2 }, folds: 1 }), name), '12 trainings = 3 models × 2 values of batch size × 2 values of lr');
  assert.equal(countText(gridFactors({ models: 3, lists: {}, folds: 2 }), name), '6 trainings = 3 models × 2 folds');
  assert.equal(countText(gridFactors({ models: 2, lists: {}, folds: 1 }), name), '2 trainings');
});

test('the level warns from 40 and refuses above 50, or the limits the server sends (#730)', () => {
  assert.equal(levelOf(39, DEFAULT_LIMITS), 'ok');
  assert.equal(levelOf(40, DEFAULT_LIMITS), 'warn');
  assert.equal(levelOf(50, DEFAULT_LIMITS), 'warn');
  assert.equal(levelOf(51, DEFAULT_LIMITS), 'over');
  assert.equal(levelOf(11, { max: 12, warn_at: 10 }), 'warn');
});

test('durations are rounded and the estimate is a range with its basis (#730)', () => {
  const plan = { valid: true, count: 12, epochs: 600, download_mb: 33.4, estimate: { seconds: 5400, seconds_low: 4300, seconds_high: 7000, basis: 'history', runs: 3 } };
  assert.equal(estimateText(plan), 'Time: 1 h 10 min to 1 h 55 min (3 earlier) · 33.4 MB');
  assert.equal(estimateText({ ...plan, estimate: { ...plan.estimate, basis: 'similar' } }).startsWith('Rough time'), true);
  assert.equal(estimateText({ ...plan, estimate: null, download_mb: 0 }), '12 trainings, up to 600 epochs');
  assert.equal(estimateText({ valid: false }), '');
  assert.equal(estimateText(null), '');
});

test('a selection that favours rare classes twice is said, for every training or some of a grid (#884)', () => {
  assert.equal(doubleCompensationText({ valid: true, count: 1, double_compensation: 1 }).startsWith('Balanced sampling and inverse class weights'), true);
  assert.equal(doubleCompensationText({ valid: true, count: 6, double_compensation: 2 }), '2 of the 6 trainings use rebalanced sampling and inverse class weights together: they favour rare classes twice.');
  assert.equal(doubleCompensationText({ valid: true, count: 6, double_compensation: 0 }), '');
  assert.equal(doubleCompensationText({ valid: false, count: 1, double_compensation: 1 }), '');
});

test('gridFactors and countText: a random search counts the combinations it draws in place of the lists (#968)', () => {
  const factors = gridFactors({ models: 2, lists: {}, folds: 1, trials: 10 });
  assert.deepEqual(factors, [{ name: 'model', count: 2 }, { name: 'trials', count: 10 }]);
  assert.equal(countText(factors, (n) => n), '20 trainings = 2 models × 10 combinations drawn');
});

test('the estimated time alone is the range of the plan, or nothing without one', async () => {
  const { estimateRange } = await import('../../../../src/activelabel/web/static/js/cv/training/grid_plan.js');
  setMessages({ 'tr.est_min': '{m} min', 'tr.est_range': '{low} to {high}', 'tr.est_under_minute': 'under 1 min' }, 'en');
  assert.equal(estimateRange({ valid: true, estimate: { seconds: 286, seconds_low: 214, seconds_high: 372 } }), '4 min to 6 min');
  assert.equal(estimateRange({ valid: true, estimate: null }), '');
  assert.equal(estimateRange({ valid: false, estimate: { seconds: 10 } }), '');
  assert.equal(estimateRange(null), '');
});
