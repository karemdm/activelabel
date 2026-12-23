import test from 'node:test';
import assert from 'node:assert/strict';

const { isPrediction } = await import('../../../../src/activelabel/web/static/js/cv/common/labels.js');

test('a label with a model or a score (even 0) is a prediction; a plain label is not', () => {
  assert.equal(isPrediction({ label: 'x', model: 'm2' }), true);
  assert.equal(isPrediction({ label: 'x', score: 0 }), true);
  assert.equal(isPrediction({ label: 'x', score: 0.4, model: 'm1' }), true);
  assert.equal(isPrediction({ label: 'x' }), false);
  assert.equal(isPrediction({ label: 'x', score: null, model: null }), false);
});
