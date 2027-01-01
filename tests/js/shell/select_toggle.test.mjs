import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { allSelected, selectToggle } = await import('../../../src/activelabel/web/static/js/shell/select_toggle.js');

test('#3569: one button selects every image of the filter and, with a selection, clears it', async () => {
  setMessages({ 'cur.select_all_n': 'Select all ({n})', 'gal.clear_n': 'Clear selection ({n})' }, 'en');
  const froms = [];
  const grid = { selected: new Set(), allIds: async () => ['a', 'b', 'c'], setSelected: (ids) => { grid.selected = new Set(ids); } };
  const line = { from: (source) => froms.push(source) };
  const all = selectToggle(grid, line, 3);
  assert.equal(all.dataset.act, 'all');
  assert.equal(all.textContent, 'Select all (3)');
  all.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([...grid.selected], ['a', 'b', 'c']);
  assert.deepEqual(froms, ['all']);
  const clear = selectToggle(grid, line, 3);   // all 3 of the 3 are selected
  assert.equal(clear.dataset.act, 'clear');
  assert.equal(clear.textContent, 'Clear selection (3)');
  assert.equal(clear.getAttribute('aria-pressed'), 'true');
  clear.click();
  assert.equal(grid.selected.size, 0);
  assert.equal(selectToggle(grid, line, 0).disabled, true, 'an empty filter has nothing to select');
  assert.equal(selectToggle(grid, null, 3).title, 'cur.select_all', 'the same title on every screen, with or without a selection line');
});

test('#4399: with a partial selection the button stays Select all (N) and selects the rest; it clears only with all selected and keeps its width', async () => {
  setMessages({ 'cur.select_all_n': 'Select all ({n})', 'gal.clear_n': 'Clear selection ({n})' }, 'en');
  const grid = { selected: new Set(['a']), allIds: async () => ['a', 'b', 'c'], setSelected: (ids) => { grid.selected = new Set(ids); } };
  const partial = selectToggle(grid, null, 3);
  assert.equal(partial.dataset.act, 'all', 'the same button as with nothing selected');
  assert.equal(partial.textContent, 'Select all (3)');
  assert.equal(partial.getAttribute('aria-pressed'), 'false');
  partial.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(grid.selected.size, 3);
  assert.equal(allSelected(grid, 3), true);
  assert.equal(allSelected(grid, 4), false);
  assert.equal(allSelected({ selected: new Set() }, 0), false, 'no image: nothing is all selected');
  document.body.replaceChildren(partial);
  Object.defineProperty(partial, 'offsetWidth', { value: 120 });
  const clear = selectToggle(grid, null, 3, partial);
  assert.equal(clear.dataset.act, 'clear');
  assert.equal(clear.style.minWidth, '120px', 'it keeps the width of Select all, so it does not jump');
  document.body.replaceChildren(clear);
  assert.equal(selectToggle(grid, null, 3, clear).style.minWidth, '120px', 'and keeps it while it stays Clear selection');
});
