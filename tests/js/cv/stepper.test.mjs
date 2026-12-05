import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
  location: window.location, history: window.history, requestAnimationFrame: (fn) => setTimeout(fn, 0),
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { OVERVIEW, createStepper, stepMetric, stepState, stepStatus } = await import('../../../src/activelabel/web/static/js/cv/stepper.js');

setMessages({ 'step.images': 'Images', 'step.curation': 'Curation', 'gate.need_images': 'Add images first' }, 'en');

const STEPS = ['images', 'annotations', 'curation', 'datasets', 'training', 'models'];

/** A stepper over a project with `counts`, and six stand-in panels that record their mounts. */
function makeStepper(counts) {
  const mounted = [];
  const panels = Object.fromEntries(STEPS.map((s) => [s, { node: document.createElement('section'), mounted: false, mount: () => mounted.push(s) }]));
  const ctx = { project: { id: 1, counts }, tab: 'images', panels, jobs: [] };
  const stepper = document.createElement('nav');
  document.body.appendChild(stepper);
  return { ctx, stepper, mounted, parts: createStepper({ ctx, projectId: 1, STEPS, stepper }) };
}

test('showTab marks the current step, mounts its panel once and hides the others', () => {
  const { ctx, stepper, mounted, parts } = makeStepper({ active: 3 });
  parts.showTab('curation');
  assert.equal(ctx.tab, 'curation');
  assert.equal(stepper.querySelector('.step[aria-current="step"]').dataset.step, 'curation');
  assert.deepEqual(mounted, ['curation']);
  assert.equal(ctx.panels.curation.node.hidden, false);
  assert.equal(ctx.panels.images.node.hidden, true);
  assert.equal(stepper.querySelectorAll('.step:not(.step-overview)').length, 6);
  stepper.remove();
});

test('without images the data steps show the card that sends the person to step 1', () => {
  const { ctx, stepper, parts } = makeStepper({});
  assert.equal(parts.hasImages(), false);
  parts.showTab('curation');
  assert.equal(parts.gateNode.hidden, false);
  assert.equal(ctx.panels.curation.node.hidden, true);
  assert.equal(ctx.panels.curation.mounted, false);
  stepper.remove();
});

test('every step button has an accessible name, its summary for screen readers and the project name above', () => {
  setMessages({ 'step.images': 'Images', 'step.curation': 'Curation', 'step.state_done': 'done', 'status.not_analyzed': 'Not analyzed' }, 'en');
  const { ctx, stepper, parts } = makeStepper({ active: 3 });
  ctx.project.name = 'Cats';
  ctx.project.task = 'detection';
  parts.showTab('curation');
  assert.equal(stepper.querySelector('.step[data-step="images"]').getAttribute('aria-label'), 'Images (done)');
  const curation = stepper.querySelector('.step[data-step="curation"]');
  assert.equal(curation.getAttribute('aria-label'), 'Curation');
  assert.equal(stepper.querySelector(`#${curation.getAttribute('aria-describedby')}`).textContent, 'Not analyzed');
  assert.equal(stepper.querySelector('.side-proj-name').textContent, 'Cats');
  assert.ok(stepper.querySelector('.side-proj').classList.contains('task-detection'));
  assert.equal(stepper.querySelector('.step-now'), null);
  stepper.remove();
});

test('#860: the state and the short number of each step', () => {
  const ctx = { project: { counts: { active: 1200, annotated: 40, preannotated: 0, analyzed: 1200, with_issues: 0 } }, datasetCount: 2, runCount: 3, runActive: 1, modelCount: 0 };
  assert.equal(stepState('images', ctx), 'done');
  assert.equal(stepState('annotations', ctx), 'done');
  assert.equal(stepState('curation', ctx), 'done');
  assert.equal(stepState('training', ctx), 'busy');
  assert.equal(stepState('models', ctx), 'todo');
  assert.equal(stepMetric('images', ctx), '1,200');
  assert.equal(stepMetric('annotations', ctx), '40');
  assert.equal(stepMetric('curation', ctx), '0');  // analysed, no problems: a number, not a blank
  assert.equal(stepMetric('datasets', ctx), '2');
  assert.equal(stepMetric('models', ctx), '');
  const fresh = { project: { counts: { preannotated: 5 } } };
  assert.equal(stepState('annotations', fresh), 'attention');
  assert.equal(stepMetric('curation', fresh), '');  // not analysed yet
  assert.equal(stepState('datasets', { project: null }), 'todo');
});

test('#861: the overview sits above the steps, shows with no gate and hides every step', () => {
  setMessages({ 'step.overview': 'Overview', 'status.models_none': 'No model', 'step.models': 'Models' }, 'en');
  const { ctx, stepper, parts } = makeStepper({});
  const shown = [];
  ctx.panels[OVERVIEW] = { node: document.createElement('section'), mounted: false, mount: () => shown.push('mount'), refresh: () => shown.push('refresh') };
  parts.showTab(OVERVIEW);
  const home = stepper.querySelector('.step-overview');
  assert.equal(home.textContent, 'Overview');
  assert.equal(home.getAttribute('aria-current'), 'page');
  assert.equal(stepper.querySelector('.step[aria-current="step"]'), null);
  assert.equal(parts.gateNode.hidden, true);  // no images, still no gate on the overview
  assert.equal(ctx.panels[OVERVIEW].node.hidden, false);
  assert.ok(STEPS.every((s) => ctx.panels[s].node.hidden));
  assert.equal(location.hash, '#overview');
  assert.deepEqual(shown, ['mount']);
  ctx.panels[OVERVIEW].mounted = true;
  parts.renderStepper();  // a step count changed: the overview follows
  assert.deepEqual(shown, ['mount', 'refresh']);
  /* the title of a step carries its state; the folded sidebar shows it as the tooltip */
  assert.equal(stepper.querySelector('.step[data-step="models"]').getAttribute('title'), 'Models · No model');
  stepper.remove();
});

test('#861: the summary of a step in words', () => {
  setMessages({ 'status.images_none': 'No images', 'status.images_active_other': '{n} images', 'status.versions_none': 'No version', 'status.models_none': 'No model' }, 'en');
  const ctx = { project: { task: 'detection', classes: [], counts: { active: 12 } } };
  assert.equal(stepStatus('images', ctx), '12 images');
  assert.equal(stepStatus('images', { project: { counts: {} } }), 'No images');
  assert.equal(stepStatus('datasets', ctx), 'No version');
  assert.equal(stepStatus('models', ctx), 'No model');
});
