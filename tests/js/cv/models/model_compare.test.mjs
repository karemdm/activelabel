import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { modelCompare } = await import('../../../../src/activelabel/web/static/js/cv/models/model_compare.js');

setMessages({ 'tr.compare_other': '{n} models compared', 'tr.compare_one': '1 model', 'tr.compare_chosen': 'chosen' }, 'en');

const m = (id, family, arch, variant, kind = 'detection') => ({ id, family, arch, variant, label: id, task_kind: kind, params_m: 3 });
const MODELS = [m('yn', 'ultralytics', 'YOLO26', 'n'), m('ys', 'ultralytics', 'YOLO26', 's'), m('y11n', 'ultralytics', 'YOLO11', 'n'), m('fr', 'torchvision', 'FRCNN', ''), m('rt', 'torchvision', 'Retina', '')];
const tick = (node, id, on = true) => { const box = node.querySelector(`input[value="${id}"]`); box.checked = on; box.dispatchEvent(new window.Event('change', { bubbles: true })); };

test('the chosen model is always compared and the others of its family can be ticked (#730)', () => {
  const calls = [];
  const c = modelCompare({ models: MODELS, onChange: (ids) => calls.push(ids) });
  c.setPrimary(MODELS[0]);
  assert.deepEqual(c.ids(), ['yn']);
  assert.equal(c.node.querySelectorAll('input').length, 3, 'only the family of the chosen model is listed');
  assert.equal(c.node.querySelector('input[value="yn"]').disabled, true);
  assert.equal(c.node.querySelector('input[value="ys"]').getAttribute('aria-label'), 'YOLO26 s', 'the name says the architecture and the size, never the internal id (#2521)');
  tick(c.node, 'ys');
  tick(c.node, 'y11n');
  assert.deepEqual(c.ids(), ['yn', 'ys', 'y11n']);
  assert.deepEqual(calls.at(-1), ['yn', 'ys', 'y11n']);
  assert.equal(c.node.querySelector('.tr-cmp-count').textContent, '3 models compared');
});

test('another chosen model keeps the ticks of its family and drops them for another family (#730)', () => {
  const c = modelCompare({ models: MODELS, onChange: () => {} });
  c.setPrimary(MODELS[0]);
  tick(c.node, 'ys');
  c.setPrimary(MODELS[1]);
  assert.deepEqual(c.ids(), ['ys']);
  c.select(['yn', 'y11n', 'fr']);
  assert.deepEqual(c.ids(), ['ys', 'yn', 'y11n'], 'a model of another family is not selectable');
  c.setPrimary(MODELS[3]);
  assert.deepEqual(c.ids(), ['fr']);
  assert.equal(c.node.querySelector('input[value="rt"]').checked, false);
});

test('a family with a single model offers nothing to compare (#730)', () => {
  const c = modelCompare({ models: [MODELS[0], MODELS[3]], onChange: () => {} });
  c.setPrimary(MODELS[0]);
  assert.equal(c.node.hidden, true);
});
