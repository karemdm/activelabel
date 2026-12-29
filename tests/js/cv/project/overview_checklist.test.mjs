import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { checklistPanel, checklistRows, isNewProject } = await import('../../../../src/activelabel/web/static/js/cv/project/overview_checklist.js');

setMessages({
  'overview.first_steps': 'Getting started', 'overview.needs_images': 'Add images first.', 'overview.item_images': 'Add images', 'overview.item_images_hint': 'Upload.',
  'overview.act_images': 'Add images', 'overview.item_explore': 'Explore the clusters', 'overview.item_explore_hint': 'Map.',
  'overview.act_explore': 'Compute the map', 'overview.item_annotate': 'Annotate the first round', 'overview.item_annotate_hint': 'Label.',
  'overview.act_annotate': 'Open rounds', 'overview.act_annotate_app': 'Annotate in the app', 'step.images': 'Images',
  'status.images_none': 'No images', 'status.images_active_other': '{n} images', 'status.map_none': 'No map',
  'status.clusters_other': '{n} clusters', 'status.annotations_none': 'No annotations',
}, 'en');

const ctx = (counts, map) => ({ project: { id: 1, task: 'detection', classes: [], counts }, map });

test('#1393: a project is new without images or without any annotation', () => {
  assert.equal(isNewProject(ctx({})), true);
  assert.equal(isNewProject(ctx({ active: 5 })), true);
  assert.equal(isNewProject(ctx({ active: 5, annotated: 1 })), false);
  assert.equal(isNewProject(ctx({ active: 5, empty: 2 })), false);
});

test('#1393: the rows lead to the real tabs and the first one not done and needed is the current one (the map is optional)', () => {
  const rows = checklistRows(ctx({ active: 5 }));
  assert.deepEqual(rows.map((r) => r.href), ['#images', '#explore/map', '#annotations/annotate']);
  assert.deepEqual(rows.map((r) => r.done), [true, false, false]);
  const node = checklistPanel(ctx({ active: 5 }));
  assert.equal(node.querySelector('.is-current').getAttribute('data-item'), 'annotate');
  assert.equal(node.querySelectorAll('.btn.primary').length, 1);
  assert.equal(node.querySelector('.btn.primary').getAttribute('href'), '#annotations/annotate');
  assert.equal(node.querySelector('.btn.primary').textContent, 'Annotate in the app');
  assert.equal(node.querySelector('[data-item="explore"] .btn').getAttribute('href'), '#explore/map');
  assert.equal(node.querySelector('[data-item="images"] .ov-check-hint').textContent, '5 images');
  assert.equal(node.querySelector('[data-item="annotate"] .ov-check-link').getAttribute('href'), '#annotations/rounds');
});

test('#2083: a regression project has no link to the app annotator', () => {
  const rows = checklistRows({ ...ctx({ active: 5 }), project: { task: 'regression', counts: { active: 5 } } });
  const annotate = rows.find((r) => r.key === 'annotate');
  assert.equal(annotate.secondary, null);
  assert.equal(annotate.href, '#annotations/rounds');
});

test('#3573: a regression project is sent to the Images step to type the values, with its own words', () => {
  const project = { task: 'regression', counts: { active: 5 }, capabilities: { numeric_targets: true } };
  const rows = checklistRows({ project });
  const annotate = rows.find((r) => r.key === 'annotate');
  assert.equal(annotate.href, '#images');
  assert.equal(annotate.step, 'images');
  const node = checklistPanel({ project });
  assert.equal(node.querySelector('.btn.primary').getAttribute('href'), '#images');
  assert.equal(node.querySelector('[data-item="annotate"] strong').textContent, 'overview.item_values');
});

test('#1393: a project without images has Add images as its primary', () => {
  const node = checklistPanel(ctx({}));
  assert.equal(node.querySelector('.is-current').getAttribute('data-item'), 'images');
  assert.equal(node.querySelector('.btn.primary').textContent, 'Add images');
  const ready = checklistPanel(ctx({ active: 5 }, { ready: true, clusters: 4 }));
  assert.equal(ready.querySelector('.is-current').getAttribute('data-item'), 'annotate');
  assert.equal(ready.querySelector('[data-item="explore"] .ov-check-hint').textContent, '4 clusters');
});

test('#1686: "Add images" asks the Images step to open the dialog that adds them', () => {
  const page = ctx({});
  const node = checklistPanel(page);
  assert.notEqual(page.openNewTask, true);
  node.querySelector('[data-act="check-images"]').click();
  assert.equal(page.openNewTask, true);
});

test('#2290: without images only Add images works, and the rows are numbered in the order shown', () => {
  const node = checklistPanel(ctx({}));
  assert.equal(node.querySelector('[data-act="check-images"]').getAttribute('href'), '#images');
  for (const key of ['explore', 'annotate']) {
    const act = node.querySelector(`[data-act="check-${key}"]`);
    assert.equal(act.tagName, 'BUTTON');
    assert.equal(act.disabled, true);
    assert.equal(node.querySelector(`[data-item="${key}"] .ov-check-hint`).textContent, 'Add images first.');
  }
  assert.equal(node.querySelector('[data-item="annotate"] .ov-check-link'), null);
  assert.deepEqual([...node.querySelectorAll('.ov-mark')].map((m) => m.textContent), ['1', '2', '3']);
});
