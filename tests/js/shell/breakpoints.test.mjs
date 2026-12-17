import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DRAWER_QUERY, MEDIUM_QUERY, SMALL_QUERY } from '../../../src/activelabel/web/static/js/shell/breakpoints.js';

test('the script queries use the documented breakpoints', () => {
  assert.equal(SMALL_QUERY, '(max-width: 767px)');
  assert.equal(DRAWER_QUERY, '(max-width: 960px)');
  assert.equal(MEDIUM_QUERY, '(max-width: 1279px)');
});
