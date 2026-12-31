import test from 'node:test';
import assert from 'node:assert/strict';

const { PAGE, STATUSES, filtersHref, historyPath, readFilters } = await import('../../../src/activelabel/web/static/js/pages/activity_filters.js');

test('the filters are read from the query; an unknown chip or project falls back to all', () => {
  assert.deepEqual(readFilters(''), { status: 'all', project: '' });
  assert.deepEqual(readFilters('?status=running&project=3'), { status: 'running', project: '3' });
  assert.deepEqual(readFilters('?status=nope&project=abc'), { status: 'all', project: '' });
  assert.deepEqual(STATUSES, ['all', 'running', 'done', 'failed', 'versions']);
});

test('the old tab addresses open the chips that replaced them, and an explicit chip wins', () => {
  assert.equal(readFilters('', '#running').status, 'running');
  assert.equal(readFilters('', '#history').status, 'all');
  assert.equal(readFilters('?status=done', '#running').status, 'done');
  assert.equal(readFilters('', '#other').status, 'all');
});

test('the address leaves out what is the default', () => {
  assert.equal(filtersHref({ status: 'all', project: '' }), '/activity');
  assert.equal(filtersHref({ status: 'failed', project: '' }), '/activity?status=failed');
  assert.equal(filtersHref({ status: 'running', project: '3' }), '/activity?status=running&project=3');
});

test('each chip asks the server for its own events', () => {
  assert.equal(historyPath({ status: 'all', project: '' }, 0), `/activity/history?limit=${PAGE}&offset=0&hide_internal=true`);
  assert.equal(historyPath({ status: 'done', project: '2' }, 50), `/activity/history?limit=${PAGE}&offset=50&hide_internal=true&status=done&project=2`);
  assert.match(historyPath({ status: 'failed', project: '' }, 0), /status=stopped/);
  assert.match(historyPath({ status: 'versions', project: '' }, 0), /type=version/);
});
