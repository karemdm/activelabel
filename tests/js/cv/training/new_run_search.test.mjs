import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { SEARCH_LIMITS, drawDrawn, readSearch, searchFields, searchSpace } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_search.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

test('readSearch: the trials and the seed are whole numbers inside the limits of the server', () => {
  const read = (trials, seed) => readSearch({ st: { search: { trials, seed } } });
  assert.deepEqual(read('10', '0'), { trials: 10, seed: 0 });
  assert.match(read('0', '0').error, /1/);
  assert.match(read(String(SEARCH_LIMITS.trials + 1), '0').error, /50/);
  assert.ok(read('2.5', '0').error && read('', '0').error && read('3', '-1').error);
});

test('searchFields: typing in a field keeps its text and tells the dialog', () => {
  let changes = 0;
  const fm = { st: { search: { trials: '10', seed: '0' } }, onChange: () => { changes += 1; } };
  const box = searchFields(fm);
  const trials = box.querySelector('#tr-search-trials');
  trials.value = '7';
  trials.dispatchEvent(new window.Event('input'));
  assert.equal(fm.st.search.trials, '7');
  assert.equal(changes, 1);
  assert.ok(box.hidden && fm.searchErr);
});

test('searchSpace: a range becomes {min, max, scale}; a list of two values or more stays; one value is fixed', () => {
  const space = searchSpace({ lr: [0.0001, 0.1], batch_size: [8, 16], epochs: [10] }, { lr: 'log' });
  assert.deepEqual(space, { lr: { min: 0.0001, max: 0.1, scale: 'log' }, batch_size: [8, 16] });
});

test('drawDrawn: lists the combinations the plan drew, and hides itself without them', () => {
  const box = document.createElement('details');
  drawDrawn(box, [{ lr: 0.001, batch_size: 8 }, { lr: 0.01, batch_size: 16 }], (name, v) => String(v));
  assert.equal(box.hidden, false);
  assert.equal(box.querySelectorAll('li').length, 2);
  assert.match(box.querySelector('summary').textContent, /2/);
  drawDrawn(box, null, String);
  assert.ok(box.hidden && !box.querySelector('li'));
});
