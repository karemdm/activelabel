import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { nextOf, overviewAction, overviewPanel, stageItem } = await import('../../../src/activelabel/web/static/js/cv/overview.js');

setMessages({
  'step.overview': 'Overview', 'step.images': 'Images', 'step.annotations': 'Annotations', 'step.curation': 'Curation',
  'step.datasets': 'Data split', 'step.training': 'Training', 'step.models': 'Models', 'step.state_done': 'done',
  'step.state_attention': 'needs attention', 'project.group_data': 'Data', 'project.group_model': 'Model',
  'overview.continue': 'Continue: {step}', 'overview.add_images': 'Add images', 'overview.tasks_other': '{n} tasks',
  'overview.tasks_one': '{n} task', 'status.images_active_other': '{n} images', 'status.classes_other': '{n} classes',
  'status.images_none': 'No images', 'status.not_analyzed': 'Not analyzed', 'status.models_none': 'No model',
  'projects.updated': 'Updated',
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
  assert.equal(models.querySelector('.ov-mark').textContent, '6');
  assert.equal(models.getAttribute('aria-label'), 'Models · No model');
});

test('#861: the panel shows the project line, one primary and the six steps in two groups', () => {
  const opened = [];
  const ctx = { project: project({ active: 3, tasks: 2 }) };
  const panel = overviewPanel({ ctx, showTab: (step) => opened.push(step) });
  document.body.appendChild(panel.node);
  panel.mount();
  assert.match(panel.node.querySelector('.ov-meta').textContent, /3 images.*2 tasks.*2 classes.*Updated/);
  const primary = panel.node.querySelectorAll('.btn.primary');
  assert.equal(primary.length, 1);
  assert.equal(primary[0].textContent, 'Continue: Annotations');
  primary[0].click();
  assert.deepEqual(opened, ['annotations']);
  assert.deepEqual([...panel.node.querySelectorAll('.ov-group-title')].map((h) => h.textContent), ['Data', 'Model']);
  assert.equal(panel.node.querySelectorAll('.ov-stage').length, 6);
  assert.equal(panel.node.querySelectorAll('ol')[1].getAttribute('start'), '4');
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
