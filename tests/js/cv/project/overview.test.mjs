import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { balanceColumns, cardColumns, classesOpener, dataCards, nextOf, nextText, overviewAction, overviewPanel } = await import('../../../../src/activelabel/web/static/js/cv/project/overview.js');

/* the answer of GET /projects/{id}/summary the panel reads; each test may change it, `reads` counts the calls */
const SUMMARY = {
  totals: { images: 3, active: 3, excluded: 0, measured: 0 }, issues: {}, annotated: 0, without_annotations: 3,
  coverage: 0, boxes: 0, classes: [{ name: 'cat', images: 0, objects: 0 }, { name: 'dog', images: 0, objects: 0 }],
};
let reads = 0;
globalThis.fetch = async () => { reads += 1; return { ok: true, status: 200, text: async () => JSON.stringify(SUMMARY) }; };

setMessages({
  'step.overview': 'Overview', 'step.images': 'Images', 'step.annotations': 'Annotations', 'step.curation': 'Curation',
  'step.datasets': 'Data split', 'step.training': 'Training', 'step.models': 'Models', 'step.state_done': 'done',
  'step.state_attention': 'needs attention', 'project.group_data': 'Data', 'project.group_labels': 'Labels', 'project.group_model': 'Model',
  'overview.continue': 'Continue: {step}', 'overview.first_steps': 'Getting started', 'overview.item_images': 'Add images',
  'overview.item_images_hint': 'Upload.', 'overview.act_images': 'Add images', 'step.explore': 'Explore', 'overview.item_explore': 'Explore the clusters',
  'overview.item_explore_hint': 'Map.', 'overview.act_explore': 'Compute the map', 'overview.item_annotate': 'Annotate the first round',
  'overview.item_annotate_hint': 'Label.', 'overview.act_annotate': 'Open rounds', 'overview.act_annotate_app': 'Annotate in the app', 'status.images_active_other': '{n} images', 'status.classes_other': '{n} classes',
  'status.images_none': 'No images', 'status.not_analyzed': 'Not analyzed', 'status.models_none': 'No model',
  'projects.updated': 'Updated', 'ovc.health': 'Data health', 'ovc.open_images': 'Open images', 'ovc.review': 'Review',
  'common.loading': 'Loading…', 'ovc.curation_none': 'Not analyzed yet.', 'ovc.health_none': 'No active images yet.',
  'overview.next.curation_todo': 'Analyze the images.', 'overview.next.curation_attention': 'Review the problems.',
  'overview.next.training_busy': 'A training is under way.',
}, 'en');

const project = (counts) => ({ id: 1, name: 'Cats', task: 'detection', classes: ['cat', 'dog'], counts, created: '2026-01-02T00:00:00' });

test('#861: the way on is the first step not done, and none when every step is done', () => {
  const ctx = { project: project({ active: 10, annotated: 10 }) };
  assert.equal(nextOf(ctx), 'curation');
  assert.deepEqual(overviewAction(ctx), { step: 'curation', label: 'Continue: Curation', text: 'Analyze the images.' });
  const done = { project: project({ active: 10, annotated: 10, analyzed: 10, with_issues: 0 }), datasetCount: 1, runCount: 1, modelCount: 1 };
  assert.equal(nextOf(done), '');
  assert.equal(overviewAction(done), null);
});

test('#1394: the panel has no step strip and no meta line, and one primary: Continue', () => {
  const opened = [];
  const ctx = { project: { ...project({ active: 3, annotated: 3, tasks: 2 }), description: 'Cats and dogs' } };
  const panel = overviewPanel({ ctx, showTab: (step) => opened.push(step) });
  document.body.appendChild(panel.node);
  panel.mount();
  assert.equal(panel.node.querySelector('.ov-meta'), null);
  assert.equal(panel.node.querySelector('.ov-pipeline'), null);
  assert.equal(panel.node.querySelector('.ov-checklist'), null);
  assert.equal(panel.node.querySelector('.ov-desc').textContent, 'Cats and dogs');
  assert.equal(panel.node.querySelector('.ov-desc').dataset.tip, 'Cats and dogs', '#3856: the description cut to one line shows whole when the keyboard stops on it');
  assert.equal(panel.node.querySelector('.ov-desc').getAttribute('tabindex'), '0');
  const primary = panel.node.querySelectorAll('.btn.primary');
  assert.equal(primary.length, 1);
  assert.equal(primary[0].textContent, 'Continue: Curation');   // Explore is optional: "continue" passes it
  primary[0].click();
  assert.deepEqual(opened, ['curation']);
  panel.node.remove();
});

