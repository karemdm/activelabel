import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../helpers/wait.mjs';
import { CAPABILITIES } from '../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body><p id="projects-count"></p><div id="new-project-slot"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, history: window.history, sessionStorage: window.sessionStorage, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initProjects, loadCover, modelLine, neighbourOf, nextStep, progressOf, projectCard, projectSteps } = await import('../../../src/activelabel/web/static/js/pages/projects.js');
const { SORT_KEY, VIEW_KEY } = await import('../../../src/activelabel/web/static/js/pages/projects_query.js');

setMessages({
  'onboarding.title': 'Get started in 3 steps', 'onboarding.create': 'Create my first project', 'projects.import_project': 'Import a project',
  'projects.empty_title': 'No projects yet', 'status.images_none': 'No images yet', 'task.detection': 'Detection', 'project.images': 'Images', 'projects.classes': 'Classes', 'projects.targets': 'Targets',
  'projects.model': 'Current model', 'projects.model_latest': 'latest', 'projects.next': 'Next: {step}', 'projects.steps_done': '{n} of {total} steps done',
  'step.images': 'Images', 'step.annotations': 'Annotations', 'step.curation': 'Curation', 'step.datasets': 'Data split',
  'step.training': 'Training', 'step.models': 'Models', 'tr.metric.map50': 'mAP50', 'task.classification': 'Classification',
  'projects.ev_created': 'Project created', 'projects.ev_dataset': 'Data version {n} created', 'projects.ev_run_done': 'Training {n} finished',
  'projects.ev_run_failed': 'Training {n} failed', 'projects.jobs_none': 'No job is running.', 'projects.job_project_deleted': '(deleted)', 'job.kind.training': 'Training', 'queue.running': 'Running', 'queue.waiting': 'Waiting',
  'projects.col_updated': 'Updated', 'projects.rename': 'Rename', 'projects.edit_description': 'Edit description', 'projects.export': 'Export', 'projects.delete': 'Delete', 'projects.settings': 'Settings', 'projects.all': 'All', 'projects.view_list': 'List', 'projects.view_grid': 'Blocks', 'projects.new': 'New project', 'projects.example_button': 'Example project', 'projects.import_project': 'Import a project',
  'projects.count_one': '{n} project', 'projects.count_other': '{n} projects', 'projects.count_found_one': '{shown} of {n} project', 'projects.count_found_other': '{shown} of {n} projects',
}, 'en');

