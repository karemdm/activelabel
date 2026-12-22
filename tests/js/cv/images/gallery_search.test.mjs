import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until, wait } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { nameSearch } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_search.js');
setMessages({ 'gal.search': 'Search by file name', 'gal.search_placeholder': 'File name' }, 'en');

function make(delay = 20) {
  const state = { value: '', calls: [] };
  const s = nameSearch({ value: () => state.value, apply: (text) => { state.value = text; state.calls.push(text); }, delay });
  return { state, s, panel: s.panel.querySelector('input'), bar: s.bar.querySelector('input') };
}
const type = (input, text) => { input.value = text; input.dispatchEvent(new window.Event('input')); };

test('#1396: typing waits for a pause and asks once with the trimmed text', async () => {
  const { state, panel } = make();
  type(panel, 'a'); type(panel, 'ab'); type(panel, ' abc ');
  assert.deepEqual(state.calls, []);
  await until(() => state.calls.length > 0, { message: 'the search asks after the pause' });
  assert.deepEqual(state.calls, ['abc']);
});

test('#1396: both boxes show the same text; Enter does not wait; Escape clears', async () => {
  const { state, s, panel, bar } = make(1000);
  type(bar, 'img');
  assert.equal(panel.value, 'img');
  bar.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.deepEqual(state.calls, ['img']);
  panel.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.deepEqual(state.calls, ['img', '']);
  assert.equal(bar.value, '');
  state.value = 'x'; s.sync();
  assert.equal(panel.value, 'x');
});
