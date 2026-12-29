import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { clearSelection, drawSelection, rareActions, refreshDataSteps } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_selection.js');

/** A step whose grid has `ids` selected out of `total` images. */
function makeStep(ids, total) {
  const step = {
    selBar: document.createElement('div'), selCount: document.createElement('span'),
    selLead: document.createElement('div'), selActions: document.createElement('div'),
    gridTitle: document.createElement('h2'), galleryTotal: total,
    bulk: { node: document.createElement('div'), update: () => {} },
    canEditInApp: () => true, canAnnotate: () => true, projectId: 3, editImages: () => {},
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

test('#3569: a selection shows clear, the primary action and the others behind one ⋯ menu', () => {
  const step = makeStep(['a', 'b'], 10);
  drawSelection(step);
  assert.equal(step.selBar.hidden, false);
  assert.ok(step.selLead.querySelector('#gallery-clear-selection'));
  assert.ok(step.selActions.querySelector('#gallery-annotate'));
  assert.equal(step.selActions.querySelector('#gallery-select-all'), null, 'behind the menu');
  const more = step.selActions.querySelector('#gallery-more');
  more.click();
  assert.deepEqual([...step.selActions.querySelectorAll('[role="menuitem"]')].map((b) => b.id), ['gallery-select-all', 'gallery-edit', 'gallery-exclude']);
  more.click();
});

test('#3569, #1635: with one action besides the primary one it is a button, never a menu of one item', () => {
  const step = makeStep(['a', 'b'], 2);
  step.canEditInApp = () => false;
  drawSelection(step);
  assert.equal(step.selActions.querySelector('#gallery-more'), null);
  assert.equal(step.selActions.querySelector('#gallery-exclude').tagName, 'BUTTON');
  assert.deepEqual(rareActions(step, 2).map((a) => a.id), ['gallery-exclude']);
  step.canEditInApp = () => true;
  step.canAnnotate = () => false;
  assert.deepEqual(rareActions(step, 1).map((a) => a.id), ['gallery-select-all', 'gallery-exclude'], 'FiftyOne is then the primary action');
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

test('#1678: the selection opens in the annotator (a link with those images), and FiftyOne is the secondary action', () => {
  const step = makeStep(['a', 'b', 'c'], 10);
  drawSelection(step);
  const link = step.selActions.querySelector('#gallery-annotate');
  assert.equal(link.getAttribute('href'), '/projects/3/annotate?ids=a%2Cb%2Cc&from=images%2Fgallery', '"Back" returns to the gallery');
  assert.ok(link.classList.contains('primary'));
  step.selActions.querySelector('#gallery-more').click();
  assert.ok(!step.selActions.querySelector('#gallery-edit').classList.contains('primary'));
  step.selActions.querySelector('#gallery-more').click();
});

test('#1678: more images than the address holds give a disabled button, and a project the annotator cannot label has none', () => {
  const many = makeStep(Array.from({ length: 201 }, (_, i) => `i${i}`), 300);
  drawSelection(many);
  assert.equal(many.selActions.querySelector('#gallery-annotate').disabled, true);
  const none = makeStep(['a'], 5);
  none.canAnnotate = () => false;
  drawSelection(none);
  assert.equal(none.selActions.querySelector('#gallery-annotate'), null);
  assert.ok(none.selActions.querySelector('#gallery-edit').classList.contains('primary'));
});