const fold = (text) => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
/** The server's side of GET /projects?limit=...: search, type, order and page of `projects` (as the API does it). */
function pageOf(url, projects) {
  const params = new URLSearchParams(url.split('?')[1]);
  const words = fold(params.get('q')).split(/\s+/).filter(Boolean);
  const found = projects.filter((p) => (!params.get('task') || p.task === params.get('task'))
    && words.every((w) => fold(`${p.name} ${p.description || ''} ${p.task} #${p.id}`).includes(w)));
  const when = (p) => String(p.updated || p.created || '');
  const by = { updated: (a, b) => when(a).localeCompare(when(b)), created: (a, b) => String(a.created).localeCompare(String(b.created)),
    name: (a, b) => fold(a.name).localeCompare(fold(b.name)), images: (a, b) => (a.counts.active || 0) - (b.counts.active || 0),
    annotated: (a, b) => (a.counts.annotated || 0) - (b.counts.annotated || 0) }[params.get('sort')];
  const sign = params.get('desc') === 'true' ? -1 : 1;
  const sorted = [...found].sort((a, b) => sign * by(a, b) || a.id - b.id);
  const offset = Number(params.get('offset')); const limit = Number(params.get('limit'));
  const tasks = {};
  projects.forEach((p) => { tasks[p.task] = (tasks[p.task] || 0) + 1; });
  return { items: sorted.slice(offset, offset + limit), total: found.length, all: projects.length, tasks };
}
/** A fetch that answers the paged list of `projects` and records the calls it gets. */
const projectsServer = (projects, answers = {}, calls = []) => async (url) => {
  calls.push(String(url));
  const body = String(url).startsWith('/api/projects?') ? pageOf(String(url), projects) : answers[String(url).split('?')[0]] ?? {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};
window.scrollTo = () => {};

/** Runs initProjects in a fresh #projects-root with the API answering `projects`. */
async function render(projects) {
  window.history.replaceState(null, '', '/');   // an earlier test may have left its search and page in the address
  const page = document.getElementById('projects-root');  // a page that already has one (a browser run)
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'projects-root';
  document.body.appendChild(root);
  globalThis.fetch = projectsServer(projects);   // stays: a click on the page asks the server again
  try {
    await initProjects();
    await settle();
  } finally {
    root.remove();
    if (page) page.id = 'projects-root';
  }
  return root;
}

test('#4064: without projects the home page shows the three first steps, as Continuous Learning', async () => {
  const root = await render([]);
  assert.equal(root.querySelector('h2').textContent, 'Get started in 3 steps');
  const steps = [...root.querySelectorAll('.ob-steps > li')];
  assert.equal(steps.length, 3);
  assert.deepEqual(steps.map((li) => li.classList.contains('is-current')), [true, false, false], 'the first is the next step');
  assert.equal(steps[0].getAttribute('aria-current'), 'step');
  assert.ok(steps.slice(1).every((li) => li.classList.contains('is-upcoming') && !li.querySelector('button')), 'the others only say what comes');
  /* the first step holds the one primary of the page and Example project */
  const create = steps[0].querySelector('[data-act="new-project"]');
  assert.equal(create.textContent, 'Create my first project');
  assert.ok(create.classList.contains('primary'));
  assert.equal(steps[0].querySelector('[data-act="example-project"]').textContent, 'Example project');
  /* the head keeps Import a project only; the line under the title says there is none */
  const slot = document.getElementById('new-project-slot');
  assert.ok(slot.querySelector('[data-act="import-project"]'));
  assert.equal(slot.querySelector('[data-act="new-project"]'), null);
  assert.equal(document.getElementById('projects-count').textContent, 'No projects yet.');
  slot.replaceChildren();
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
    { id: 1, name: 'Cats', task: 'detection', capabilities: CAPABILITIES.detection, classes: ['cat', 'dog'], counts: { active: 1240, annotated: 1, analyzed: 1240, with_issues: 3 }, created: '2026-01-02T00:00:00' },
    { id: 2, name: 'Empty', task: 'detection', capabilities: CAPABILITIES.detection, counts: {}, created: '2026-01-02T00:00:00' },
  ]);
  root.querySelector('.pl-view [data-view="grid"]').click();
  const cards = root.querySelectorAll('.project-card');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].querySelector('.pc-link').getAttribute('href'), '/projects/1');
  assert.equal(cards[0].querySelector('h2').textContent, 'Cats');
  assert.ok(cards[0].querySelector('.badge.task-detection'));
  assert.deepEqual([...cards[0].querySelectorAll('.pc-meta dd')].map((d) => d.textContent), ['1,240', '2', '—']);   // no current model
  assert.equal(cards[0].querySelectorAll('.pc-cover .pc-media').length, 3);
  /* images done, annotations done, curation needs attention: the next step is curation */
  assert.equal(cards[0].querySelector('.pc-steps').getAttribute('aria-label'), '2 of 6 steps done');
  assert.equal(cards[0].querySelector('.pc-next').getAttribute('href'), '/projects/1#curation');
  assert.equal(cards[0].querySelector('.pc-next').textContent, 'Next: Curation');
  assert.equal(cards[1].querySelector('.pc-next').getAttribute('href'), '/projects/2#images');
  /* #3461: a project with no images says so on its cover instead of three blank tiles */
  assert.equal(cards[1].querySelectorAll('.pc-media').length, 0);
  assert.equal(cards[1].querySelector('.pc-cover-empty').textContent, 'No images yet');
  /* no card makes a new project: the header's menu does (#1385) */
  assert.equal(root.querySelector('.pc-new'), null);
  assert.equal(projectCard({ id: 3, name: 'x', task: 'detection', capabilities: CAPABILITIES.detection, description: 'About' }).querySelector('.project-desc').textContent, 'About');
});

