import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
  location: window.location, history: window.history, requestAnimationFrame: (fn) => setTimeout(fn, 0),
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { OVERVIEW, PROGRESS_STEPS, STEPS, STEP_GROUPS, STEP_ICONS, createStepper, hashParts, routeOf, stepMetric, stepState, stepStatus } = await import('../../../../src/activelabel/web/static/js/cv/project/stepper.js');

setMessages({ 'step.images': 'Images', 'step.curation': 'Curation', 'gate.need_images': 'Add images first', 'gate.go_images': 'Go to Images' }, 'en');

/** A stepper over a project with `counts`, and six stand-in panels that record their mounts. */
function makeStepper(counts) {
  const mounted = [];
  const panels = Object.fromEntries(STEPS.map((s) => [s, { node: document.createElement('section'), mounted: false, mount: () => mounted.push(s) }]));
  const ctx = { project: { id: 1, counts }, tab: 'images', panels, jobs: [], subtabs: {} };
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
  assert.equal(parts.gateNode.querySelector('.blocked-title').textContent, 'Curation');   // the step's title (#868)
  assert.equal(parts.gateNode.querySelector('.ds-empty p').textContent, 'Add images first');
  assert.equal(parts.gateNode.querySelector('.btn.primary').textContent, 'Go to Images');
  assert.equal(ctx.panels.curation.node.hidden, true);
  assert.equal(ctx.panels.curation.mounted, false);
  stepper.remove();
});

test('the models step is not gated by images: a model can be added to a project with none (#860)', () => {
  const { ctx, stepper, mounted, parts } = makeStepper({});
  parts.showTab('models');
  assert.equal(parts.gateNode.hidden, true);
  assert.equal(ctx.panels.models.node.hidden, false);
  assert.deepEqual(mounted, ['models']);
  stepper.remove();
});

test('a step the person opens is a new history entry; the first one and a redraw of the same step are not', () => {
  history.replaceState(null, '', '/projects/1');
  const { stepper, parts } = makeStepper({ active: 3 });
  const before = history.length;
  parts.showTab('images');
  assert.equal(history.length, before, 'the first step replaces the address');
  parts.showTab('curation');
  assert.equal(history.length, before + 1, 'Back goes to the previous step');
  parts.showTab('curation');
  assert.equal(history.length, before + 1, 'showing it again adds nothing');
  stepper.remove();
  history.replaceState(null, '', '/projects/1');
});

test('every step button has an accessible name, its summary for screen readers and no project name (it is in the switcher above them)', () => {
  setMessages({ 'step.images': 'Images', 'step.curation': 'Curation', 'step.state_done': 'done', 'status.not_analyzed': 'Not analyzed' }, 'en');
  const { ctx, stepper, parts } = makeStepper({ active: 3 });
  ctx.project.name = 'Cats';
  ctx.project.task = 'detection';
  parts.showTab('curation');
  assert.equal(stepper.querySelector('.step[data-step="images"]').getAttribute('aria-label'), 'Images (done)');
  const curation = stepper.querySelector('.step[data-step="curation"]');
  assert.equal(curation.getAttribute('aria-label'), 'Curation');
  assert.equal(stepper.querySelector(`#${curation.getAttribute('aria-describedby')}`).textContent, 'Not analyzed');
  assert.equal(stepper.querySelector('.side-proj'), null);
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
  assert.equal(stepMetric('curation', ctx), '0');  // analyzed, no problems: a number, not a blank
  assert.equal(stepMetric('datasets', ctx), '2');
  assert.equal(stepMetric('models', ctx), '');
  const fresh = { project: { counts: { preannotated: 5 } } };
  assert.equal(stepState('annotations', fresh), 'attention');
  assert.equal(stepMetric('curation', fresh), '');  // not analyzed yet
  assert.equal(stepState('datasets', { project: null }), 'todo');
  assert.equal(stepState('annotations', { project: { counts: { in_progress: 2 } } }), 'done');   // started: not "to do" (#3671)
});

