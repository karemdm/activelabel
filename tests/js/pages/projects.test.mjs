import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="new-project-slot"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, sessionStorage: window.sessionStorage, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { SORT_KEY, VIEW_KEY, filterProjects, initProjects, loadCardDetails, modelLine, nextStep, projectCard, projectSteps, sortProjects } = await import('../../../src/activelabel/web/static/js/pages/projects.js');

setMessages({
  'projects.empty_title': 'No projects yet', 'task.detection': 'Detection', 'project.images': 'Images', 'projects.classes': 'Classes', 'projects.targets': 'Targets',
  'projects.model': 'Current model', 'projects.next': 'Next: {step}', 'projects.steps_done': '{n} of {total} steps done',
  'step.images': 'Images', 'step.annotations': 'Annotations', 'step.curation': 'Curation', 'step.datasets': 'Data split',
  'step.training': 'Training', 'step.models': 'Models', 'tr.metric.map50': 'mAP50', 'task.classification': 'Classification',
  'projects.ev_created': 'Project created', 'projects.ev_dataset': 'Data version {n} created', 'projects.ev_run_done': 'Training {n} finished',
  'projects.ev_run_failed': 'Training {n} failed', 'projects.jobs_none': 'No job is running.', 'projects.job_project_deleted': '(deleted)', 'job.kind.training': 'Training', 'queue.running': 'Running', 'queue.waiting': 'Waiting',
  'projects.col_updated': 'Updated', 'projects.rename': 'Rename', 'projects.edit_description': 'Edit description', 'projects.export': 'Export', 'projects.delete': 'Delete', 'projects.open': 'Open', 'projects.settings': 'Settings', 'projects.all': 'All', 'projects.view_list': 'List', 'projects.view_grid': 'Blocks', 'projects.new': 'New project', 'projects.shown': '{n} of {total} projects',
}, 'en');

/** Runs initProjects in a fresh #projects-root with the API answering `projects`. */
async function render(projects) {
  const page = document.getElementById('projects-root');  // a page that already has one (a browser run)
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'projects-root';
  document.body.appendChild(root);
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(projects) });
  try {
    await initProjects();
  } finally {
    globalThis.fetch = real;
    root.remove();
    if (page) page.id = 'projects-root';
  }
  return root;
}

test('without projects the home page invites to create or import one', async () => {
  const root = await render([]);
  assert.equal(root.querySelector('h2').textContent, 'No projects yet');
  assert.ok(root.querySelector('.ds-empty.card'));
  assert.equal(root.querySelector('.new-project-menu').textContent, 'New project ▾');
  assert.ok(root.querySelector('.link-btn'));
  /* one primary on the page: the header's New project hides */
  assert.equal(document.getElementById('new-project-slot').hidden, true);
  document.getElementById('new-project-slot').hidden = false;
});

test('a failed load shows an error state, not an empty home', async () => {
  const root = document.createElement('div');
  root.id = 'projects-root';
  document.body.appendChild(root);
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
  try {
    await initProjects();
  } finally {
    globalThis.fetch = real;
    root.remove();
  }
  assert.ok(root.querySelector('.error-state[role="alert"]'));
  assert.equal(root.querySelector('.ds-empty'), null);
});