test('#1571: the menu of a card has the same actions as the row (rename, description, export, settings, delete)', () => {
  const card = projectCard({ id: 4, name: 'Birds', task: 'detection', capabilities: CAPABILITIES.detection });
  document.body.appendChild(card);
  card.querySelector('.pc-title [aria-haspopup="menu"]').click();
  const items = [...card.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent);
  assert.equal(items.length, 6);   // with Save as template (#4060); the card itself opens the project: no Open entry (#3953)
  assert.ok(items.includes('Rename') && items.includes('Export') && items.includes('Delete'));
  assert.ok(card.querySelector('.menu-item.is-danger'));
  card.remove();
});

test('#862: the steps, the next one and the model line', () => {
  const p = { counts: { active: 3, annotated: 3 } };
  assert.deepEqual(projectSteps(p, { datasetCount: 1, runCount: 2, runActive: 1, modelCount: 0 }).map((s) => s.state), ['done', 'todo', 'done', 'done', 'busy', 'todo']);   // Explore aside (#1397)
  assert.equal(nextStep(projectSteps(p)), 'curation');
  assert.equal(nextStep([{ step: 'images', state: 'done' }]), '');
  assert.equal(modelLine({ number: 2, metric: 'map50', value: 0.81234 }), '#2 · mAP50 0.812');
  assert.equal(modelLine({ number: 3, metric: 'map50', value: null }), '#3');
  assert.equal(modelLine(null), '');
  assert.equal(modelLine({ number: 4, metric: 'map50', value: 0.5, latest: true }), '#4 · mAP50 0.500 · latest');   // no model marked as current (#3699)
});

test('#2583: a card draws its model and last three steps from the list; once in view it reads only its cover', async () => {
  const progress = { versions: 1, runs_done: 0, runs_active: 0, models: 1, model: { number: 1, metric: 'map50', value: 0.5 } };
  const p = { id: 5, name: 'Bees', task: 'detection', capabilities: CAPABILITIES.detection, counts: { active: 2, annotated: 2, analyzed: 2 }, progress };
  const card = projectCard(p);
  assert.equal(card.querySelector('.pc-model dd').textContent, '#1 · mAP50 0.500');
  /* no finished run: training stays to do, and it is the next step */
  assert.equal(card.querySelector('.pc-steps').getAttribute('aria-label'), '5 of 6 steps done');
  assert.equal(card.querySelector('.pc-next').getAttribute('href'), '/projects/5#training');
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(url.split('?')[0]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 2, items: [{ id: 'a1' }, { id: 'a2' }] }) };
  };
  try {
    await loadCover(p, card);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(calls, ['/api/projects/5/images']);
  assert.deepEqual([...card.querySelectorAll('.pc-media img')].map((i) => i.getAttribute('src')), ['/api/projects/5/images/a1/thumb', '/api/projects/5/images/a2/thumb']);
});

