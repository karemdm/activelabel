import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { classCounts, drawSide, measuredOn, sideColumn } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_side.js');

setMessages({
  'tr.side_title': 'This run', 'tr.side_per_class': 'Examples per class',
  'tr.side_examples_one': 'Trains on {n} example in {images} images', 'tr.side_examples_other': 'Trains on {n} examples in {images} images',
  'tr.side_images_one': 'Trains on {n} image', 'tr.side_images_other': 'Trains on {n} images',
  'tr.side_measured_one': 'Measured on {n} test image', 'tr.side_measured_other': 'Measured on {n} test images',
  'tr.side_measured_val_one': 'Measured on {n} validation image', 'tr.side_measured_val_other': 'Measured on {n} validation images',
  'tr.side_weights': 'Starts from the pretrained weights of {model}.', 'tr.side_scratch': 'Starts from random weights.',
  'tr.side_no_data': 'Choose a split version.', 'tr.family.torchvision': 'torchvision',
  'tr.side_weights_licence': 'Weights license: {licence}.', 'tr.side_weights_unstated': 'Weights license not stated (code {code}).',
  'tr.licence_name.other': 'other license',
}, 'en');

const VERSION = {
  version: 1, classes: ['cat', 'dog', 'bird'], sizes: { train: 10, val: 3, test: 2 },
  stats: { train: { images: 10, objects: { dog: 4, cat: 7 } } },
};
const MODEL = { id: 'ssd', label: 'SSDlite 320', arch: 'SSDlite', variant: '320', family: 'torchvision', supports_pretrained: true };

/**
 * A new run's state with only what the column reads.
 * @param {object} over What differs.
 * @returns {object} The state.
 */
function stateWith(over = {}) {
  const side = sideColumn();
  document.body.replaceChildren(side);
  return { side, env: { ctx: { project: { task: 'detection' } } }, st: { start: 'transfer' }, versionOf: () => VERSION, modelNow: () => MODEL, ...over };
}

test('classCounts: the classes of the training part, the most first, a class with none last with 0', () => {
  assert.deepEqual(classCounts(VERSION), [{ name: 'cat', count: 7 }, { name: 'dog', count: 4 }, { name: 'bird', count: 0 }]);
  assert.deepEqual(classCounts({ classes: ['a'] }), []);
  assert.deepEqual(classCounts(null), []);
});

test('measuredOn: the test part, else the validation part, else nothing', () => {
  assert.deepEqual(measuredOn(VERSION), { images: 2, part: 'test' });
  assert.deepEqual(measuredOn({ sizes: { train: 5, val: 2, test: 0 } }), { images: 2, part: 'val' });
  assert.equal(measuredOn({ sizes: { train: 5 } }), null);
  assert.equal(measuredOn(null), null);
});

test('drawSide: the column says the examples, each class with its bar, the images measured on and the weights', () => {
  const state = stateWith();
  drawSide(state);
  const side = state.side;
  assert.equal(side.getAttribute('aria-labelledby'), 'tr-side-title');
  assert.equal(side.querySelector('h3').textContent, 'This run');
  assert.equal(side.querySelector('.tr-side-lead').textContent, 'Trains on 11 examples in 10 images');
  const rows = [...side.querySelectorAll('.tr-side-classes li')];
  assert.deepEqual(rows.map((li) => [li.querySelector('.tr-side-name').textContent, li.querySelector('.tr-side-count').textContent]), [['cat', '7'], ['dog', '4'], ['bird', '0']]);
  assert.equal(rows[0].querySelector('.tr-side-bar > span').style.width, '100%');
  assert.equal(rows[1].querySelector('.tr-side-bar > span').style.width, '57%');
  assert.ok(rows[2].classList.contains('tr-side-none'));
  const lines = [...side.querySelectorAll('.tr-side-line')].map((p) => p.textContent);
  assert.deepEqual(lines, ['Measured on 2 test images', 'Starts from the pretrained weights of SSDlite 320 (torchvision).']);
});

test('drawSide: from scratch the weights are random; a regression lists no classes; without a version it asks for one', () => {
  let state = stateWith({ st: { start: 'scratch' }, env: { ctx: { project: { task: 'regression' } } } });
  drawSide(state);
  assert.equal(state.side.querySelector('.tr-side-lead').textContent, 'Trains on 10 images');
  assert.equal(state.side.querySelector('.tr-side-classes'), null);
  assert.equal([...state.side.querySelectorAll('.tr-side-line')].pop().textContent, 'Starts from random weights.');
  state = stateWith({ versionOf: () => undefined });
  drawSide(state);
  assert.equal(state.side.querySelector('.tr-side-body').textContent, 'Choose a split version.Starts from the pretrained weights of SSDlite 320 (torchvision).');
  drawSide({ side: null });   // no column: nothing to draw
});

test('#4099: the weights line says the license of the weights, or that it is not stated with the code license', () => {
  const lineOf = (licence) => {
    const state = stateWith({ modelNow: () => ({ ...MODEL, licence }) });
    drawSide(state);
    return [...state.side.querySelectorAll('.tr-side-line')].pop().textContent;
  };
  assert.equal(lineOf({ code: 'AGPL-3.0', weights: 'AGPL-3.0' }), 'Starts from the pretrained weights of SSDlite 320 (torchvision). Weights license: AGPL-3.0.');
  assert.equal(lineOf({ code: 'Apache-2.0', weights: 'other' }), 'Starts from the pretrained weights of SSDlite 320 (torchvision). Weights license: other license.');
  assert.equal(lineOf({ code: 'BSD-3-Clause', weights: null }), 'Starts from the pretrained weights of SSDlite 320 (torchvision). Weights license not stated (code BSD-3-Clause).');
});
