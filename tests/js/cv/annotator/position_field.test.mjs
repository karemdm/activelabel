import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const p = await import('../../../../src/activelabel/web/static/js/cv/annotator/position_field.js');

setMessages({ 'annotator.position_go': 'Position: type a number and Enter' }, 'en');

/** Types into the field and presses a key; returns the event. */
function key(input, name) {
  const event = new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  input.dispatchEvent(event);
  return event;
}

test('#1662: a typed position is a whole number from 1 to the total', () => {
  assert.equal(p.parsePosition('1', 20), 0);
  assert.equal(p.parsePosition(' 20 ', 20), 19);
  for (const bad of ['0', '21', '2.5', 'abc', '', '-1']) assert.equal(p.parsePosition(bad, 20), null, bad);
});

test('#1662: the field shows the place, a number and Enter go to that image, a wrong one puts the place back', () => {
  const went = [];
  const field = p.createPositionField({ onGo: (at) => went.push(at) });
  document.body.append(field.element);
  field.set(3, 1300);
  const input = field.element.querySelector('input');
  assert.equal(input.value, '4');
  assert.equal(input.getAttribute('aria-label'), 'Position: type a number and Enter');
  assert.match(field.element.textContent, /\/ 1,300$/);
  input.focus();
  input.value = '12';
  const enter = key(input, 'Enter');
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(went, [11]);
  input.focus();
  input.value = '5000';
  key(input, 'Enter');
  assert.deepEqual(went, [11], 'past the end: nothing');
  assert.equal(input.value, '4');
  input.value = '7';
  key(input, 'Escape');
  assert.equal(input.value, '4', 'Esc gives up');
  field.element.remove();
});

test('#1662: the keys typed stay in the field (the arrows do not change the image) and an update waits while it is edited', () => {
  const field = p.createPositionField({ onGo: () => {} });
  document.body.append(field.element);
  field.set(0, 5);
  const input = field.element.querySelector('input');
  let reached = 0;
  document.addEventListener('keydown', () => { reached += 1; });
  input.focus();
  key(input, 'ArrowRight');
  assert.equal(reached, 0);
  input.value = '3';
  field.set(1, 5);
  assert.equal(input.value, '3', 'not overwritten while typing');
  input.blur();
  assert.equal(input.value, '2');
  field.set(0, 0);
  assert.equal(field.element.hidden, true, 'no queue: no position');
  field.element.remove();
});
