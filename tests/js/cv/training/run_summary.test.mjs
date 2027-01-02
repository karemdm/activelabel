import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { classExamples, plannedEpochs, runSummary, scoreKey, splitOf } = await import('../../../../src/activelabel/web/static/js/cv/training/run_summary.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

test('splitOf: the training and validation images of a version, or of its folds (each fold checks on itself)', () => {
  assert.deepEqual(splitOf({ sizes: { train: 8, val: 2, test: 1 } }), { train: 8, val: 2 });
  assert.deepEqual(splitOf({ sizes: { test: 1, folds: [3, 3, 4] } }), { train: 7, val: 3 });
  assert.equal(splitOf(null), null);
});

test('classExamples: the examples of each class of the training part, in the order of the classes; the folds added up', () => {
  assert.deepEqual(classExamples({ classes: ['cat', 'dog'], stats: { train: { objects: { dog: 3, cat: 5 } } } }), [['cat', 5], ['dog', 3]]);
  assert.deepEqual(classExamples({ classes: ['a'], stats: { folds: [{ objects: { a: 1 } }, { objects: { a: 2, b: 1 } }] } }), [['a', 3], ['b', 1]]);
  assert.deepEqual(classExamples(null), []);
});

test('plannedEpochs and scoreKey: the epochs asked, and the curve of the run\'s metric or the first validation value', () => {
  assert.equal(plannedEpochs({ config: { params: { epochs: 12 } } }), 12);
  assert.equal(plannedEpochs({ applied_params: { epochs: 5 } }), 5);
  assert.equal(plannedEpochs({}), null);
  assert.equal(scoreKey([{ val_loss: 1, val_map: 0.2 }], 'map'), 'val_map');
  assert.equal(scoreKey([{ val_loss: 1, val_accuracy: 0.2 }], 'map'), 'val_accuracy');
});

test('runSummary: nothing for a run without epochs nor version; dashes while the epochs have not come', () => {
  assert.equal(runSummary({ metrics: [] }, 'map', null, null), null);
  const box = runSummary({ metrics: [], config: { params: { epochs: 4 } } }, 'map', { sizes: { train: 3, val: 1 } }, null);
  const values = [...box.querySelectorAll('.tr-sum-tile')].map((x) => x.children[1].textContent);
  assert.deepEqual(values, ['0 of 4', '–', '–', '4']);
  assert.equal(box.querySelector('.tr-sum-class-list'), null, 'no classes counted: no list');
});

test('runSummary: while it trains, the Epoch card says the epochs done, the status the one under way (#4617)', () => {
  const rows = [1, 2, 3, 4, 5].map((epoch) => ({ epoch, val_loss: 1 }));
  const card = (status) => runSummary({ status, metrics: rows, config: { params: { epochs: 40 } } }, 'accuracy', null, null).querySelector('.tr-sum-tile dd').textContent;
  assert.equal(card('running'), '5 of 40 done');
  assert.equal(card('done'), '5 of 40');
});
