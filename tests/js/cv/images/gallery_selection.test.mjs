import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { clearSelection, drawSelection, refreshDataSteps } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_selection.js');

/** A step whose grid has `ids` selected out of `total` images. */
function makeStep(ids, total) {
  const step = {
    selBar: document.createElement('div'), selCount: document.createElement('span'),
    selLead: document.createElement('div'), selActions: document.createElement('div'),
    gridTitle: document.createElement('h2'), galleryTotal: total,
    bulk: { node: document.createElement('div'), update: () => {} },
    canEditInApp: () => true, editImages: () => {},
  };
  step.gridTitle.tabIndex = -1;
  step.grid = { selected: new Set(ids), setSelected: (list) => { step.grid.selected = new Set(list); } };
  document.body.replaceChildren(step.selBar, step.selLead, step.selActions, step.gridTitle);
  return step;
}

test('nothing selected hides the bar', () => {
  const step = makeStep([], 10);
  drawSelection(step);
  assert.equal(step.selBar.hidden, true);
  assert.equal(step.selActions.childNodes.length, 0);
});

test('a selection shows clear, select every image and edit', () => {
  const step = makeStep(['a', 'b'], 10);
  drawSelection(step);
  assert.equal(step.selBar.hidden, false);
  assert.ok(step.selLead.querySelector('#gallery-clear-selection'));
  assert.ok(step.selActions.querySelector('#gallery-select-all'));
  assert.ok(step.selActions.querySelector('#gallery-edit'));
});

test('clearing empties the selection and focuses the title of the grid', () => {
  const step = makeStep(['a'], 1);
  clearSelection(step);
  assert.equal(step.grid.selected.size, 0);
  assert.equal(document.activeElement, step.gridTitle);
});

test('refreshDataSteps reads Explore and Curation again only when they are mounted', () => {
  const seen = [];
  const panel = (name, mounted) => ({ mounted, refresh: () => seen.push(name) });
  refreshDataSteps({ ctx: { panels: { explore: panel('explore', true), curation: panel('curation', false) } } });
  assert.deepEqual(seen, ['explore']);
});
