import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../helpers/wait.mjs';

const { window } = new JSDOM(`<!doctype html><html><body>
  <button type="button" id="search-toggle">Search</button><button type="button" id="other">Other</button>
</body></html>`, { url: 'http://localhost/projects/7' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, location: window.location, CustomEvent: window.CustomEvent,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
/* jsdom has no modal dialogs: enough of one for the window to open and close */
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() {
  if (!this.hasAttribute('open')) return;
  this.removeAttribute('open');
  this.dispatchEvent(new window.Event('close'));
};
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { ASK_DELAY, SEARCH_LIMIT, fold, initSearch, searchItems } = await import('../../../src/activelabel/web/static/js/shell/search.js');
const { PANEL_OPEN } = await import('../../../src/activelabel/web/static/js/shell/sidebar.js');

setMessages({
  'step.images': 'Images', 'step.annotations': 'Annotations', 'step.curation': 'Curation', 'step.datasets': 'Datasets',
  'step.training': 'Training', 'step.models': 'Models', 'search.step_of': 'Step of {project}', 'search.none': 'Nothing found with that name.', 'search.count_one': '{n} result', 'search.count_other': '{n} results',
  'search.task': 'Task', 'search.run_hint': 'Training run', 'search.page': 'Page', 'search.image': 'Image', 'search.action_of': 'Action of {project}',
  'nav.activity': 'Activity', 'nav.settings': 'Settings', 'step.settings': 'Project settings', 'tr.new': 'New run', 'pre.tab': 'Pre-annotate', 'ds.export': 'Export',
  'search.kw_activity': 'activities jobs queue', 'search.kw_settings': 'config preferences', 'search.kw_train': 'train training start',
  'projects.new': 'New project', 'search.import': 'Import project', 'trash.title': 'Trash', 'sim.title': 'Similarity map',
  'search.kw_new_project': 'new project create', 'search.kw_import': 'import cvat zip', 'search.kw_trash': 'trash deleted restore', 'search.kw_map': 'map compute clusters',
  'search.queue': 'Activities running now', 'common.close': 'Close', 'search.kind_page': 'Page', 'search.kind_step': 'Step', 'search.kind_project': 'Project',
  'search.kind_task': 'Task', 'search.kind_run': 'Training run', 'search.kind_image': 'Image', 'search.kind_action': 'Command',
  'search.kw_preannotate': 'preannotate model', 'search.kw_export': 'export download coco yolo', 'tr.run_n': 'Run {n}', 'md.saved_as': 'Model m{n}',
}, 'en');

const PROJECTS = [
  { id: 7, name: 'Cats', task: 'detection' },
  { id: 8, name: 'Pães e bolos', task: 'classification' },
  { id: 9, name: 'Street trains', task: 'detection' },
];
/* the API answers the list of projects, the tasks and the runs that have the text */
const ASKED = [];
const TASKS = [{ id: 3, name: 'Lote 03' }, { id: 4, name: 'Lote 04' }];
const IMAGES = [{ id: 'abc123', name: 'img_00042.jpg' }];
const RUNS = [{ number: 2, name: 'yolo', model_number: 1 }, { number: 12, name: '', model_number: null }];
globalThis.fetch = async (url) => {
  ASKED.push(String(url));
  const body = String(url).includes('/tasks?') ? { tasks: TASKS } : String(url).includes('/runs?') ? { runs: RUNS } : String(url).includes('/images?') ? { items: IMAGES } : PROJECTS;
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};
const STEPS = ['images', 'annotations', 'curation', 'datasets', 'training', 'models'];
const taskLabel = (task) => ({ detection: 'Detection', classification: 'Classification' }[task]);
const OPTIONS = { projectId: '7', steps: STEPS, taskLabel };
const search = initSearch(OPTIONS);

test('fold compares names without case, accents or the spaces around them', () => {
  assert.equal(fold('  Pães '), 'paes');
  assert.equal(fold(null), '');
});

test('with nothing typed: the steps of the project on screen, then the projects', () => {
  const items = searchItems(PROJECTS, '', OPTIONS);
  assert.equal(items.length, SEARCH_LIMIT);
  assert.deepEqual(items.slice(0, 2).map((i) => [i.kind, i.label, i.hint, i.href]), [
    ['step', 'Images', 'Step of Cats', '/projects/7#images'],
    ['step', 'Annotations', 'Step of Cats', '/projects/7#annotations'],
  ]);
  assert.deepEqual(items.slice(6).map((i) => [i.kind, i.label, i.hint, i.href]), [
    ['project', 'Cats', 'Detection', '/projects/7'],
    ['project', 'Pães e bolos', 'Classification', '/projects/8'],
  ]);
  /* away from a project there are no steps to find */
  assert.deepEqual(searchItems(PROJECTS, '', { steps: STEPS }).map((i) => i.kind), ['project', 'project', 'project']);
});

test('a name that starts with the text comes first; accents and case do not matter', () => {
  assert.deepEqual(searchItems(PROJECTS, 'tra', { ...OPTIONS, projectId: 7 }).map((i) => i.label), ['Training', 'Trash', 'Street trains', 'New run']);   // the action to train is found by its word "train"
  assert.deepEqual(searchItems(PROJECTS, 'PAES').map((i) => i.href), ['/projects/8']);
  assert.deepEqual(searchItems(PROJECTS, 'zebra', OPTIONS), []);
});

test('a project is also found by its #id and by its type, like in the list of projects', () => {
  assert.deepEqual(searchItems(PROJECTS, '#8').map((i) => i.href), ['/projects/8']);
  assert.deepEqual(searchItems(PROJECTS, 'detec').map((i) => i.href), ['/projects/7', '/projects/9']);
  assert.deepEqual(searchItems(PROJECTS, '8').map((i) => i.href), []);   // a lone digit is not an id: it only matches names
});

test('#3582: the pages of the side menu, the settings of the project and its actions are found by name or by their words', () => {
  const find = (text, options = OPTIONS) => searchItems(PROJECTS, text, options).map((i) => [i.kind, i.label, i.hint, i.href]);
  assert.deepEqual(find('activ'), [['page', 'Activity', 'Page', '/activity'], ['action', 'Activities running now', '', '']]);
  assert.deepEqual(find('config'), [
    ['step', 'Project settings', 'Step of Cats', '/projects/7#settings'], ['page', 'Settings', 'Page', '/settings'],
  ]);
  assert.deepEqual(find('train').filter(([kind]) => kind === 'action'), [['action', 'New run', 'Action of Cats', '/projects/7#training']]);
  assert.deepEqual(find('coco'), [['action', 'Export', 'Action of Cats', '/projects/7#datasets']]);
  assert.deepEqual(find('preannotate'), [['action', 'Pre-annotate', 'Action of Cats', '/projects/7#annotations/preannotate']]);
  /* away from a project: the pages only, no settings or actions of a project */
  assert.deepEqual(find('config', { steps: STEPS }), [['page', 'Settings', 'Page', '/settings']]);
  assert.deepEqual(find('export', { steps: STEPS }), []);
});

test('Ctrl K opens the window over the page, the arrows move, Enter opens the step of the page on screen', async () => {
  const other = document.getElementById('other');
  other.focus();
  let opened = null;
  document.addEventListener(PANEL_OPEN, (e) => { opened = e.detail.panel; }, { once: true });
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
  assert.ok(search.palette.open);
  assert.equal(opened, 'search');
  const input = search.palette.querySelector('[role="combobox"]');
  assert.equal(document.activeElement, input);
  await settle();   // the projects arrive
  input.value = 'cur';
  input.dispatchEvent(new window.Event('input'));
  const options = search.palette.querySelectorAll('[role="option"]');
  assert.equal(options.length, 1);
  assert.equal(input.getAttribute('aria-activedescendant'), options[0].id);
  assert.equal(options[0].getAttribute('aria-selected'), 'true');
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.equal(search.palette.open, false);
  assert.equal(location.hash, '#curation');
  assert.equal(document.activeElement, other);   // the keyboard goes back where it was
});

test('the arrows go round the results and a name with no match says so', async () => {
  document.getElementById('search-toggle').click();
  assert.ok(search.palette.open);
  const input = search.palette.querySelector('[role="combobox"]');
  input.value = 'a';
  input.dispatchEvent(new window.Event('input'));
  const count = search.palette.querySelectorAll('[role="option"]').length;
  assert.ok(count > 1);
  assert.equal(search.palette.querySelector('.search-count[role="status"]').textContent, `${count} results`, '#3855, #4054: a line says how many results there are');
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp' }));
  assert.equal(search.palette.querySelector('[aria-selected="true"]').id, `search-opt-${count - 1}`);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown' }));
  assert.equal(search.palette.querySelector('[aria-selected="true"]').id, 'search-opt-0');
  input.value = 'zebra';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(search.palette.querySelector('.search-empty').textContent, 'Nothing found with that name.');
  assert.equal(search.palette.querySelector('.search-empty').getAttribute('role'), 'status', '#3855: a screen reader says it');
  assert.equal(search.palette.querySelector('.search-count[role="status"]').textContent, '', 'no count when nothing was found');
  search.palette.close();
});

test('the tasks and runs of the project on screen are found by the server after a short wait, never for an empty field', async () => {
  await new Promise((resolve) => { setTimeout(resolve, ASK_DELAY + 50); });   // the earlier tests' waits end
  ASKED.length = 0;
  document.getElementById('search-toggle').click();
  const input = search.palette.querySelector('[role="combobox"]');
  await settle();
  assert.ok(!ASKED.some((u) => u.includes('/tasks?')), 'nothing is asked while the field is empty');
  input.value = 'lote';
  input.dispatchEvent(new window.Event('input'));
  input.value = 'lote 0';
  input.dispatchEvent(new window.Event('input'));   // the first key's request is dropped: one request per pause
  assert.equal(search.palette.querySelector('.search-empty').hidden, true, 'no "nothing found" while the server answers');
  await until(() => search.palette.querySelectorAll('.is-task').length === 2);
  const asked = ASKED.filter((u) => u.includes('/tasks?'));
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^\/api\/projects\/7\/tasks\?q=lote\+0&limit=3&jobs=false&remote_state=false$/);
  const labels = [...search.palette.querySelectorAll('[role="option"]')].map((li) => [li.className.match(/is-(\w+)/)[1], li.textContent]);
  assert.deepEqual(labels, [
    ['task', 'Lote 03Task'], ['task', 'Lote 04Task'], ['run', 'Run 2 · yoloModel m1Training run'], ['run', 'Run 12Training run'], ['image', 'img_00042.jpgImage'],
  ]);
  assert.equal(search.palette.querySelector('.is-task .search-opt-label').getAttribute('translate'), 'no');
  assert.equal(search.palette.querySelector('.is-image .search-opt-label').getAttribute('translate'), 'no');
  search.palette.close();
});

test('#3764: New project, Import project, Trash, Map are found, and theme and language are not by their name and words', () => {
  const find = (text, options = OPTIONS) => searchItems(PROJECTS, text, options).map((i) => [i.label, i.href]);
  assert.deepEqual(find('new project'), [['New project', '/projects/new']]);
  assert.deepEqual(find('import'), [['Import project', '/projects/import']]);
  assert.deepEqual(find('trash'), [['Trash', '/settings#trash']]);
  assert.deepEqual(find('map'), [['Similarity map', '/projects/7#curation']]);
  assert.deepEqual(find('map', {}), [], 'the map belongs to a project on screen');
  assert.deepEqual(find('theme'), [], 'theme and language are changed in Settings, not found here (#3956)');
  assert.deepEqual(find('language'), []);
});

test('#4054: one Esc closes the window with text typed, and the keyboard goes back where it was', () => {
  const other = document.getElementById('other');
  other.focus();
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
  const input = search.palette.querySelector('[role="combobox"]');
  assert.equal(input.getAttribute('type'), 'text', 'not type=search, where Esc only empties the field');
  input.value = 'cat';
  input.dispatchEvent(new window.Event('input'));
  const esc = new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  input.dispatchEvent(esc);
  assert.equal(search.palette.open, false);
  assert.ok(esc.defaultPrevented);
  assert.equal(document.activeElement, other);
});

test('#4054: Close is a visible button that closes the window', () => {
  document.getElementById('search-toggle').click();
  const close = search.palette.querySelector('.search-close');
  assert.equal(close.textContent, 'CloseEsc');
  close.click();
  assert.equal(search.palette.open, false);
});

test('#4054: each result says what it is, a command shows its keys, and no name carries a tip over the next result', async () => {
  document.getElementById('search-toggle').click();
  await settle();
  const input = search.palette.querySelector('[role="combobox"]');
  input.value = 'activ';
  input.dispatchEvent(new window.Event('input'));
  const rows = [...search.palette.querySelectorAll('[role="option"]')];
  assert.deepEqual(rows.map((r) => r.querySelector('.search-opt-kind').textContent), ['Page', 'Command']);
  assert.equal(rows[0].querySelector('.search-opt-hint'), null, 'the hint "Page" would only repeat what it is');
  assert.equal(rows[1].querySelector('.search-opt-keys').textContent, 'Alt+Q');
  assert.equal(search.palette.querySelector('.is-cut, .tip-row, [data-tip]'), null);
  input.value = 'cat';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(search.palette.querySelector('.is-project .search-opt-kind').textContent, 'Project');
  assert.equal(search.palette.querySelector('.is-project .search-opt-hint').textContent, 'Detection');
  /* the command opens the panel of the running activities, as Alt+Q */
  const queue = document.createElement('button');
  queue.id = 'queue-toggle';
  let opened = 0;
  queue.addEventListener('click', () => { opened += 1; });
  document.body.append(queue);
  input.value = 'activities running';
  input.dispatchEvent(new window.Event('input'));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.equal(search.palette.open, false);
  assert.equal(opened, 1);
  queue.remove();
});
