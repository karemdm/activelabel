import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { int, kLimit, kOff, numInput, options } = await import('../../../../src/activelabel/web/static/js/cv/datasets/new_version_options.js');

/** A dialog state with only what the options read. */
function stateWith(over = {}) {
  const input = (v) => ({ value: String(v), setAttribute() {}, removeAttribute() {} });
  return {
    st: { tasks: new Set(['a']), mode: 'split', bg: false, maxK: null, csv: null },
    cls: false, train: input(70), val: input(20), test: input(10), kInput: input(5), ktestInput: input(10),
    seed: input(42), gapBox: { checked: false }, gapInput: input(0.5), videosSel: { value: 'auto' }, groupSel: { value: 'none' },
    balanceBox: { checked: false }, levelInput: input(1), baseSel: { value: '' }, lockBox: { checked: true }, ...over,
  };
}

test('numInput makes a bounded number input', () => {
  const inp = numInput('ds-x', 5, 2, 10);
  assert.deepEqual([inp.id, inp.min, inp.max, inp.value], ['ds-x', '2', '10', '5']);
});

test('int keeps a share between 0 and 100 and NaN when it is not a number', () => {
  const s = stateWith();
  assert.equal(int(s, { value: '150' }), 100);
  assert.equal(int(s, { value: 'x' }), NaN);
});

test('kLimit and kOff follow the most folds the preview allows', () => {
  assert.equal(kLimit(stateWith()), 10);
  assert.equal(kLimit(stateWith({ st: { maxK: 4 } })), 4);
  assert.equal(kOff(stateWith({ st: { maxK: 1 } })), true);
});

test('options builds the body of a split, or says what is wrong', () => {
  const ok = options(stateWith());
  assert.deepEqual(ok.body.split, { train: 70, val: 20, test: 10 });
  assert.equal(ok.body.kfold, null);
  assert.ok(options(stateWith({ train: { value: '60', setAttribute() {} } })).error);
  assert.ok(options(stateWith({ st: { tasks: new Set() } })).error);
});
