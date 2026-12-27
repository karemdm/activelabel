import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { COLUMNS, autoColumns, columnsControl, maxColumns, savedColumns } = await import('../../../../src/activelabel/web/static/js/cv/images/grid_columns.js');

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

test('#1682: the slider never offers more columns than fit, and a wider saved choice is kept but not used', () => {
  localStorage.clear();
  assert.equal(maxColumns(880), 7);
  const grid = box(880);
  const control = columnsControl(grid);
  assert.equal(control.range.max, '7');
  control.range.value = '7';
  control.range.dispatchEvent(new window.Event('input'));
  localStorage.setItem('al-gallery-cols', '12');   // chosen on a larger screen
  const narrow = box(880);
  const again = columnsControl(narrow);
  assert.equal(again.range.value, '7');
  assert.equal(narrow.style.getPropertyValue('--cols'), '7');
  assert.equal(savedColumns(), 12, 'the choice stays saved for the larger screen');
  const wide = columnsControl(box(1900));
  assert.equal(wide.range.max, '12');
  assert.equal(wide.range.value, '12');
  localStorage.clear();
});

test('a grid too narrow for more than the fewest columns has no slider, and a saved choice is not forced on it', () => {
  localStorage.clear();
  localStorage.setItem('al-gallery-cols', '6');
  const narrow = box(430);
  const control = columnsControl(narrow);
  assert.equal(control.node.hidden, true);
  assert.ok(!narrow.classList.contains('has-cols'));
  assert.equal(savedColumns(), 6, 'the choice stays saved for a wider screen');
  const wide = box(1011);
  assert.equal(columnsControl(wide).node.hidden, false);
  assert.ok(wide.classList.contains('has-cols'));
  localStorage.clear();
});

test('the resize listener follows the window while the gallery is on screen and is removed once it is left', () => {
  localStorage.clear();
  let width = 1011;
  const grid = document.createElement('div');
  grid.getBoundingClientRect = () => ({ width });
  document.body.append(grid);
  const control = columnsControl(grid);
  assert.equal(control.range.value, '8');
  width = 1331;
  window.dispatchEvent(new window.Event('resize'));
  assert.equal(control.range.value, '10', 'on screen: the window resize redraws it');
  grid.remove();
  width = 500;
  window.dispatchEvent(new window.Event('resize'));
  assert.equal(control.range.value, '10', 'left: nothing is redrawn');
  document.body.append(grid);
  window.dispatchEvent(new window.Event('resize'));
  assert.equal(control.range.value, '10', 'and the listener is gone for good');
  grid.remove();
});
