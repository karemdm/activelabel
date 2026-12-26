import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pause } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { onTyping, TYPING_PAUSE_MS } = await import('../../../src/activelabel/web/static/js/shell/typing.js');

/** Types `text` in the box, as a key would. */
function type(input, text) {
  input.value = text;
  input.dispatchEvent(new window.Event('input'));
}

test('the search runs once, with the last text, after the pause', async () => {
  const input = document.createElement('input');
  const seen = [];
  onTyping(input, (text) => seen.push(text), 20);
  type(input, 'a');
  await pause(10);
  type(input, 'ab');
  await pause(10);
  assert.deepEqual(seen, [], 'every key starts the wait again');
  await pause(40);
  assert.deepEqual(seen, ['ab']);
});

test('cancel drops the search that waits', async () => {
  const input = document.createElement('input');
  const seen = [];
  const cancel = onTyping(input, (text) => seen.push(text), 20);
  type(input, 'x');
  cancel();
  await pause(50);
  assert.deepEqual(seen, []);
});

test('every list waits the same pause by default', () => {
  assert.equal(TYPING_PAUSE_MS, 250);
});