test('#3671: the Annotations step names the images in progress apart from the annotated ones', () => {
  setMessages({ 'status.annotated_other': '{n} annotated', 'status.in_progress_one': '{n} in progress', 'status.in_progress_other': '{n} in progress', 'status.classes_other': '{n} classes' }, 'en');
  const project = { task: 'detection', capabilities: {}, classes: ['a', 'b'] };
  assert.equal(stepStatus('annotations', { project: { ...project, counts: { annotated: 5, in_progress: 2 } } }), '5 annotated · 2 in progress · 2 classes');
  assert.equal(stepStatus('annotations', { project: { ...project, counts: { annotated: 0, in_progress: 2 } } }), '2 in progress · 2 classes');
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

test('a list that could not be read says so in its step, and a count that is known stays', () => {
  setMessages({ 'status.unread': 'Could not be read', 'status.versions_none': 'No version', 'status.runs_none': 'No run', 'status.models_none': 'No model', 'status.versions_other': '{n} versions' }, 'en');
  const ctx = { project: { task: 'detection', classes: [], counts: {} }, unread: { versions: true, runs: true, models: true } };
  for (const step of ['datasets', 'training', 'models']) assert.equal(stepStatus(step, ctx), 'Could not be read');
  assert.equal(stepStatus('datasets', { ...ctx, datasetCount: 2 }), '2 versions', 'an earlier read that worked is kept');
  assert.equal(stepStatus('datasets', { ...ctx, unread: { versions: false } }), 'No version');
});

test('#867: tabs in groups sit under their group label, and the arrow keys cross the groups', () => {
  const { parts } = makeStepper({ active: 3 });
  const view = parts.tabsView('demo', 'Demo', [
    { id: 'a', group: 'see', label: 'A', nodes: [] },
    { id: 'b', group: 'bring', label: 'B', nodes: [] },
    { id: 'c', group: 'bring', label: 'C', nodes: [] },
  ], 'a', [['see', 'View'], ['bring', 'Bring in']]);
  document.body.appendChild(view.node);
  const list = view.node.querySelector('[role="tablist"]');
  assert.ok(list.classList.contains('is-grouped'));
  const groups = [...list.querySelectorAll('.step-tab-group')];
  assert.deepEqual(groups.map((g) => g.querySelector('.step-tab-group-label').textContent), ['View', 'Bring in']);
  assert.deepEqual(groups.map((g) => [...g.querySelectorAll('[role="tab"]')].map((b) => b.textContent)), [['A'], ['B', 'C']]);
  const b = list.querySelector('#tab-demo-b');
  assert.equal(document.getElementById(b.getAttribute('aria-describedby')).textContent, 'Bring in');
  list.querySelector('#tab-demo-a').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.equal(view.current(), 'b');
  view.node.remove();
});

test('#867: tabs without groups keep the flat scrolling list', () => {
  const { parts } = makeStepper({ active: 3 });
  const view = parts.tabsView('flat', 'Flat', [{ id: 'a', label: 'A', nodes: [] }, { id: 'b', label: 'B', nodes: [] }], 'a');
  const list = view.node.querySelector('[role="tablist"]');
  assert.ok(!list.classList.contains('is-grouped'));
  assert.equal(list.querySelectorAll('.step-tab-group').length, 0);
  assert.equal(list.children.length, 2);
});

test('#1103: a step that reads its data on mounting shows a skeleton (aria-busy) until it has answered', async () => {
  const { ctx, stepper, parts } = makeStepper({ active: 3 });
  let answer = () => {};
  ctx.panels.curation.mount = () => new Promise((resolve) => { answer = resolve; });
  parts.showTab('curation');
  assert.equal(ctx.panels.curation.node.getAttribute('aria-busy'), 'true');
  assert.equal(ctx.panels.images.node.hasAttribute('aria-busy'), false);
  answer();
  await settle();
  assert.equal(ctx.panels.curation.node.hasAttribute('aria-busy'), false);
  stepper.remove();
});

test('#1054: a tab has its own address, restored on load; an unknown one opens the first tab', () => {
  const tabs = [{ id: 'gallery', label: 'G', nodes: [] }, { id: 'tasks', label: 'T', nodes: [] }, { id: 'integrity', label: 'I', nodes: [] }];
  history.replaceState(null, '', '/projects/1#images/tasks');
  let { parts } = makeStepper({ active: 3 });
  assert.equal(parts.tabsView('images', 'Images', tabs, 'gallery').current(), 'tasks', 'the address names the tab');
  history.replaceState(null, '', '/projects/1#images/nowhere');
  ({ parts } = makeStepper({ active: 3 }));
  assert.equal(parts.tabsView('images', 'Images', tabs, 'gallery').current(), 'gallery', 'an unknown tab: the first, no error');
  assert.equal(location.hash, '#images/gallery', 'and the address says the tab shown (#3699)');
  history.replaceState(null, '', '/projects/1#curation/tasks');
  ({ parts } = makeStepper({ active: 3 }));
  assert.equal(parts.tabsView('images', 'Images', tabs, 'gallery').current(), 'gallery', 'another step: not this one');
  history.replaceState(null, '', '/projects/1');
});

test('a tab the address names counts as the person\'s choice, so a reload keeps it even when the step has no images', () => {
  const tabs = [{ id: 'gallery', label: 'G', nodes: [] }, { id: 'tasks', label: 'T', nodes: [] }];
  history.replaceState(null, '', '/projects/1#images/gallery');
  let { parts } = makeStepper({ active: 3 });
  assert.equal(parts.tabsView('images', 'Images', tabs, 'tasks').remembered, true, 'the address names the tab');
  localStorage.clear();   // the tab above was written as the last one visited
  history.replaceState(null, '', '/projects/1#images');
  ({ parts } = makeStepper({ active: 3 }));
  assert.equal(parts.tabsView('images', 'Images', tabs, 'tasks').remembered, false, 'no tab in the address, no last visit');
  localStorage.clear();
  history.replaceState(null, '', '/projects/1#images/nowhere');
  ({ parts } = makeStepper({ active: 3 }));
  assert.equal(parts.tabsView('images', 'Images', tabs, 'tasks').remembered, false, 'an unknown tab is no choice');
  history.replaceState(null, '', '/projects/1');
});

test('#1054: choosing a tab writes its address as a history entry; the first tab and showTab write theirs too', () => {
  const tabs = [{ id: 'gallery', label: 'G', nodes: [] }, { id: 'tasks', label: 'T', nodes: [] }];
  history.replaceState(null, '', '/projects/1');
  const { ctx, parts } = makeStepper({ active: 3 });
  const view = parts.tabsView('images', 'Images', tabs, 'gallery');
  ctx.panels.images.node.append(view.node);
  parts.showTab('images');
  assert.equal(location.hash, '#images/gallery');
  view.node.querySelector('#tab-images-tasks').click();
  assert.equal(location.hash, '#images/tasks');
  assert.equal(view.current(), 'tasks');
  parts.showTab('curation');
  assert.equal(location.hash, '#curation');
  parts.showTab('images');
  assert.equal(location.hash, '#images/tasks', 'back to the step: the tab it was on');
  view.select('gallery');   // following an address does not add another entry
  assert.equal(location.hash, '#images/tasks');
  history.replaceState(null, '', '/projects/1');
});

test('#1869: a shortcut that opens a tab writes its address once the step is open; before that showTab writes it', () => {
  const tabs = [{ id: 'gallery', label: 'G', nodes: [] }, { id: 'tasks', label: 'T', nodes: [] }];
  history.replaceState(null, '', '/projects/1');
  const { ctx, parts } = makeStepper({ active: 3 });
  const view = parts.tabsView('images', 'Images', tabs, 'gallery');
  ctx.panels.images.node.append(view.node);
  parts.showTab('curation');
  view.select('tasks', false, true);   // the step is not on screen: the address stays the step on screen
  assert.equal(location.hash, '#curation');
  parts.showTab('images');
  assert.equal(location.hash, '#images/tasks', 'the step opens on the tab the shortcut chose');
  view.select('gallery', false, true);   // a shortcut inside the open step
  assert.equal(location.hash, '#images/gallery');
  history.replaceState(null, '', '/projects/1');
});

test('#1397, #3973: six steps in three groups, Curation (with the map) second and before Annotations', () => {
  assert.deepEqual(STEPS, ['images', 'curation', 'annotations', 'datasets', 'training', 'models']);
  assert.deepEqual(STEP_GROUPS.map(([group]) => group), ['data', 'labels', 'model']);
  assert.deepEqual(PROGRESS_STEPS, STEPS);
  const { stepper, parts } = makeStepper({ active: 3 });
  parts.renderStepper();
  const order = [...stepper.querySelectorAll('.step:not(.step-overview)')].map((b) => b.dataset.step);
  assert.deepEqual(order.slice(1, 3), ['curation', 'annotations']);
  assert.equal(stepper.querySelectorAll('.step-num svg').length, 7, 'every step and the overview show an icon (#2241)');
  assert.ok([...stepper.querySelectorAll('.step-num')].every((n) => n.textContent.trim() === ''), 'no number or "!" inside an icon (#2241)');
  assert.deepEqual(Object.keys(STEP_ICONS), STEPS);
  assert.equal(stepper.querySelector('.step[data-step="images"] .step-metric').textContent, '3');
  assert.equal(stepper.querySelector('.step[data-step="models"] .step-metric').textContent, '–', 'a step with nothing yet shows a dash');
  assert.equal(stepper.querySelectorAll('.step-group').length, 3);
  stepper.remove();
});

test('#3973: the old addresses of Explore and of the tabs of Curation open Curation, on the tile of the old tab', () => {
  assert.deepEqual(routeOf('#explore/map'), ['curation', '']);
  assert.deepEqual(routeOf('#explore/search'), ['curation', '']);
  assert.deepEqual(routeOf('#explore/similar'), ['curation', 'similar']);
  assert.deepEqual(routeOf('#explore/uniqueness'), ['curation', 'low']);
  assert.deepEqual(routeOf('#curation/map'), ['curation', '']);
  assert.deepEqual(routeOf('#curation/label-check'), ['curation', 'labelcheck']);   // #1742
  assert.deepEqual(routeOf('#curation/labelcheck'), ['curation', 'labelcheck']);
  assert.deepEqual(routeOf('#curation/distribution'), ['curation', 'distribution']);
  assert.deepEqual(routeOf('#curation/problems'), ['curation', '']);
  assert.deepEqual(routeOf('#curation'), ['curation', '']);
  assert.deepEqual(routeOf('#explore'), ['curation', '']);
  history.replaceState(null, '', '/projects/1#explore/map');
  assert.deepEqual(hashParts(), ['curation', '']);
  assert.equal(location.hash, '#curation', 'the address is replaced, not added to the history');
  history.replaceState(null, '', '/projects/1#images');
  assert.deepEqual(hashParts(), ['images', '']);
  assert.equal(location.hash, '#images');
});

test('#2365: the address of a comparison of runs stays whole, like the detail of a run', () => {
  history.replaceState(null, '', '/projects/1#training/compare/1,2');
  assert.deepEqual(hashParts(), ['training', 'compare']);
  assert.equal(location.hash, '#training/compare/1,2');
  history.replaceState(null, '', '/projects/1#training/run/3');
  hashParts();
  assert.equal(location.hash, '#training/run/3');
});

test('#1401: the old addresses of the Annotations tabs open the merged ones', () => {
  assert.deepEqual(routeOf('#annotations/next'), ['annotations', 'rounds']);
  for (const old of ['files', 'cvat', 'fiftyone']) assert.deepEqual(routeOf(`#annotations/${old}`), ['annotations', 'sync']);
  assert.deepEqual(routeOf('#annotations/summary'), ['annotations', 'summary']);
  assert.deepEqual(routeOf('#annotations'), ['annotations', '']);
  history.replaceState(null, '', '/projects/1#annotations/next');
  assert.deepEqual(hashParts(), ['annotations', 'rounds']);
  assert.equal(location.hash, '#annotations/rounds');
});

test('#1392: the old address of the Integrity tab opens its section of the settings', () => {
  assert.deepEqual(routeOf('#images/integrity'), ['settings', 'integrity']);
  assert.deepEqual(routeOf('#images/tasks'), ['images', 'tasks']);
  history.replaceState(null, '', '/projects/1#images/integrity');
  assert.deepEqual(hashParts(), ['settings', 'integrity']);
  assert.equal(location.hash, '#settings/integrity');
});

test('the open tab of a step reads its data only once the step is opened (#1891)', () => {
  const { ctx, stepper, parts } = makeStepper({ active: 3 });
  const shown = [];
  const tabs = parts.tabsView('curation', 'Sections', [
    { id: 'a', label: 'A', nodes: [], onShow: () => shown.push('a') },
    { id: 'b', label: 'B', nodes: [], onShow: () => shown.push('b') },
  ], 'a');
  assert.deepEqual(shown, []);   // built with the page, nothing read yet
  tabs.select('b');
  assert.deepEqual(shown, []);   // a tab chosen on a step nobody opened waits too
  parts.showTab('curation');
  assert.deepEqual(shown, ['b']);   // opened: the tab that is open reads once
  tabs.select('a');
  assert.deepEqual(shown, ['b', 'a']);   // later choices read at once
  assert.equal(ctx.panels.curation.mounted, true);
  stepper.remove();
});

test('#1955: Training shows loading, not "split the data first", until the counts are read', () => {
  setMessages({ 'common.loading': 'Loading…', 'gate.need_dataset': 'Split the data first', 'gate.go_datasets': 'Go to Data split', 'step.training': 'Training' }, 'en');
  const { ctx, stepper, mounted, parts } = makeStepper({ active: 3 });
  ctx.datasetCount = null; ctx.runCount = null; ctx.countsRead = false;
  parts.showTab('training');
  assert.equal(parts.gateDatasetNode.hidden, false);
  assert.equal(parts.gateDatasetNode.textContent, 'Loading…');
  assert.equal(parts.gateDatasetNode.querySelector('.btn'), null);
  assert.deepEqual(mounted, []);
  ctx.datasetCount = 5; ctx.runCount = 0; ctx.countsRead = true;   // the counts arrived: the step opens
  parts.showTab('training');
  assert.equal(parts.gateDatasetNode.hidden, true);
  assert.deepEqual(mounted, ['training']);
  stepper.remove();
});

test('#1955: the "split the data first" card shows only once the counts confirm no versions and no runs', () => {
  setMessages({ 'common.loading': 'Loading…', 'gate.need_dataset': 'Split the data first', 'gate.go_datasets': 'Go to Data split', 'step.training': 'Training' }, 'en');
  const { ctx, stepper, parts } = makeStepper({ active: 3 });
  ctx.datasetCount = 0; ctx.runCount = 0; ctx.countsRead = true;
  parts.showTab('training');
  assert.equal(parts.gateDatasetNode.querySelector('.ds-empty p').textContent, 'Split the data first');
  assert.equal(parts.gateDatasetNode.querySelector('.btn.primary').textContent, 'Go to Data split');
  ctx.datasetCount = null; ctx.runCount = null;   // a read that failed leaves the counts empty: the page says it tried
  parts.showTab('training');
  assert.equal(parts.gateDatasetNode.querySelector('.blocked-title').textContent, 'Training');
  stepper.remove();
});

test('#2055: switching the language writes the numbers of the sidebar again in the new format', async () => {
  const { setMessages: setLocale } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
  const { LANGUAGE_EVENT } = await import('../../../../src/activelabel/web/static/js/shell/language.js');
  setLocale({}, 'en');
  const { stepper, parts } = makeStepper({ active: 1600 });
  parts.renderStepper();
  const metric = () => stepper.querySelector('.step[data-step="images"] .step-metric').textContent;
  assert.equal(metric(), '1,600');
  setLocale({}, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent(LANGUAGE_EVENT, { detail: { language: 'pt' } }));
  assert.equal(metric(), '1.600');
  setLocale({}, 'en');
  stepper.remove();
});

test('#2086: the primary action of the open tab sits at the right of the tab row and follows the tab', () => {
  const { parts } = makeStepper({ active: 3 });
  const add = document.createElement('button');
  const view = parts.tabsView('prim', 'Prim', [{ id: 'a', label: 'A', nodes: [], primary: [add] }, { id: 'b', label: 'B', nodes: [] }], 'a');
  const box = view.node.querySelector('.step-tabs-row > .step-tabs-actions');
  assert.ok(box.contains(add) && !box.hidden);
  view.select('b');
  assert.ok(box.hidden && !box.contains(add), 'a tab with no primary leaves the corner empty');
  view.select('a');
  assert.ok(box.contains(add));
});

test('#3973: opening Curation keeps the scope of its map and its problem; another step leaves them out', () => {
  history.replaceState(null, '', '/projects/1?group=g1&cluster=2&scope=3&problem=any#images');
  const { parts } = makeStepper({ active: 3 });
  parts.showTab('curation');
  assert.equal(location.pathname + location.search + location.hash, '/projects/1?group=g1&cluster=2&scope=3&problem=any#curation');
  parts.showTab('models');
  assert.equal(location.search, '', 'the parameters of Curation are not those of Models');
  history.replaceState(null, '', '/projects/1');
});

test('#2565: a step the address already names is completed in place, with its own query, and adds no entry', () => {
  const tabs = [{ id: 'problems', label: 'P', nodes: [] }, { id: 'labelcheck', label: 'L', nodes: [] }];
  history.replaceState(null, '', '/projects/1?group=1#images');
  const { ctx, parts } = makeStepper({ active: 3 });
  const view = parts.tabsView('curation', 'Curation', tabs, 'labelcheck');
  ctx.panels.curation.node.append(view.node);
  parts.showTab('images');
  const before = history.length;
  history.replaceState(null, '', '/projects/1?group=1#curation');   // Back onto an entry with no tab yet
  parts.showTab('curation', false, true);
  assert.equal(history.length, before, 'Forward is kept');
  assert.equal(location.hash, '#curation/labelcheck');
  assert.equal(location.search, '?group=1', 'the query of the entry stays');
  parts.showTab('images');
  assert.equal(history.length, before + 1, 'a step the person opens is still an entry');
  history.replaceState(null, '', '/projects/1');
});

test('#2940: a tab chosen right after its step opened on the bare address completes that entry instead of adding one', () => {
  const tabs = [{ id: 'tasks', label: 'T', nodes: [] }, { id: 'gallery', label: 'G', nodes: [] }];
  history.replaceState(null, '', '/projects/1#datasets');
  const { ctx, parts } = makeStepper({ active: 3 });
  ctx.tab = 'datasets';
  ctx.shown = true;
  const before = history.length;
  parts.showTab('images');   // the module of Images has not arrived: the address is the bare step
  assert.equal(location.hash, '#images');
  const view = parts.tabsView('images', 'Images', tabs, 'tasks');
  view.select('gallery', false, true);   // the command another step sent, once the module arrived
  assert.equal(location.hash, '#images/gallery');
  assert.equal(history.length, before + 1, 'one Back returns to the step that sent the person here');
  view.select('tasks', false, true);
  assert.equal(history.length, before + 2, 'a tab the person picks is still an entry');
  history.replaceState(null, '', '/projects/1');
});

test('#4051: the switcher of projects heads the project in the sidebar, before the steps, and a redraw keeps it', () => {
  setMessages({ 'nav.project': 'Project', 'switcher.label': 'Switch project', 'step.images': 'Images', 'step.curation': 'Curation' }, 'en');
  const { ctx, stepper, parts } = makeStepper({ active: 3 });
  const box = document.createElement('div');
  box.appendChild(stepper);
  document.body.appendChild(box);
  ctx.project.name = 'Cats';
  parts.showTab('images');
  const block = stepper.previousElementSibling;
  assert.equal(block.className, 'side-switch-block');
  assert.equal(block.querySelector('.side-switch-title').textContent, 'Project');
  assert.equal(block.querySelector('.side-switch-name').textContent, 'Cats');
  assert.equal(block.querySelector('.side-switch-dot').textContent, 'C');
  const button = block.querySelector('.side-switch-btn');
  parts.showTab('curation');
  parts.renderStepper();
  assert.equal(stepper.previousElementSibling, block, 'one block, never moved');
  assert.equal(block.querySelector('.side-switch-btn'), button, 'the same switcher: a redraw keeps its popover and its search');
  assert.equal(box.querySelectorAll('.side-switch').length, 1);
  ctx.project.name = 'Dogs';
  parts.renderStepper();
  assert.equal(block.querySelector('.side-switch-name').textContent, 'Dogs', 'a new name draws it again');
  box.remove();
});

test('#3993: a link to a step without its tab keeps the whole address (the filters and the saved filter of the gallery); another step still drops the ones of Curation', () => {
  history.replaceState(null, '', '/projects/1?tag=night&view=v001#images');
  const { ctx, stepper, parts } = makeStepper({ active: 3 });
  ctx.subtabs.images = { current: () => 'gallery', activate: () => {} };
  parts.showTab('images');
  assert.equal(`${location.search}${location.hash}`, '?tag=night&view=v001#images/gallery');
  parts.showTab('models');
  assert.equal(`${location.search}${location.hash}`, '#models', 'the keys Curation also uses go when another step opens');
  stepper.remove();
  history.replaceState(null, '', '/projects/1');
});
