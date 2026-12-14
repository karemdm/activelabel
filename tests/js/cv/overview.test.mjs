import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { nextOf, overviewAction, overviewPanel, stageItem } = await import('../../../src/activelabel/web/static/js/cv/overview.js');

/* the answer of GET /projects/{id}/summary the panel reads; each test may change it, `reads` counts the calls */
const SUMMARY = {
  totals: { images: 3, active: 3, excluded: 0, measured: 0 }, issues: {}, annotated: 0, without_annotations: 3,
  coverage: 0, boxes: 0, classes: [{ name: 'cat', images: 0, objects: 0 }, { name: 'dog', images: 0, objects: 0 }],
};
let reads = 0;
globalThis.fetch = async () => { reads += 1; return { ok: true, status: 200, text: async () => JSON.stringify(SUMMARY) }; };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

setMessages({
  'step.overview': 'Overview', 'step.images': 'Images', 'step.annotations': 'Annotations', 'step.curation': 'Curation',
  'step.datasets': 'Data split', 'step.training': 'Training', 'step.models': 'Models', 'step.state_done': 'done',
  'step.state_attention': 'needs attention', 'project.group_data': 'Data', 'project.group_labels': 'Labels', 'project.group_model': 'Model',
  'overview.continue': 'Continue: {step}', 'overview.add_images': 'Add images', 'overview.tasks_other': '{n} tasks',
  'overview.tasks_one': '{n} task', 'status.images_active_other': '{n} images', 'status.classes_other': '{n} classes',
  'status.images_none': 'No images', 'status.not_analyzed': 'Not analyzed', 'status.models_none': 'No model',
  'projects.updated': 'Updated', 'ovc.health': 'Data health', 'ovc.open_images': 'Open images', 'ovc.review': 'Review',
  'common.loading': 'Loading…', 'ovc.curation_none': 'Not analyzed yet.', 'ovc.health_none': 'No active images yet.',
}, 'en');

const project = (counts) => ({ id: 1, name: 'Cats', task: 'detection', classes: ['cat', 'dog'], counts, created: '2026-01-02T00:00:00' });

test('#861: an empty project has one way on, Add images', () => {
  const ctx = { project: project({}) };
  assert.deepEqual(overviewAction(ctx), { step: 'images', label: 'Add images' });
  assert.equal(nextOf(ctx), 'images');
});

test('#861: the way on is the first step not done, and none when every step is done', () => {
  const ctx = { project: project({ active: 10, annotated: 10 }) };
  assert.equal(nextOf(ctx), 'curation');
  assert.deepEqual(overviewAction(ctx), { step: 'curation', label: 'Continue: Curation' });
  const done = { project: project({ active: 10, annotated: 10, analyzed: 10, with_issues: 0 }), datasetCount: 1, runCount: 1, modelCount: 1 };
  assert.equal(nextOf(done), '');
  assert.equal(overviewAction(done), null);
});

test('#861: a step of the pipeline links to it with its state, number and summary', () => {
  const ctx = { project: project({ active: 1240 }) };
  const images = stageItem('images', ctx).querySelector('a');
  assert.equal(images.getAttribute('href'), '#images');
  assert.ok(images.classList.contains('is-done'));
  assert.equal(images.querySelector('.ov-stage-k').textContent, '1,240');
  assert.equal(images.querySelector('.ov-stage-s').textContent, '1,240 images');
  assert.equal(images.getAttribute('aria-label'), 'Images (done) · 1,240 images');
  const models = stageItem('models', ctx).querySelector('a');
  assert.equal(models.querySelector('.ov-stage-k').textContent, '—');
  assert.equal(models.querySelector('.ov-mark').textContent, '7');
  assert.equal(models.getAttribute('aria-label'), 'Models · No model');
});

test('#861, #1397: the panel shows the project line, one primary and the seven steps in three groups', () => {
  const opened = [];
  const ctx = { project: project({ active: 3, tasks: 2 }) };
  const panel = overviewPanel({ ctx, showTab: (step) => opened.push(step) });
  document.body.appendChild(panel.node);
  panel.mount();
  assert.match(panel.node.querySelector('.ov-meta').textContent, /3 images.*2 tasks.*2 classes.*Updated/);
  const primary = panel.node.querySelectorAll('.btn.primary');
  assert.equal(primary.length, 1);
  assert.equal(primary[0].textContent, 'Continue: Curation');   // Explore is optional: "continue" passes it
  primary[0].click();
  assert.deepEqual(opened, ['curation']);
  assert.deepEqual([...panel.node.querySelectorAll('.ov-group-title')].map((h) => h.textContent), ['Data', 'Labels', 'Model']);
  assert.equal(panel.node.querySelectorAll('.ov-stage').length, 7);
  assert.deepEqual([...panel.node.querySelectorAll('ol')].map((ol) => ol.getAttribute('start')), ['1', '4', '5']);
  /* a redraw follows new counts */
  ctx.datasetCount = 2;
  panel.refresh();
  assert.ok(panel.node.querySelector('.ov-stage[data-step="datasets"]').classList.contains('is-done'));
  panel.node.remove();
});

test('#861: without the project read yet the panel draws nothing', () => {
  const panel = overviewPanel({ ctx: { project: null }, showTab: () => {} });
  panel.mount();
  assert.equal(panel.node.children.length, 0);
});

test('#861: the cards read the summary once per change of the counts and lead to their steps', async () => {
  const opened = [];
  const ctx = { project: project({ active: 3 }) };
  const panel = overviewPanel({ ctx, showTab: (step) => opened.push(step) });
  const before = reads;
  panel.mount();
  assert.equal(panel.node.querySelector('.ov-health').getAttribute('aria-busy'), 'true');
  await settle();
  assert.equal(reads, before + 1);
  assert.equal(panel.node.querySelector('.ov-curation .ds-empty p').textContent, 'Not analyzed yet.');
  panel.refresh();   // the same counts: no new read
  await settle();
  assert.equal(reads, before + 1);
  ctx.project = project({ active: 4 });
  panel.refresh();
  await settle();
  assert.equal(reads, before + 2);
  panel.node.querySelector('.ov-curation [data-step="curation"]').click();
  assert.deepEqual(opened, ['curation']);
});

test('#861: the versions and models cards follow the lists the steps read', async () => {
  const ctx = { project: project({ active: 3 }) };
  const panel = overviewPanel({ ctx, showTab: () => {} });
  panel.mount();
  await settle();
  assert.equal(panel.node.querySelectorAll('.ov-card').length, 6);
  assert.equal(panel.node.querySelector('.ov-models .ov-rows'), null);
  ctx.models = [{ number: 1, source: 'public', label: 'Public net', current: true }];
  panel.refresh();
  assert.equal(panel.node.querySelector('.ov-models .ov-key').textContent, 'm1');
});

test('#861: the activity card follows the job polls, and the training card the runs', async () => {
  const ctx = { project: project({ active: 3 }), watchers: [] };
  const panel = overviewPanel({ ctx, showTab: () => {} });
  panel.mount();
  await settle();
  assert.equal(ctx.watchers.length, 1);
  ctx.jobs = [{ id: 7, kind: 'analyze', status: 'running', created: '2026-12-01T10:00:00' }];
  ctx.watchers.forEach((watch) => watch());
  assert.equal(panel.node.querySelectorAll('.ov-activity .ov-rows li').length, 1);
  ctx.runs = [{ number: 1, status: 'done', model: 'resnet18' }];
  panel.refresh();
  await settle();
  assert.ok(panel.node.querySelector('.ov-training .ov-rows'));
});
