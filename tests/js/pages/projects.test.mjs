import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><a id="new-project-link" href="/projects/new">New</a></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, sessionStorage: window.sessionStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { QUEUE_ROWS } = await import('../../../src/activelabel/web/static/js/cv/queue.js');
const { SORT_KEY, VIEW_KEY, filterProjects, initProjects, jobRow, projectEvents, loadCardDetails, modelLine, nextStep, projectCard, projectSteps, sortProjects, workspaceStats } = await import('../../../src/activelabel/web/static/js/pages/projects.js');

setMessages({
  'projects.empty_title': 'No projects yet', 'task.detection': 'Detection', 'project.images': 'Images', 'projects.classes': 'Classes', 'projects.targets': 'Targets',
  'projects.model': 'Current model', 'projects.next': 'Next: {step}', 'projects.steps_done': '{n} of {total} steps done',
  'step.images': 'Images', 'step.annotations': 'Annotations', 'step.curation': 'Curation', 'step.datasets': 'Data split',
  'step.training': 'Training', 'step.models': 'Models', 'tr.metric.map50': 'mAP50', 'task.classification': 'Classification',
  'projects.ev_created': 'Project created', 'projects.ev_dataset': 'Data version {n} created', 'projects.ev_run_done': 'Training {n} finished',
  'projects.ev_run_failed': 'Training {n} failed', 'projects.jobs_none': 'No job is running.', 'projects.job_project_deleted': '(deleted)', 'job.kind.training': 'Training', 'queue.running': 'Running', 'queue.waiting': 'Waiting',
  'projects.all': 'All', 'projects.shown': '{n} of {total} projects', 'projects.stat_projects': 'Projects', 'projects.stat_annotated': 'Annotated images',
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
  assert.deepEqual([...root.querySelectorAll('a')].map((a) => a.getAttribute('href')), ['/projects/new', '/projects/import']);
  /* one primary on the page: the header's New project hides */
  assert.equal(document.getElementById('new-project-link').hidden, true);
  document.getElementById('new-project-link').hidden = false;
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
  /* the last card makes a new project */
  assert.equal(root.querySelector('.pc-new').getAttribute('href'), '/projects/new');
  assert.equal(projectCard({ id: 3, name: 'x', task: 'detection', description: 'About' }).querySelector('.project-desc').textContent, 'About');
});

test('#862: the menu of a card opens the project or any of its steps', () => {
  const card = projectCard({ id: 4, name: 'Birds', task: 'detection' });
  document.body.appendChild(card);
  card.querySelector('.pc-title [aria-haspopup="menu"]').click();
  const items = [...card.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent);
  assert.equal(items.length, 7);
  assert.ok(items.includes('Training'));
  card.remove();
});

