import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { LOWER_IS_BETTER, modelQuality, qualityWarning, qualityWarnings } = await import('../../../../src/activelabel/web/static/js/cv/common/model_quality.js');

setMessages({ 'quality.weak': 'Low {metric} {value}', 'quality.unknown': 'No result', 'quality.unknown_named': 'No result for {names}', 'tr.metric.map50_95': 'mAP' }, 'en');

test('modelQuality: weak under the limit, unknown without a result, fine otherwise', () => {
  assert.equal(modelQuality({ metric: 'map50_95', value: 0.008 }), 'weak');
  assert.equal(modelQuality({ metric: 'accuracy', value: 0.8 }), null);
  assert.equal(modelQuality({ metric: 'map50_95', value: null }), 'unknown');
  assert.equal(modelQuality({}), 'unknown');
  assert.equal(modelQuality({ metric: 'rmse', value: 5 }), null);
  assert.equal(modelQuality(null), null);
  assert.deepEqual(LOWER_IS_BETTER, ['loss', 'mae', 'rmse', 'mae_norm', 'rmse_norm']);   // the error metrics, as in catalog.LOWER_IS_BETTER (and the loss)
});

test('qualityWarning shows the metric and value; qualityWarnings names the model when there are several', () => {
  assert.equal(qualityWarning({ metric: 'map50_95', value: 0.008 }), 'Low mAP 0.008');
  assert.equal(qualityWarning({ metric: 'accuracy', value: 0.9 }), '');
  assert.equal(qualityWarning({ metric: 'accuracy' }, 'm1'), 'm1: No result');
  const ok = { metric: 'accuracy', value: 0.9 };
  assert.equal(qualityWarnings([['m1', ok]]), '');
  assert.equal(qualityWarnings([['m1', ok], ['m2', {}]]), 'No result for m2');
  assert.equal(qualityWarnings([['m2', {}], ['m4', {}], ['m1', ok]]), 'No result for m2, m4', 'one sentence for the models with no result (#3203)');
  assert.equal(qualityWarnings([['m2', {}], ['m3', { metric: 'map50_95', value: 0.1 }]]), 'No result for m2 m3: Low mAP 0.100');
});

test('the warning names the validation result: `value` of a model card is its best validation score, as the Validation column of Models', async () => {
  const fs = await import('node:fs');
  for (const lang of ['en', 'pt']) {
    const texts = JSON.parse(fs.readFileSync(new URL(`../../../../src/activelabel/i18n/${lang}.json`, import.meta.url), 'utf8'));
    setMessages(texts, lang);
    assert.match(qualityWarning({ metric: 'map50_95', value: 0.1 }), lang === 'en' ? /validation/ : /validação/);
    assert.match(qualityWarning({ metric: 'map50_95' }), lang === 'en' ? /validation/ : /validação/);
  }
  setMessages({ 'quality.weak': 'Low {metric} {value}', 'quality.unknown': 'No result', 'tr.metric.map50_95': 'mAP' }, 'en');
});