test('#862: each card links to its project and shows its numbers without repeating the label', async () => {
  const root = await render([
    { id: 1, name: 'Cats', task: 'detection', classes: ['cat', 'dog'], counts: { active: 1240, annotated: 1, analyzed: 1240, with_issues: 3 }, created: '2026-01-02T00:00:00' },
    { id: 2, name: 'Empty', task: 'detection', counts: {}, created: '2026-01-02T00:00:00' },
  ]);
  root.querySelector('.pl-view [data-view="grid"]').click();
  const cards = root.querySelectorAll('.project-card');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].querySelector('.pc-link').getAttribute('href'), '/projects/1');
  assert.equal(cards[0].querySelector('h2').textContent, 'Cats');
  assert.ok(cards[0].querySelector('.badge.task-detection'));
  assert.deepEqual([...cards[0].querySelectorAll('.pc-meta dd')].map((d) => d.textContent), ['1,240', '2', '—']);
  assert.equal(cards[0].querySelectorAll('.pc-cover .pc-media').length, 3);
  /* images done, annotations done, curation needs attention: the next step is curation */
  assert.equal(cards[0].querySelector('.pc-steps').getAttribute('aria-label'), '2 of 6 steps done');
  assert.equal(cards[0].querySelector('.pc-next').getAttribute('href'), '/projects/1#curation');
  assert.equal(cards[0].querySelector('.pc-next').textContent, 'Next: Curation');
  assert.equal(cards[1].querySelector('.pc-next').getAttribute('href'), '/projects/2#images');
  /* no card makes a new project: the header's menu does (#1385) */
  assert.equal(root.querySelector('.pc-new'), null);
  assert.equal(projectCard({ id: 3, name: 'x', task: 'detection', description: 'About' }).querySelector('.project-desc').textContent, 'About');
});

test('#1571: the menu of a card has the same actions as the row (open, rename, description, export, settings, delete)', () => {
  const card = projectCard({ id: 4, name: 'Birds', task: 'detection' });
  document.body.appendChild(card);
  card.querySelector('.pc-title [aria-haspopup="menu"]').click();
  const items = [...card.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent);
  assert.equal(items.length, 6);
  assert.ok(items.includes('Rename') && items.includes('Export') && items.includes('Delete'));
  assert.ok(card.querySelector('.menu-item.is-danger'));
  card.remove();
});

test('#862: the steps, the next one and the model line', () => {
  const p = { counts: { active: 3, annotated: 3 } };
  assert.deepEqual(projectSteps(p, { datasetCount: 1, runCount: 2, runActive: 1, modelCount: 0 }).map((s) => s.state), ['done', 'todo', 'done', 'done', 'busy', 'todo']);   // Explore aside (#1397)
  assert.equal(nextStep(projectSteps(p)), 'curation');
  assert.equal(nextStep([{ step: 'images', state: 'done' }]), '');
  const models = [{ number: 2, metric: 'map50', results: { val: { map50: 0.81234 } } }, { number: 3, metric: 'map50' }];
  assert.equal(modelLine({ models, current: 2 }), '#2 · mAP50 0.812');
  assert.equal(modelLine({ models, current: 3 }), '#3');
  assert.equal(modelLine({ models, current: null }), '');
});

test('#862: once in view a card gets its cover, its model and the last three steps; a failed read keeps the card', async () => {
  const p = { id: 5, name: 'Bees', task: 'detection', counts: { active: 2, annotated: 2, analyzed: 2 } };
  const card = projectCard(p);
  const answers = {
    '/api/projects/5/images': { total: 2, items: [{ id: 'a1' }, { id: 'a2' }] },
    '/api/projects/5/datasets': { versions: [{ version: 1 }] },
    '/api/projects/5/models': { models: [{ number: 1, metric: 'map50', results: { val: { map50: 0.5 } } }], current: 1 },
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = answers[url.split('?')[0]];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 500, text: async () => JSON.stringify(body ?? {}) };
  };
  try {
    await loadCardDetails(p, card);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual([...card.querySelectorAll('.pc-media img')].map((i) => i.getAttribute('src')), ['/api/projects/5/images/a1/thumb', '/api/projects/5/images/a2/thumb']);
  assert.equal(card.querySelector('.pc-model dd').textContent, '#1 · mAP50 0.500');
  /* the runs failed: training stays to do, and it is the next step */
  assert.equal(card.querySelector('.pc-steps').getAttribute('aria-label'), '5 of 6 steps done');
  assert.equal(card.querySelector('.pc-next').getAttribute('href'), '/projects/5#training');
});

