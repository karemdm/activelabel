import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { this.returnValue = value || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { fmtDateTime, setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { groupingLine, mapBar, modelLine } = await import('../../../../src/activelabel/web/static/js/cv/map/map_bar.js');

setMessages({ 'sim.recompute': 'Recompute', 'sim.regroup': 'Regroup', 'sim.open_fo': 'FiftyOne ↗', 'sim.menu': 'More', 'sim.menu.licence': 'Licence of the model', 'sim.menu.model': 'Model of the map',
  'sim.grouping.auto': 'Automatic · {clusters}', 'sim.grouping.kmeans': 'k-means · {clusters}', 'sim.grouping.hdbscan': 'HDBSCAN, at least {min} · {clusters}',
  'sim.clusters_n_one': '{n} cluster', 'sim.clusters_n_other': '{n} clusters', 'sim.grouping_label': 'Grouping in use' }, 'en');

const on = () => ({ compute: () => {}, regroup: () => {}, openApp: () => {} });
const labels = (bar) => [...bar.querySelectorAll('.map-bar-end > .btn')].map((b) => b.textContent);

test('#2160: the date of the model of the map is written as every other screen writes a moment', () => {
  assert.equal(modelLine('DINOv2 ViT-S', 'bad'), 'DINOv2 ViT-S');
  assert.equal(modelLine('DINOv2 ViT-S', '2026-12-13T14:05:00'), `DINOv2 ViT-S · ${fmtDateTime('2026-12-13T14:05:00')}`);
  assert.match(modelLine('DINOv2 ViT-S', '2026-12-13T14:05:00'), /Dec 13, 2026, 2:05 PM$/);
});

test('#2251: one bar of controls of one style; the model, the grouping and the licence are read in its menu', () => {
  const tool = document.createElement('span');
  tool.className = 'left-tool';
  const bar = mapBar({ left: [tool, null], model: 'DINOv2 · 13/12', grouping: 'k-means · 5 clusters', busy: false, few: false, licence: 'Licence: MIT', on: on() });
  assert.ok(bar.querySelector('.map-bar-tools .left-tool'));
  assert.deepEqual(labels(bar), ['Recompute', 'Regroup', 'FiftyOne ↗']);
  assert.ok([...bar.querySelectorAll('.map-bar-end > .btn')].every((b) => b.className === 'btn'), 'no button of another style');
  assert.equal(bar.querySelector('.map-bar-model, #sim-model-line, #sim-licence-line'), null, 'no small grey lines on the bar');
  bar.querySelector('.map-bar-menu').click();
  const items = [...bar.querySelectorAll('[role=menuitem]')].map((x) => [x.querySelector('.menu-label').textContent, x.querySelector('.menu-reason').textContent]);
  assert.deepEqual(items, [['Model of the map', 'DINOv2 · 13/12'], ['Grouping in use', 'k-means · 5 clusters'], ['Licence of the model', 'Licence: MIT']]);
});

test('#1398: the buttons call back; while something computes Recompute and Regroup are off and FiftyOne is gone', () => {
  const calls = [];
  const bar = mapBar({ model: '', busy: false, few: false, on: { compute: () => calls.push('compute'), regroup: () => calls.push('regroup'), openApp: () => calls.push('app') } });
  bar.querySelectorAll('.map-bar-end > .btn').forEach((b) => b.click());
  assert.deepEqual(calls, ['compute', 'regroup', 'app']);
  assert.equal(bar.querySelector('.map-bar-menu'), null);   // nothing in the menu without a model or a license
  const busy = mapBar({ busy: true, few: false, on: on() });
  assert.deepEqual(labels(busy), ['Recompute', 'Regroup']);
  assert.equal(busy.querySelector('#sim-recompute').disabled, true);
  assert.equal(busy.querySelector('#sim-regroup').disabled, true);
  assert.equal(mapBar({ busy: false, few: true, on: on() }).querySelector('#sim-recompute').disabled, true);
});

test('#1398: items added by other parts of the map go after the licence in the menu', () => {
  const bar = mapBar({ busy: false, few: false, licence: 'MIT', items: [{ label: 'Export', onclick: () => {} }], on: on() });
  bar.querySelector('.map-bar-menu').click();   // the license first, then the items
  assert.deepEqual([...bar.querySelectorAll('[role=menuitem] .menu-label')].map((x) => x.textContent), ['Licence of the model', 'Export']);
});

test('#1739: the bar says which grouping made the clusters', () => {
  assert.equal(groupingLine({ method: 'kmeans', groups: 5 }, 5), 'k-means · 5 clusters');
  assert.equal(groupingLine({ method: 'hdbscan', min_size: 5 }, 1), 'HDBSCAN, at least 5 · 1 cluster');
  assert.equal(groupingLine({ method: 'other' }, 3), 'Automatic · 3 clusters');
  assert.equal(mapBar({ busy: false, few: false, on: on() }).querySelector('.map-bar-menu'), null, 'no grouping, no model: no menu');
});