test('#2265: with a place in the title row the way on goes there, not on a line of its own', () => {
  const slot = document.createElement('div');
  const ctx = { tab: 'overview', project: project({ active: 3, annotated: 3 }), primarySlot: () => slot };
  const panel = overviewPanel({ ctx, showTab: () => {} });
  panel.mount();
  assert.equal(slot.querySelector('[data-act="overview-next"]').textContent, 'Continue: Curation');
  assert.equal(panel.node.querySelector('[data-act="overview-next"]'), null);
  assert.equal(panel.node.querySelector('.ov-head'), null);   // no description, no empty row
  assert.ok(panel.node.querySelector('#ov-title'));
  ctx.tab = 'images';
  panel.refresh();
  assert.ok(panel.node.querySelector('[data-act="overview-next"]'));   // another step owns the title row: the button stays in the panel
});

test('#1393: a new project shows the checklist and no Continue; its current row holds the only primary', () => {
  const ctx = { project: project({ active: 3 }) };
  const panel = overviewPanel({ ctx, showTab: () => {} });
  panel.mount();
  assert.ok(panel.node.querySelector('.ov-checklist'));
  assert.equal(panel.node.querySelector('[data-act="overview-next"]'), null);
  assert.equal(panel.node.querySelectorAll('.btn.primary').length, 1);
  assert.equal(panel.node.querySelector('.is-current').getAttribute('data-item'), 'annotate');
  assert.equal(panel.node.querySelectorAll('.ov-card').length, 0);   // no data, no cards
  ctx.project = project({ active: 3, annotated: 3 });
  panel.refresh();
  assert.equal(panel.node.querySelector('.ov-checklist'), null);
  assert.ok(panel.node.querySelector('[data-act="overview-next"]'));
});

test('#861: the panel redraws with the project and draws nothing before it is read', () => {
  const ctx = { project: null };
  const panel = overviewPanel({ ctx, showTab: () => {} });
  panel.mount();
  assert.equal(panel.node.children.length, 0);
});

test('#861: the cards read the summary once per change of the counts and lead to their steps', async () => {
  const opened = [];
  const ctx = { project: project({ active: 3, annotated: 3, analyzed: 3 }) };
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
  ctx.project = project({ active: 4, annotated: 3, analyzed: 3 });
  panel.refresh();
  await settle();
  assert.equal(reads, before + 2);
  panel.node.querySelector('.ov-curation [data-step="curation"]').click();
  assert.deepEqual(opened, ['curation']);
});

test('#861: the versions and models cards follow the lists the steps read', async () => {
  const ctx = { project: project({ active: 3, annotated: 3 }) };
  const panel = overviewPanel({ ctx, showTab: () => {} });
  panel.mount();
  await settle();
  assert.equal(panel.node.querySelector('.ov-models'), null);
  ctx.models = [{ number: 1, source: 'public', label: 'Public net', current: true }];
  panel.refresh();
  assert.equal(panel.node.querySelector('.ov-models .ov-key').textContent, 'm1');
});

test('#861: the activity card follows the job polls, and the training card the runs', async () => {
  const ctx = { project: project({ active: 3, annotated: 3 }), watchers: [] };
  const panel = overviewPanel({ ctx, showTab: () => {} });
  panel.mount();
  await settle();
  assert.equal(ctx.watchers.length, 1);
  ctx.jobs = [{ id: 7, kind: 'analyze', status: 'running', created: '2026-12-01T10:00:00' }];
  ctx.watchers.forEach((watch) => watch());
  assert.equal(panel.node.querySelectorAll('.ov-activity .ov-stat').length, 1);
  ctx.runs = [{ number: 1, status: 'done', model: 'resnet18' }];
  panel.refresh();
  await settle();
  assert.ok(panel.node.querySelector('.ov-training .ov-rows'));
});

test('#1393: only the cards with data are drawn', () => {
  const ctx = { project: project({ active: 3, annotated: 3 }), models: [], runs: [{ number: 1, status: 'done' }] };
  const cards = dataCards(ctx, null, () => {}, { metrics: null, label: '' });
  assert.deepEqual(cards.map((c) => [...c.classList].find((k) => /^ov-(?!card)/.test(k))), ['ov-health', 'ov-training']);
});

test('#2636: the data cards go in the wide column, the lists of the steps in the other; an empty column is not drawn', () => {
  const card = (kind) => { const c = document.createElement('section'); c.className = `card ov-card ${kind}`; return c; };
  const cols = cardColumns([card('ov-health'), card('ov-curation'), card('ov-versions'), card('ov-models')]);
  assert.deepEqual(cols.map((c) => c.className), ['ov-col ov-col-main', 'ov-col']);
  assert.deepEqual([...cols[1].children].map((c) => c.classList[2]), ['ov-versions', 'ov-models']);
  assert.deepEqual(cardColumns([card('ov-training')]).map((c) => c.className), ['ov-col'], 'only lists: one column, not the wide one');
  assert.deepEqual(cardColumns([]), []);
});