const SAMPLE = [
  { id: 1, name: 'Gatos', task: 'detection', counts: { active: 10, annotated: 4 }, created: '2026-01-01T00:00:00', updated: '2026-03-01T00:00:00' },
  { id: 2, name: 'abelhas', task: 'classification', description: 'Colmeia', counts: { active: 30, annotated: 30 }, created: '2026-02-01T00:00:00' },
  { id: 3, name: 'Cães', task: 'detection', counts: {}, created: '2026-01-15T00:00:00' },
];

test('#862: the search ignores accents and case and also finds the type, the description and #id', () => {
  const ids = (list) => list.map((p) => p.id);
  assert.deepEqual(ids(filterProjects(SAMPLE, { query: 'caes' })), [3]);
  assert.deepEqual(ids(filterProjects(SAMPLE, { query: 'COLMEIA' })), [2]);
  assert.deepEqual(ids(filterProjects(SAMPLE, { query: 'detection' })), [1, 3]);
  assert.deepEqual(ids(filterProjects(SAMPLE, { query: '#2' })), [2]);
  assert.deepEqual(ids(filterProjects(SAMPLE, { task: 'detection', query: 'gat' })), [1]);
  assert.deepEqual(ids(filterProjects(SAMPLE, {})), [1, 2, 3]);
});

test('#862: the orders of the list', () => {
  const ids = (sort) => sortProjects(SAMPLE, sort).map((p) => p.id);
  assert.deepEqual(ids('updated'), [1, 2, 3]);
  assert.deepEqual(ids('created'), [2, 3, 1]);
  assert.deepEqual(ids('name'), [2, 3, 1]);
  assert.deepEqual(ids('images'), [2, 1, 3]);
  assert.deepEqual(SAMPLE.map((p) => p.id), [1, 2, 3]);  // the list itself is not sorted in place
});

test('#862/#1384: the toolbar filters by type and search, keeps the order for the session and switches the view', async () => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  const root = await render(SAMPLE);
  const names = () => [...root.querySelectorAll('.project-grid .project-card h2')].map((h) => h.textContent);
  root.querySelector('.pl-view [data-view="grid"]').click();  // the page opens in List; these checks are on the blocks
  const chips = [...root.querySelectorAll('.pl-chips .chip-btn')];
  assert.deepEqual(chips.map((c) => c.textContent), ['All3', 'Classification1', 'Detection2']);
  assert.equal(chips[0].getAttribute('aria-pressed'), 'true');
  chips[2].click();
  assert.deepEqual(names(), ['Gatos', 'Cães']);
  assert.equal(chips[2].getAttribute('aria-pressed'), 'true');
  assert.equal(root.querySelector('.pl-status').textContent, '2 of 3 projects');
  const search = root.querySelector('#projects-search');
  search.value = 'zzz';
  search.dispatchEvent(new window.Event('input'));
  assert.deepEqual(names(), []);
  assert.equal(root.querySelector('.pl-none').hidden, false);
  root.querySelector('.pl-none button').click();
  assert.equal(search.value, '');
  assert.equal(names().length, 3);
  assert.equal(root.querySelector('.pl-none').hidden, true);
  const sort = root.querySelector('#projects-sort');
  sort.value = 'name';
  sort.dispatchEvent(new window.Event('change'));
  assert.deepEqual(names(), ['abelhas', 'Cães', 'Gatos']);
  assert.equal(window.sessionStorage.getItem(SORT_KEY), 'name');
  assert.equal(window.localStorage.getItem(VIEW_KEY), 'grid');  // the view lasts for the browser, the order for the session
  assert.equal(window.sessionStorage.getItem(VIEW_KEY), null);
  assert.deepEqual([...root.querySelectorAll('.pl-view button')].map((b) => b.textContent), ['List', 'Blocks']);
  /* a new visit in the same session starts with the same order and view */
  const again = await render(SAMPLE);
  assert.equal(again.querySelector('#projects-sort').value, 'name');
  assert.equal(again.querySelector('.pt-panel').hidden, true);
  assert.equal(again.querySelector('.pl-view [data-view="grid"]').getAttribute('aria-pressed'), 'true');
  window.sessionStorage.clear();
  window.localStorage.clear();
});

