import test from 'node:test';
import assert from 'node:assert/strict';

const { clamp, percent, unit } = await import('../../../src/activelabel/web/static/js/shell/numbers.js');

test('clamp keeps a number inside its limits', () => {
  assert.equal(clamp(5, 0, 1), 1);
  assert.equal(clamp(-5, 0, 1), 0);
  assert.equal(clamp(0.4, 0, 1), 0.4);
  assert.equal(clamp(0, 0, 1), 0);
  assert.equal(clamp(1, 1, 12), 1);
});

test('percent rounds done over total to a whole number from 0 to 100', () => {
  assert.equal(percent(1, 3), 33);
  assert.equal(percent(2, 3), 67);
  assert.equal(percent(0, 10), 0);
  assert.equal(percent(10, 10), 100);
  assert.equal(percent(15, 10), 100, 'more done than the total stops at 100');
});

test('percent is 0 when the total is missing, zero or negative, and a missing done counts as 0', () => {
  assert.equal(percent(5, 0), 0);
  assert.equal(percent(5, null), 0);
  assert.equal(percent(5, undefined), 0);
  assert.equal(percent(5, -2), 0);
  assert.equal(percent(undefined, 4), 0);
  assert.equal(percent(null, 4), 0);
});

test('unit keeps a relative coordinate between 0 and 1, rounded to 6 places', () => {
  assert.equal(unit(1.5), 1);
  assert.equal(unit(-0.2), 0);
  assert.equal(unit('x'), 0);
  assert.equal(unit(0.12345678), 0.123457);
});
