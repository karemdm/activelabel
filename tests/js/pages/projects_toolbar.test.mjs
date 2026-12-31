import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, sessionStorage: window.sessionStorage, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { projectToolbar } = await import('../../../src/activelabel/web/static/js/pages/projects_toolbar.js');

setMessages({ 'projects.all': 'All', 'task.detection': 'Detection', 'task.classification': 'Classification', 'projects.sort_name': 'Name', 'projects.sort_updated': 'Updated', 'projects.view_list': 'List', 'projects.view_grid': 'Blocks', 'projects.sort': 'Sort', 'projects.sort_desc': 'Descending', 'projects.sort_asc': 'Ascending' }, 'en');

/** A toolbar over 3 projects (2 detection, 1 classification) and the calls of `onChange`. */
function make(over = {}) {
  const state = { query: '', task: '', page: 3, sort: 'updated', desc: true, view: 'list', ...over };
  const calls = [];
  const bar = projectToolbar({ tasks: { detection: 2, classification: 1 }, state, onChange: (refetch) => calls.push(refetch) });
  document.body.appendChild(bar.node);
  return { state, calls, bar };
}

test('#1956: the chips come from the totals of the server, each with its count', () => {
  const { bar } = make();
  assert.deepEqual([...bar.node.querySelectorAll('.chip-btn')].map((c) => c.textContent), ['All3', 'Classification1', 'Detection2']);
  bar.node.remove();
});

test('#2529: the chips are drawn again with the counts of the search; the chosen type stays even with none', () => {
  const { state, bar } = make({ task: 'classification' });
  bar.count({ detection: 1 });
  assert.deepEqual([...bar.node.querySelectorAll('.chip-btn')].map((c) => c.textContent), ['All1', 'Classification0', 'Detection1']);
  assert.equal(bar.node.querySelector('[data-task="classification"]').getAttribute('aria-pressed'), 'true');
  assert.equal(state.task, 'classification');
  bar.node.remove();
});

test('#1956: a type, an order or Enter in the search go back to page 1 and ask the server; the view only redraws', () => {
  const { state, calls, bar } = make();
  bar.node.querySelector('[data-task="detection"]').click();
  assert.deepEqual([state.task, state.page, calls.at(-1)], ['detection', 0, true]);
  state.page = 4;
  const sort = bar.node.querySelector('#projects-sort');
  sort.value = 'name';
  sort.dispatchEvent(new window.Event('change'));
  assert.deepEqual([state.sort, state.desc, state.page, calls.at(-1)], ['name', false, 0, true]);
  const search = bar.node.querySelector('#projects-search');
  search.value = 'gatos';
  search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.deepEqual([state.query, calls.at(-1)], ['gatos', true]);
  bar.node.querySelector('[data-view="grid"]').click();
  assert.deepEqual([state.view, calls.at(-1)], ['grid', false]);
  bar.node.remove();
});

test('#1956: typing waits for the next key, and reset clears the search and the type', async () => {
  const { state, calls, bar } = make({ query: 'x', task: 'detection' });
  const search = bar.node.querySelector('#projects-search');
  assert.equal(search.value, 'x');   // the search of the address is in the field
  search.value = 'ab';
  search.dispatchEvent(new window.Event('input'));
  search.value = 'abc';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(calls.length, 0);
  await until(() => calls.length > 0, { message: 'the search asks after the pause' });
  assert.deepEqual([calls.length, state.query], [1, 'abc']);   // one ask for the two keys
  bar.reset();
  assert.deepEqual([search.value, state.query, state.task, state.page], ['', '', '', 0]);
  state.sort = 'name';
  bar.sync();
  assert.equal(bar.node.querySelector('#projects-sort').value, 'name');
  bar.node.remove();
});

test('#4061: the compact order has a column and a ↓/↑ button that flips the direction, kept for the session', () => {
  const { state, calls, bar } = make({ page: 2 });
  const flip = bar.node.querySelector('#projects-sort-dir');
  assert.deepEqual([flip.textContent, flip.getAttribute('aria-label')], ['↓', 'Descending']);
  flip.click();
  assert.deepEqual([state.desc, state.page, calls.at(-1), flip.textContent, flip.getAttribute('aria-label')], [false, 0, true, '↑', 'Ascending']);
  assert.equal(window.sessionStorage.getItem('al-projects-dir'), 'asc');
  state.desc = true;
  bar.sync();
  assert.equal(flip.textContent, '↓', 'a click on a head of the table shows here too');
  assert.equal(bar.node.querySelector('label[for="projects-sort"]').textContent, 'Sort', 'the order says what it is');
  window.sessionStorage.clear();
  bar.node.remove();
});
