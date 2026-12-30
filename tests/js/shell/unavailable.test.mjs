import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setUnavailable, whenOn } = await import('../../../src/activelabel/web/static/js/shell/unavailable.js');

/** A button with a text and a hidden key hint, like the review bar. */
function button() {
  const b = document.createElement('button');
  b.innerHTML = 'Reject <kbd aria-hidden="true">Del</kbd>';
  return b;
}

test('an off control keeps the focus, and its name ends with the reason', () => {
  const b = button();
  setUnavailable(b, true, 'Nothing waits for review');
  assert.equal(b.getAttribute('aria-disabled'), 'true');
  assert.equal(b.disabled, false);
  assert.equal(b.getAttribute('aria-label'), 'Reject. Nothing waits for review');
  assert.equal(b.title, 'Nothing waits for review');
});

test('turned on again, the control is as it was', () => {
  const b = button();
  b.title = 'Reject the suggestion';
  setUnavailable(b, true, 'why');
  setUnavailable(b, false);
  assert.equal(b.hasAttribute('aria-disabled'), false);
  assert.equal(b.hasAttribute('aria-label'), false);
  assert.equal(b.title, 'Reject the suggestion');
});

test('without a reason it is only aria-disabled and keeps its own name', () => {
  const b = document.createElement('button');
  b.setAttribute('aria-label', 'Merge');
  setUnavailable(b, true);
  assert.equal(b.getAttribute('aria-label'), 'Merge');
  assert.equal(b.getAttribute('aria-disabled'), 'true');
});

test('the handler does not run while the control is off', () => {
  const b = button();
  let runs = 0;
  b.addEventListener('click', whenOn(() => { runs += 1; }));
  document.body.append(b);
  setUnavailable(b, true, 'why');
  b.click();
  assert.equal(runs, 0);
  setUnavailable(b, false);
  b.click();
  assert.equal(runs, 1);
});
