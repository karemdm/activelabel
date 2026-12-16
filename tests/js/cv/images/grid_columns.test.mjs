import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { COLUMNS, autoColumns, columnsControl, savedColumns } = await import('../../../../src/activelabel/web/static/js/cv/images/grid_columns.js');

setMessages({ 'gal.columns': 'Columns', 'gal.columns_auto': 'Auto' }, 'en');

/** A grid box that says it is `width` pixels wide. */
function box(width) {
  const grid = document.createElement('div');
  grid.getBoundingClientRect = () => ({ width });
  return grid;
}

test('#1395: the automatic count fits thumbnails of about 112 px and stays between 4 and 12', () => {
  assert.equal(autoColumns(1011), 8);   // a 1600 px screen with the filters beside the grid
  assert.equal(autoColumns(1331), 10);
  assert.equal(autoColumns(100), COLUMNS.min);
  assert.equal(autoColumns(5000), COLUMNS.max);
});

test('#1395: with nothing saved the slider follows the width; moving it keeps the choice, and Auto goes back', () => {
  localStorage.clear();
  const grid = box(1011);
  const control = columnsControl(grid);
  assert.equal(control.range.value, '8');
  assert.ok(!grid.classList.contains('has-cols'));
  assert.equal(control.node.querySelector('#gallery-cols-auto').hidden, true);
  control.range.value = '6';
  control.range.dispatchEvent(new window.Event('input'));
  assert.equal(savedColumns(), 6);
  assert.equal(grid.style.getPropertyValue('--cols'), '6');
  assert.ok(grid.classList.contains('has-cols'));
  assert.equal(columnsControl(box(1011)).range.value, '6', 'the choice is read again on the next visit');
  control.node.querySelector('#gallery-cols-auto').click();
  assert.equal(savedColumns(), null);
  assert.equal(control.range.value, '8');
  assert.ok(!grid.classList.contains('has-cols'));
  localStorage.clear();
});

test('#1395: a saved number out of range is ignored', () => {
  localStorage.setItem('al-gallery-cols', '30');
  assert.equal(savedColumns(), null);
  localStorage.clear();
});
