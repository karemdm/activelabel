import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const JS = '../../../../src/activelabel/web/static/js/';


const { alertText, createTrainingState, groupAlerts } = await import(JS + 'cv/training/training_state.js');

const page = () => ({ ctx: { project: { task: 'detection' }, weightless: new Set() }, projectId: 5, renderStepper: () => {} });

test('createTrainingState: the panel starts empty, sorted by the newest run', () => {
  const state = createTrainingState(page(), () => {});
  assert.equal(state.node.id, 'panel-training');
  assert.deepEqual(state.runs, []);
  assert.deepEqual(state.runSort, { key: 'number', dir: 'descending' });
  assert.equal(state.chosen.size, 0);
});

test('createTrainingState: the filter reads the first page again once the typing pauses, and on a new status (#1775)', async () => {
  const state = createTrainingState(page(), () => {});
  const loads = [];
  state.load = (quiet) => { loads.push(state.pageNo); return Promise.resolve(quiet); };
  state.pageNo = 3;
  state.searchInput.value = 'ab';
  state.searchInput.dispatchEvent(new window.Event('input'));
  state.searchInput.value = 'abc';
  state.searchInput.dispatchEvent(new window.Event('input'));
  assert.deepEqual(loads, [], 'nothing is read while typing');
  await until(() => loads.length > 0, { message: 'the search reads after the pause' });
  assert.equal(state.runFilter.text, 'abc');
  assert.deepEqual(loads, [0], 'one read, of the first page');
  state.statusSelect.value = 'failed';
  state.statusSelect.dispatchEvent(new window.Event('change'));
  assert.equal(state.runFilter.status, 'failed');
  assert.equal(loads.length, 2);
});

test('createTrainingState: a run is resumable only when it failed or was cancelled with a checkpoint', () => {
  const state = createTrainingState(page(), () => {});
  assert.equal(state.resumable({ status: 'failed', checkpoint_epoch: 3, mode: 'single' }), true);
  assert.equal(state.resumable({ status: 'done', checkpoint_epoch: 3, mode: 'single' }), false);
  assert.equal(state.resumable({ status: 'failed', checkpoint_epoch: 3, mode: 'grid' }), false);
});

test('createTrainingState: the model of a run comes from the catalogue, and the alerts only from a finished run', () => {
  const state = createTrainingState(page(), () => {});
  state.catalog = { models: [{ id: 'frcnn', label: 'FRCNN', family: 'torchvision', default_metric: 'map' }] };
  assert.equal(state.runMetric({ model: 'frcnn' }), 'map');
  assert.equal(state.runMetric({ model: 'frcnn', metric: 'f1' }), 'f1');
  assert.deepEqual(state.alertsOf({ status: 'running', alerts: [{ code: 'x' }] }), []);
  assert.equal(state.alertsOf({ status: 'done', alerts: [{ code: 'x' }] }).length, 1);
});

test('#2304: a quality alert says it in the words of the type of annotation, and what to do next', () => {
  const zero = { code: 'class_zero', params: { class: 'pug' } };
  assert.match(alertText(zero, 'classification'), /^The model never got the class pug right .* Add more images of it/);
  assert.match(alertText(zero, 'detection'), /^The class pug was never found correctly .* Annotate more objects of it/);
  assert.match(alertText({ code: 'few_val_images', params: { n: 3 } }), /\(3\).* Make a version with more images/);
  assert.equal(alertText({ code: 'unknown_code' }), 'unknown_code');
  // a weak class names the metric of its value; an alert saved before the metric was kept says "score"
  const far = { code: 'class_far_below', params: { class: 'pug', value: 0.25, mean: 0.75, metric: 'recall' } };
  assert.match(alertText(far), /pug .*\(Recall 0\.25, mean of the classes 0\.75\)/);
  assert.match(alertText({ code: 'class_far_below', params: { class: 'pug', value: 0.25, mean: 0.75 } }), /\(score 0\.25,/);
  const state = createTrainingState({ ...page(), ctx: { project: { task: 'classification' }, weightless: new Set() } }, () => {});
  assert.match(state.alertText(zero), /never got the class pug right/);
});

test('groupAlerts says the classes never found in one alert, at the place of the first', () => {
  const few = { code: 'few_val_images', params: { n: 6 } };
  const zero = (c) => ({ code: 'class_zero', params: { class: c } });
  const one = [zero('dog'), few];
  assert.equal(groupAlerts(one), one);
  const shown = groupAlerts([few, zero('dog'), zero('orange'), zero('vase')]);
  assert.deepEqual(shown.map((a) => a.code), ['few_val_images', 'class_zero_many']);
  assert.deepEqual(shown[1].params, { classes: 'dog, orange, vase', n: 3 });
  assert.match(alertText(shown[1], 'segmentation'), /^The classes dog, orange, vase were never found correctly/);
  assert.match(alertText(shown[1], 'classification'), /^The model never got the classes dog, orange, vase right/);
});
