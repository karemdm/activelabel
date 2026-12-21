import test from 'node:test';
import assert from 'node:assert/strict';

const limits = await import('../../../../src/activelabel/web/static/js/cv/common/limits.js');

test('the limits match the server', () => {
  assert.equal(limits.MAX_SEED, 2 ** 32 - 1);
  assert.equal(limits.MAX_VERSION_NOTE, 1000);
  assert.equal(limits.MAX_RUN_NAME, 80);
  assert.equal(limits.MAX_RUN_NOTE, 500);
  assert.equal(limits.MAX_MODEL_NOTE, 500);
});