const SAMPLE = [
  { id: 1, name: 'Gatos', task: 'detection', capabilities: CAPABILITIES.detection, counts: { active: 10, annotated: 4 }, created: '2026-01-01T00:00:00', updated: '2026-03-01T00:00:00' },
  { id: 2, name: 'abelhas', task: 'classification', capabilities: CAPABILITIES.classification, description: 'Colmeia', counts: { active: 30, annotated: 30 }, created: '2026-02-01T00:00:00' },
  { id: 3, name: 'Cães', task: 'detection', capabilities: CAPABILITIES.detection, counts: {}, created: '2026-01-15T00:00:00' },
];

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
  await settle();
  assert.deepEqual(names(), ['Gatos', 'Cães']);
  assert.equal(chips[2].getAttribute('aria-pressed'), 'true');
  assert.equal(document.getElementById('projects-count').textContent, '2 of 3 projects', '#4061: the count is under the title');
  const search = root.querySelector('#projects-search');
  search.value = 'zzz';
  search.dispatchEvent(new window.Event('input'));
  assert.deepEqual(names(), ['Gatos', 'Cães']);   // typing waits for the next key before asking the server
  await until(() => names().length === 0, { message: 'the search reaches the server after the pause' });
  assert.deepEqual(names(), []);
  assert.equal(root.querySelector('.pl-none').hidden, false);
  assert.equal(root.querySelector('.pt-panel').hidden && root.querySelector('.project-grid').hidden, true, '#3117: no match leaves no empty table head or grid under the message');
  root.querySelector('.pl-none button').click();
  await settle();
  assert.equal(search.value, '');
  assert.equal(names().length, 3);
  assert.equal(root.querySelector('.pl-none').hidden, true);
  const sort = root.querySelector('#projects-sort');
  sort.value = 'name';
  sort.dispatchEvent(new window.Event('change'));
  await settle();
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
  await settle();
  assert.deepEqual(names(), ['abelhas', 'Cães', 'Gatos']);
  assert.equal(root.querySelector('th[aria-sort]').getAttribute('aria-sort'), 'ascending');
  root.querySelector('.pl-chips .chip-btn[data-task="classification"]').click();
  await settle();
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
  const labels = (task) => [...projectCard({ id: 5, name: 'Age', task, capabilities: CAPABILITIES[task], classes: ['age', 'height'] }).querySelectorAll('.pc-meta dt')].map((n) => n.textContent);
  assert.ok(labels('regression').includes('Targets'));
  assert.ok(!labels('regression').includes('Classes'));
  assert.ok(labels('detection').includes('Classes'));
});

/** Opens the page with a fetch that counts the calls by path, lets the reads settle and returns the root and the counts.
 * The reads per project leave out the list itself and the Trash count of the header. */
async function renderCounting(projects) {
  window.history.replaceState(null, '', '/');
  const calls = [];
  const real = globalThis.fetch;
  const serve = projectsServer(projects);
  globalThis.fetch = (url) => { calls.push(String(url).split('?')[0]); return serve(url); };
  const page = document.getElementById('projects-root');
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'projects-root';
  document.body.appendChild(root);
  try {
    await initProjects();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  return { root, calls, reads: () => calls.filter((c) => c !== '/api/projects' && c !== '/api/trash'), done: () => { root.remove(); if (page) page.id = 'projects-root'; } };
}

test('#1600/#2583: List reads nothing per project; Blocks reads the cover only; going back and forth reads nothing again', async () => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  const list = await renderCounting(SAMPLE);
  assert.deepEqual(list.reads(), []);
  window.localStorage.setItem(VIEW_KEY, 'grid');
  const blocks = await renderCounting(SAMPLE);
  assert.equal(blocks.reads().length, 2);   // the cover, once per card with images (the empty project has none, #3461), not twice
  assert.ok(blocks.reads().every((c) => c.endsWith('/images')));
  const before = blocks.calls.length;
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('no new read expected'); };
  try {
    blocks.root.querySelector('.pl-view [data-view="list"]').click();
    blocks.root.querySelector('.pl-view [data-view="grid"]').click();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(blocks.calls.length, before);
  list.done();
  blocks.done();
  window.localStorage.clear();
});

/** `count` projects named "Projeto 01"… alternating two types, so that a page of 50 does not hold them all. */
const MANY = (count) => Array.from({ length: count }, (_, i) => ({
  id: i + 1, name: `Projeto ${String(i + 1).padStart(2, '0')}`, task: i % 2 ? 'classification' : 'detection', classes: ['a', 'b'], class_count: 2,
  counts: { active: i, annotated: 0 }, created: `2026-01-01T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`,
}));

