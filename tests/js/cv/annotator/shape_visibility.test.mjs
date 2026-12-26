import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const v = await import('../../../../src/activelabel/web/static/js/cv/annotator/shape_visibility.js');

const rows = [{ place: 0, name: 'cat' }, { place: 2, name: 'dog' }, { place: 3, name: 'cat' }];

test('annot r3: the rule takes only the nodes of the labels layer of the hidden places away', () => {
  assert.equal(v.hiddenRule(new Set()), '');
  assert.equal(v.hiddenRule(new Set([3, 0])), '.canvas [data-layer="labels"] [data-place="0"],\n.canvas [data-layer="labels"] [data-place="3"] { display: none; }');
});

test('annot r3: a class shown alone hides the rows of every other class; a place without a row is not hidden', () => {
  assert.deepEqual([...v.hiddenPlaces(rows, new Set([9]), null)], []);
  assert.deepEqual([...v.hiddenPlaces(rows, new Set([0]), 'dog')].sort(), [0, 3]);
  assert.deepEqual([...v.hiddenPlaces(rows, new Set(), 'cat')], [2]);
});

test('annot r3: the eye hides and shows a shape, Shift shows only its class and again every class, another image forgets', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const hide = v.createShapeVisibility(host);
  const style = host.querySelector('style');
  hide.sync('a|4', rows);
  hide.eye(2, false);
  assert.equal(hide.isHidden(2), true);
  assert.match(style.textContent, /data-place="2"/);
  hide.eye(2, false);
  assert.equal(style.textContent, '');
  hide.eye(0, true);
  assert.equal(hide.alone(), 'cat');
  assert.deepEqual([...hide.places()], [2]);
  hide.eye(2, false);
  assert.equal(hide.alone(), null, 'the eye of a row hidden by the class shown alone brings every class back');
  hide.eye(3, true);
  hide.eye(0, true);
  assert.equal(hide.alone(), null, 'Shift again on the same class: every class');
  hide.eye(0, false);
  hide.sync('a|4', rows);
  assert.equal(hide.isHidden(0), true, 'the same image keeps the choice');
  hide.sync('a|3', rows);
  assert.equal(hide.isHidden(0), false, 'a shape added or removed: every shape shown again');
  hide.eye(3, true);
  hide.show(2);
  assert.equal(hide.alone(), null, 'showing a shape of another class ends the class shown alone');
  host.remove();
});
