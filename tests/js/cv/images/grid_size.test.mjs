import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { THUMB_SIZES, savedSize, sizeControl } = await import('../../../../src/activelabel/web/static/js/cv/images/grid_size.js');
setMessages({ 'grid.size': 'Thumbnail size', 'grid.size_s': 'S', 'grid.size_m': 'M', 'grid.size_l': 'L', 'grid.size_s_help': 'Small thumbnails', 'grid.size_m_help': 'Medium thumbnails', 'grid.size_l_help': 'Large thumbnails' }, 'en');

test('#4121: S | M | L starts on M, gives the list the class of the size chosen and keeps it in the browser', () => {
  localStorage.clear();
  assert.deepEqual(THUMB_SIZES, ['s', 'm', 'l']);
  const list = document.createElement('ul');
  const control = sizeControl(list);
  assert.equal(control.node.getAttribute('role'), 'radiogroup');
  assert.equal(control.node.getAttribute('aria-label'), 'Thumbnail size');
  assert.equal(control.node.textContent, 'SML');
  const inputs = [...control.node.querySelectorAll('input')];
  assert.deepEqual(inputs.map((i) => i.getAttribute('aria-label')), ['Small thumbnails', 'Medium thumbnails', 'Large thumbnails']);
  assert.equal(new Set(inputs.map((i) => i.name)).size, 1, 'one group');
  assert.ok(inputs[1].checked);
  assert.ok(list.classList.contains('size-m'));
  inputs[0].checked = true;
  inputs[0].dispatchEvent(new window.Event('change'));
  assert.equal(savedSize(), 's');
  assert.deepEqual([...list.classList], ['size-s']);
  const again = document.createElement('ul');
  const other = sizeControl(again);
  assert.ok(again.classList.contains('size-s'), 'the next grid opens with the size chosen');
  assert.ok(other.node.querySelector('input[value="s"]').checked);
  assert.notEqual(other.node.querySelector('input').name, inputs[0].name, 'each control has its own group');
  localStorage.setItem('al-thumb-size', 'huge');
  assert.equal(savedSize(), 'm', 'an unknown value falls back to medium');
  localStorage.clear();
});
