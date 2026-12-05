import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><a id="new-project-link" href="/projects/new">New</a></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initProjects, loadCardDetails, modelLine, nextStep, projectCard, projectSteps } = await import('../../../src/activelabel/web/static/js/pages/projects.js');

setMessages({
  'projects.empty_title': 'No projects yet', 'task.detection': 'Detection', 'project.images': 'Images', 'projects.classes': 'Classes',
  'projects.model': 'Current model', 'projects.next': 'Next: {step}', 'projects.steps_done': '{n} of {total} steps done',
  'step.images': 'Images', 'step.annotations': 'Annotations', 'step.curation': 'Curation', 'step.datasets': 'Data split',
  'step.training': 'Training', 'step.models': 'Models', 'tr.metric.map50': 'mAP50',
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
  assert.equal(card.querySelector('.pc-model dd').textContent, '#1 · mAP50 0.5');
  /* the runs failed: training stays to do, and it is the next step */
  assert.equal(card.querySelector('.pc-steps').getAttribute('aria-label'), '5 of 6 steps done');
  assert.equal(card.querySelector('.pc-next').getAttribute('href'), '/projects/5#training');
});