test('#862: the steps, the next one and the model line', () => {
  const p = { counts: { active: 3, annotated: 3 } };
  assert.deepEqual(projectSteps(p, { datasetCount: 1, runCount: 2, runActive: 1, modelCount: 0 }).map((s) => s.state), ['done', 'done', 'todo', 'done', 'busy', 'todo']);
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

test('#862: the workspace totals come from the list alone', () => {
  assert.deepEqual(workspaceStats(SAMPLE), { projects: 3, images: 40, annotated: 34 });
  assert.deepEqual(workspaceStats([]), { projects: 0, images: 0, annotated: 0 });
});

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

test('#862: the toolbar filters by type and search, keeps the order for the session and switches the view', async () => {
  window.sessionStorage.clear();
  const root = await render(SAMPLE);
  const names = () => [...root.querySelectorAll('.project-grid .project-card h2')].map((h) => h.textContent);
  assert.deepEqual([...root.querySelectorAll('.ws-stats dd')].map((d) => d.textContent), ['3', '40', '34']);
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
  assert.ok(root.querySelector('.project-grid .pc-new'));  // the new-project card stays
  root.querySelector('.pl-none button').click();
  assert.equal(search.value, '');
  assert.equal(names().length, 3);
  assert.equal(root.querySelector('.pl-none').hidden, true);
  const sort = root.querySelector('#projects-sort');
  sort.value = 'name';
  sort.dispatchEvent(new window.Event('change'));
  assert.deepEqual(names(), ['abelhas', 'Cães', 'Gatos']);
  assert.equal(window.sessionStorage.getItem(SORT_KEY), 'name');
  root.querySelector('.pl-view [data-view="list"]').click();
  assert.ok(root.querySelector('.project-grid').classList.contains('is-list'));
  assert.equal(window.sessionStorage.getItem(VIEW_KEY), 'list');
  /* a new visit in the same session starts with the same order and view */
  const again = await render(SAMPLE);
  assert.equal(again.querySelector('#projects-sort').value, 'name');
  assert.ok(again.querySelector('.project-grid').classList.contains('is-list'));
  assert.equal(again.querySelector('.pl-view [data-view="list"]').getAttribute('aria-pressed'), 'true');
  window.sessionStorage.clear();
});

test('#862: the events of a project, newest first, from the list and the reads of its card', () => {
  const p = { id: 7, name: 'Bees', created: '2026-01-01T00:00:00' };
  assert.deepEqual(projectEvents(p).map((e) => [e.text, e.href]), [['Project created', '/projects/7']]);
  const events = projectEvents(p, {
    datasets: { versions: [{ version: 1, created: '2026-01-05T00:00:00' }] },  // the API names it version
    runs: { runs: [
      { number: 1, status: 'done', created: '2026-01-06T00:00:00', finished: '2026-01-07T00:00:00' },
      { number: 2, status: 'failed', created: '2026-01-08T00:00:00' },
      { number: 3, status: 'running', created: '2026-01-09T00:00:00' },
    ] },
  });
  assert.deepEqual(events.map((e) => e.text), ['Training #2 failed', 'Training #1 finished', 'Data version #1 created', 'Project created']);
  assert.deepEqual(events.map((e) => e.tone), ['bad', 'ok', 'neutral', 'neutral']);
  assert.equal(events[1].href, '/projects/7#training');
  assert.equal(events[2].href, '/projects/7#datasets');
  assert.equal(events[0].project, 'Bees');
  assert.deepEqual(events.map((e) => e.kind), ['run', 'run', 'dataset', 'created']);
});

test('#862: a running job shows its state, its project step and its progress; a waiting one no bar', () => {
  const running = jobRow({ id: 'a', project_id: 3, project_name: 'Cats', kind: 'training', status: 'running', done: 2, total: 10 });
  assert.equal(running.querySelector('.status-badge').textContent, 'Running');
  assert.equal(running.querySelector('strong').textContent, 'Training');
  assert.equal(running.querySelector('a').getAttribute('href'), '/projects/3#training');
  assert.equal(running.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '20');
  const waiting = jobRow({ id: 'b', project_id: 3, project_name: 'Cats', kind: 'analyze', status: 'queued', done: 0, total: 0 });
  assert.equal(waiting.querySelector('.status-badge').textContent, 'Waiting');
  assert.equal(waiting.querySelector('a').getAttribute('href'), '/projects/3#curation');
  assert.equal(waiting.querySelector('[role="progressbar"]'), null);
});

test('#1377: a job of a deleted project has no link and says it was deleted', () => {
  const row = jobRow({ id: 'c', project_id: 9, project_name: '', kind: 'training', status: 'running', done: 0, total: 0 });
  assert.equal(row.querySelector('a'), null);
  assert.match(row.textContent, /\(deleted\)/);
});

test('#862: below the list, the running jobs follow the reads of the sidebar queue, and the recent activity', async () => {
  const root = document.createElement('div');
  root.id = 'projects-root';
  document.body.appendChild(root);
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    const body = String(url).endsWith('/projects') ? SAMPLE : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const jobs = () => [...root.querySelectorAll('.pl-jobs .pl-job')].map((li) => li.dataset.job);
  const send = (rows) => document.dispatchEvent(new window.CustomEvent(QUEUE_ROWS, { detail: { rows } }));
  try {
    await initProjects();
    assert.ok(!seen.some((u) => u.includes('/queue')));  // no second reader of the queue
    /* the queue was empty when the page opened */
    send([]);
    assert.deepEqual(jobs(), []);
    assert.equal(root.querySelector('.pl-jobs .pl-empty').textContent, 'No job is running.');
    /* a job started later (another tab, the API) appears with the next read of the sidebar queue */
    send([{ id: 'j1', project_id: 1, project_name: 'Gatos', kind: 'training', status: 'running', done: 1, total: 4 }]);
    assert.deepEqual(jobs(), ['j1']);
    send([]);
    assert.deepEqual(jobs(), []);
    const feed = [...root.querySelectorAll('.pl-feed li a')].map((a) => a.textContent);
    assert.equal(feed.length, 3);
    assert.ok(feed.every((text) => text === 'Project created'));
    /* newest first: abelhas (February), Cães (15 January), Gatos (1 January) */
    assert.deepEqual([...root.querySelectorAll('.pl-feed small')].map((s) => s.textContent.split(' · ')[0]), ['abelhas', 'Cães', 'Gatos']);
  } finally {
    root.remove();
    globalThis.fetch = real;
  }
  /* once the card left the page, a read no longer draws into it */
  send([{ id: 'j2', project_id: 1, project_name: 'Gatos', kind: 'training', status: 'queued', done: 0, total: 0 }]);
  assert.deepEqual(jobs(), []);
});

test('#1053: the card of a regression project counts targets, not classes', () => {
  const labels = (task) => [...projectCard({ id: 5, name: 'Age', task, classes: ['age', 'height'] }).querySelectorAll('.pc-meta dt')].map((n) => n.textContent);
  assert.ok(labels('regression').includes('Targets'));
  assert.ok(!labels('regression').includes('Classes'));
  assert.ok(labels('detection').includes('Classes'));
});
