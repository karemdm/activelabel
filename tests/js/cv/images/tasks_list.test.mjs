import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/project/2?x=1#images/tasks' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { addRemote, headSort, pagePath, readJobs, readOpenTasks, readTaskQuery, withOpenTasks, SEARCH_DELAY, taskToolbar, TASKS_PAGE, withTaskQuery } = await import('../../../../src/activelabel/web/static/js/cv/images/tasks_list.js');

/** Answers every request with `body` and records the addresses asked. */
function serve(body) {
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, text: async () => JSON.stringify(body) }; };
  return asked;
}

test('readTaskQuery: defaults, and wrong values fall back to them', () => {
  assert.deepEqual(readTaskQuery(''), { q: '', progress: '', sort: '', desc: false, page: 0 });
  assert.deepEqual(readTaskQuery('?tq=lote&tprogress=done&tsort=name&tdesc=1&tpage=3'), { q: 'lote', progress: 'done', sort: 'name', desc: true, page: 2 });
  assert.deepEqual(readTaskQuery('?tprogress=nope&tpage=-4'), { q: '', progress: '', sort: '', desc: false, page: 0 });
  assert.equal(readTaskQuery('?tpage=x').page, 0);
});

test('withTaskQuery: writes the query, leaves the defaults out and keeps the rest of the address', () => {
  const href = withTaskQuery({ q: ' lote ', progress: 'todo', sort: 'name', desc: true, page: 1 });
  assert.equal(href, '/project/2?x=1&tq=lote&tprogress=todo&tsort=name&tdesc=1&tpage=2#images/tasks');
  assert.deepEqual(readTaskQuery(new URL(href, 'http://localhost').search), { q: 'lote', progress: 'todo', sort: 'name', desc: true, page: 1 });
  assert.equal(withTaskQuery({ q: '', progress: '', sort: '', desc: false, page: 0 }, `http://localhost${href}`), '/project/2?x=1#images/tasks');
});

test('pagePath: a page without jobs nor CVAT, with the search, filter and sort', () => {
  const plain = new URL(pagePath(4, readTaskQuery('')), 'http://localhost');
  assert.equal(plain.pathname, '/projects/4/tasks');
  assert.deepEqual(Object.fromEntries(plain.searchParams), { remote_state: 'false', jobs: 'false', offset: '0', limit: String(TASKS_PAGE) });
  const full = new URL(pagePath(4, { q: 'a b', progress: 'partial', sort: 'images', desc: true, page: 2 }), 'http://localhost').searchParams;
  assert.deepEqual([full.get('offset'), full.get('q'), full.get('progress'), full.get('sort'), full.get('desc')], [String(2 * TASKS_PAGE), 'a b', 'partial', 'images', 'true']);
});

test('headSort: no sort, ascending or descending', () => {
  assert.equal(headSort(readTaskQuery('')), null);
  assert.deepEqual(headSort({ q: '', progress: '', sort: 'name', desc: true, page: 0 }), { key: 'name', dir: 'descending' });
  assert.deepEqual(headSort({ q: '', progress: '', sort: 'jobs', desc: false, page: 0 }), { key: 'jobs', dir: 'ascending' });
});

test('addRemote: reads CVAT for the tasks of the page only and writes it on them; no tasks, no request', async () => {
  const asked = serve({ tasks: { 7: { cvat: { id: 70 }, remote: { state: 'ok' } } }, linked: true });
  assert.equal(await addRemote(2, [], false), false);
  assert.equal(asked.length, 0);
  const tasks = [{ id: 7 }, { id: 8 }];
  assert.equal(await addRemote(2, tasks, true), true);
  assert.equal(asked[0], '/api/projects/2/tasks/remote?ids=7%2C8&refresh=true');
  assert.deepEqual(tasks, [{ id: 7, cvat: { id: 70 }, remote: { state: 'ok' } }, { id: 8 }]);
});

test('readJobs: a page of jobs with their CVAT state', async () => {
  const asked = serve({ jobs: [{ n: 51 }], total: 60 });
  assert.deepEqual(await readJobs(2, 7, 50), { jobs: [{ n: 51 }], total: 60, count: 60 });
  const url = new URL(asked[0], 'http://localhost');
  assert.equal(url.pathname, '/api/projects/2/tasks/7/jobs');
  assert.deepEqual([url.searchParams.get('offset'), url.searchParams.get('remote_state')], ['50', 'true']);
});

test('readJobs asks for the job number and the progress that were typed (#2514)', async () => {
  const asked = serve({ jobs: [{ n: 110 }], total: 1, count: 120 });
  assert.deepEqual(await readJobs(2, 7, 0, { q: ' 110 ', progress: 'todo' }), { jobs: [{ n: 110 }], total: 1, count: 120 });
  const params = new URL(asked[0], 'http://localhost').searchParams;
  assert.deepEqual([params.get('q'), params.get('progress')], ['110', 'todo']);
});

test('the unfolded tasks live in the address and come back from it (#2514)', () => {
  assert.deepEqual(readOpenTasks('?topen=3,7,x,-1'), [3, 7]);
  assert.deepEqual(readOpenTasks(''), []);
  assert.equal(withOpenTasks(new Set([3, 7]), 'http://localhost/project/2?x=1#images/tasks'), '/project/2?x=1&topen=3%2C7#images/tasks');
  assert.equal(withOpenTasks([], 'http://localhost/project/2?topen=3#images/tasks'), '/project/2#images/tasks');
});

test('taskToolbar: starts from the query; typing waits a moment, the filter changes at once', async () => {
  const changes = [];
  const bar = taskToolbar({ q: 'old', progress: 'done', sort: '', desc: false, page: 0 }, (c) => changes.push(c));
  const search = bar.querySelector('#tasks-search');
  const progress = bar.querySelector('#tasks-progress');
  assert.equal(search.value, 'old');
  assert.equal(progress.value, 'done');
  search.value = 'lo';
  search.dispatchEvent(new Event('input'));
  search.value = 'lote';
  search.dispatchEvent(new Event('input'));
  assert.deepEqual(changes, []);
  await until(() => changes.length > 0, { message: 'the search is read after the pause' });
  assert.deepEqual(changes, [{ q: 'lote' }], 'one read for the whole word');
  progress.value = 'todo';
  progress.dispatchEvent(new Event('change'));
  assert.deepEqual(changes.at(-1), { progress: 'todo' });
});