test('#1956: a long list is read a page at a time with its range and pager, and the page stays in the address', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  const calls = [];
  const page = document.getElementById('projects-root');
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'projects-root';
  document.body.appendChild(root);
  globalThis.fetch = projectsServer(MANY(120), {}, calls);
  await initProjects();
  await settle();
  const rows = () => [...root.querySelectorAll('.pt-table tbody .pt-link')].map((a) => a.textContent);
  assert.equal(rows().length, 50);   // 120 projects, but only a page of rows
  assert.ok(calls.find((c) => c.startsWith('/api/projects?')).includes('limit=50&offset=0'));
  assert.ok(root.querySelector('#pl-pager'));
  assert.equal(document.getElementById('projects-count').textContent, '120 projects', '#4061: the title says how many projects there are, the pager which of them');
  const entries = window.history.length;
  root.querySelector('#pl-pager [aria-label]:last-child').click();   // next page
  await settle();
  assert.equal(window.history.length, entries + 1, '#2057: turning the page is a stop for Back');
  assert.equal(rows()[0], 'Projeto 70');   // the newest first: 120 down to 71 on page 1
  assert.equal(window.location.search, '?page=2');
  assert.ok(calls.some((c) => c.includes('offset=50')));
  /* a narrower search from page 2 goes back to page 1 and the address follows */
  const search = root.querySelector('#projects-search');
  search.value = 'projeto 119';
  search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  await settle();
  assert.deepEqual(rows(), ['Projeto 119']);
  assert.equal(window.history.length, entries + 1, '#2057: a search replaces the entry, it adds none');
  assert.equal(document.getElementById('projects-count').textContent, '1 of 120 projects');
  assert.equal(window.location.search, '?q=projeto+119');
  assert.equal(root.querySelector('#pl-pager'), null);   // one page: no pager
  root.remove();
  if (page) page.id = 'projects-root';
  window.history.replaceState(null, '', '/');
});

test('#1956: the address brings back the search, the type and the page; a page past the end shows the last one', async () => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/?type=detection&page=9');
  const page = document.getElementById('projects-root');
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'projects-root';
  document.body.appendChild(root);
  globalThis.fetch = projectsServer(MANY(120));
  await initProjects();
  await settle();
  assert.equal(root.querySelector('.pl-chips .chip-btn.active').dataset.task, 'detection');
  assert.equal(root.querySelectorAll('.pt-table tbody .pt-link').length, 10);   // 60 of that type: 50 on page 1, 10 on page 2
  assert.equal(window.location.search, '?type=detection&page=2');
  root.remove();
  if (page) page.id = 'projects-root';
  window.history.replaceState(null, '', '/');
});

test('#1956: a project that names more classes than it lists still shows how many it has', () => {
  const card = projectCard({ id: 9, name: 'Many', task: 'detection', capabilities: CAPABILITIES.detection, classes: ['a', 'b'], class_count: 300 });
  assert.equal([...card.querySelectorAll('.pc-meta dd')][1].textContent, '300');
});

test('the project next to the one deleted is the one after it, or the one before when it is the last', () => {
  const root = document.body.appendChild(document.createElement('div'));
  root.id = 'projects-root';
  root.innerHTML = '<a href="/projects/3">Cats</a><a href="/projects/3#overview">x</a><a href="/projects/5">Dogs</a><a href="/projects/5">Dogs again</a><a href="/projects/8">Owls</a>';
  assert.equal(neighbourOf(3), '/projects/5');
  assert.equal(neighbourOf(5), '/projects/8');
  assert.equal(neighbourOf(8), '/projects/5');
  assert.equal(neighbourOf(9), '', 'a project the list does not show');
  root.innerHTML = '<a href="/projects/3">Cats</a>';
  assert.equal(neighbourOf(3), '', 'the only project has no neighbour');
  root.remove();
});

test('#2219: a project whose only run failed goes on to Training, not Models', () => {
  const p = { id: 7, counts: { active: 3, annotated: 3, analyzed: 3 }, steps: {}, progress: { versions: 1, runs_done: 0, runs_active: 0, models: 0, model: null } };
  const failed = progressOf(p);
  assert.equal(failed.details.runCount, 0);
  assert.equal(nextStep(projectSteps(p, failed.details)), 'training');
  const done = progressOf({ ...p, progress: { ...p.progress, runs_done: 1 } });
  assert.equal(done.details.runCount, 1);
  assert.equal(nextStep(projectSteps(p, done.details)), 'models');
  /* a part the server could not read is left out: the steps stay as the counts say */
  assert.deepEqual(progressOf({ id: 8, progress: { versions: null, runs_done: null, models: null, model: null } }).details, {});
  assert.deepEqual(progressOf({ id: 9 }), { details: {}, model: '' });
});