/**
 * Columns of cards with the heights given, laid out as the page does: a card's height is its own, a column's the sum
 * of its cards with a gap of 16 between them.
 * @param {number[][]} heights The heights of the cards of the wide and of the narrow column.
 * @param {string} template The grid columns of the box (one value: the narrow window).
 * @returns {HTMLElement} The box.
 */
function laidOut(heights, template = '600px 400px') {
  const kinds = ['ov-health', 'ov-versions', 'ov-models', 'ov-training', 'ov-activity'];
  const cards = heights.flat().map((h, i) => {
    const c = document.createElement('section');
    c.className = `card ov-card ${kinds[i]}`;
    c.getBoundingClientRect = () => ({ height: h });
    return c;
  });
  const box = document.createElement('div');
  box.style.gridTemplateColumns = template;
  box.append(...cardColumns(cards));
  for (const col of box.children) {
    col.style.rowGap = '16px';
    col.getBoundingClientRect = () => {
      const own = [...col.children].map((c) => c.getBoundingClientRect().height);
      return { height: own.reduce((a, b) => a + b, 0) + 16 * Math.max(0, own.length - 1) };
    };
  }
  document.body.append(box);
  return box;
}

test('#3317: a card of the narrow column goes under a short Data health when the columns end closer, the lower one on a tie', () => {
  const box = laidOut([[300], [160, 200, 200]]);
  balanceColumns(box);
  const [main, side] = box.children;
  assert.deepEqual([...main.children].map((c) => c.classList[2]), ['ov-health', 'ov-training']);
  assert.deepEqual([...side.children].map((c) => c.classList[2]), ['ov-versions', 'ov-models']);
  box.remove();
  const tall = laidOut([[325], [120, 169, 228]]);   // the Overview of #3317: Training would leave the band on the right, Models evens them
  balanceColumns(tall);
  assert.deepEqual([...tall.children].map((col) => [...col.children].map((c) => c.classList[2])), [['ov-health', 'ov-models'], ['ov-versions', 'ov-training']]);
  tall.remove();
});

test('#3317: columns already even, a narrow window or one card on the right stay as they are', () => {
  for (const [heights, template] of [[[[500], [160, 200]], '600px 400px'], [[[300], [160, 200, 200]], '1000px'], [[[100], [600]], '600px 400px']]) {
    const box = laidOut(heights, template);
    const before = [...box.children].map((col) => col.children.length);
    balanceColumns(box);
    assert.deepEqual([...box.children].map((col) => col.children.length), before, JSON.stringify(heights) + template);
    box.remove();
  }
});

test('#2144: the training card names its model from the brief catalog, not the 1.2 MB full one', async () => {
  const urls = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (url) => { urls.push(String(url)); return before(url); };
  try {
    const ctx = { project: project({ active: 3, annotated: 3 }), watchers: [], runs: [{ number: 1, status: 'done', model: 'resnet18' }] };
    const panel = overviewPanel({ ctx, showTab: () => {} });
    panel.mount();
    await settle();
    const catalog = urls.filter((u) => u.includes('/training/catalog'));
    assert.equal(catalog.length, 1);
    assert.match(catalog[0], /brief=true/);
  } finally {
    globalThis.fetch = before;
  }
});

test('#4065: the sentence beside Continue follows the state of the step it opens and describes the button', () => {
  assert.equal(nextText('curation', { project: project({ active: 4, analyzed: 4, with_issues: 2 }) }), 'Review the problems.');
  assert.equal(nextText('training', { project: project({}), runActive: true }), 'A training is under way.');
  const slot = document.createElement('div');
  const ctx = { tab: 'overview', project: project({ active: 3, annotated: 3 }), primarySlot: () => slot };
  overviewPanel({ ctx, showTab: () => {} }).mount();
  const button = slot.querySelector('[data-act="overview-next"]');
  assert.equal(slot.querySelector('.ov-next-text').textContent, 'Analyze the images.');
  assert.equal(button.getAttribute('aria-describedby'), 'ov-next-text');
});

test('#4065: the goal line opens Images with only the classes under the goal; without that filter it has no link', () => {
  const calls = [];
  const opener = classesOpener({ panels: { images: { showClasses: (names) => calls.push(['classes', names]) } } }, (step, push) => calls.push(['tab', step, push]));
  opener(['cat']);
  assert.deepEqual(calls, [['classes', ['cat']], ['tab', 'images', true]]);
  assert.equal(classesOpener({ panels: {} }, () => {}), null);
});