test('#1383: the page opens in List mode as a table; the head sorts and the order select only belongs to the blocks', async () => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  const root = await render(SAMPLE);
  assert.equal(root.querySelector('.project-grid').hidden, true);
  const names = () => [...root.querySelectorAll('.pt-table tbody .pt-link')].map((a) => a.textContent);
  assert.deepEqual(names(), ['Gatos', 'abelhas', 'Cães']);  // last updated first (the creation date when never updated)
  assert.equal(root.querySelector('th[aria-sort]').textContent, 'Updated');
  root.querySelector('.dt-sort[data-sort="name"]').click();
  assert.deepEqual(names(), ['abelhas', 'Cães', 'Gatos']);
  assert.equal(root.querySelector('th[aria-sort]').getAttribute('aria-sort'), 'ascending');
  root.querySelector('.pl-chips .chip-btn[data-task="classification"]').click();
  assert.deepEqual(names(), ['abelhas']);
  assert.ok(root.querySelector('.pl-toolbar').classList.contains('is-list'));
  window.sessionStorage.clear();
  window.localStorage.clear();
});

test('#1390: the page shows only the toolbar and the collection, without the KPI strip', async () => {
  const root = await render(SAMPLE);
  assert.equal(root.querySelector('.pl-jobs'), null);
  assert.equal(root.querySelector('.pl-feed'), null);
  assert.equal(root.querySelector('.pl-activity'), null);
  assert.equal(root.querySelector('.ws-stats'), null);
  assert.ok(root.querySelector('.pl-toolbar'));
  assert.ok(root.querySelector('.project-grid'));
});

test('#1053: the card of a regression project counts targets, not classes', () => {
  const labels = (task) => [...projectCard({ id: 5, name: 'Age', task, classes: ['age', 'height'] }).querySelectorAll('.pc-meta dt')].map((n) => n.textContent);
  assert.ok(labels('regression').includes('Targets'));
  assert.ok(!labels('regression').includes('Classes'));
  assert.ok(labels('detection').includes('Classes'));
});

/** Opens the page with a fetch that counts the calls by path, lets the reads settle and returns the root and the counts. */
async function renderCounting(projects) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url).split('?')[0]);
    const body = url === '/api/projects' ? projects : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const page = document.getElementById('projects-root');
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'projects-root';
  document.body.appendChild(root);
  try {
    await initProjects();
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    globalThis.fetch = real;
  }
  return { root, calls, reads: () => calls.filter((c) => c !== '/api/projects'), done: () => { root.remove(); if (page) page.id = 'projects-root'; } };
}

test('#1600: List reads 3 things per project; Blocks adds the cover only; going back and forth reads nothing again', async () => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  const list = await renderCounting(SAMPLE);
  assert.equal(list.reads().length, 9);
  assert.ok(list.reads().every((c) => !c.endsWith('/images')));
  assert.equal(new Set(list.reads()).size, 9);
  window.localStorage.setItem(VIEW_KEY, 'grid');
  const blocks = await renderCounting(SAMPLE);
  assert.equal(blocks.reads().length, 12);   // 3 reads + the cover, once per card, not twice
  assert.equal(blocks.reads().filter((c) => c.endsWith('/images')).length, 3);
  const before = blocks.calls.length;
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('no new read expected'); };
  try {
    blocks.root.querySelector('.pl-view [data-view="list"]').click();
    blocks.root.querySelector('.pl-view [data-view="grid"]').click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(blocks.calls.length, before);
  list.done();
  blocks.done();
  window.localStorage.clear();
});
