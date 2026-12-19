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
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { groupingLine, mapBar, modelLine, shortMoment } = await import('../../../../src/activelabel/web/static/js/cv/map/map_bar.js');

setMessages({ 'sim.recompute': 'Recompute', 'sim.regroup': 'Regroup', 'sim.open_fo': 'FiftyOne ↗', 'sim.menu': 'More', 'sim.menu.licence': 'Licence of the model',
  'sim.grouping.auto': 'Automatic · {clusters}', 'sim.grouping.kmeans': 'k-means · {clusters}', 'sim.grouping.hdbscan': 'HDBSCAN, at least {min} · {clusters}',
  'sim.clusters_n_one': '{n} cluster', 'sim.clusters_n_other': '{n} clusters', 'sim.grouping_label': 'Grouping in use' }, 'en');

const on = () => ({ compute: () => {}, regroup: () => {}, openApp: () => {} });
const labels = (bar) => [...bar.querySelectorAll('.map-bar-end > .btn')].map((b) => b.textContent);

test('#1398: a moment is day and month with the time, and the year only when it is another one', () => {
  const now = new Date('2026-12-15T10:00:00');
  assert.match(shortMoment('2026-12-13T14:05:00', now), /^12\/13, 0?2:05/);
  assert.match(shortMoment('2025-12-13T14:05:00', now), /2025/);
  assert.equal(shortMoment('not a date', now), '');
  assert.equal(modelLine('DINOv2 ViT-S', 'bad'), 'DINOv2 ViT-S');
  assert.match(modelLine('DINOv2 ViT-S', '2026-12-13T14:05:00'), /^DINOv2 ViT-S · /);
});

test('#1398: the bar keeps what the step puts on the left and ends with the model and the buttons', () => {
  const tool = document.createElement('span');
  tool.className = 'left-tool';
  const bar = mapBar({ left: [tool, null], model: 'DINOv2 · 13/12', busy: false, few: false, licence: 'Licence: MIT', on: on() });
  assert.ok(bar.querySelector('.map-bar-tools .left-tool'));
  assert.equal(bar.querySelector('.map-bar-model').textContent, 'DINOv2 · 13/12');
  assert.deepEqual(labels(bar), ['Recompute', 'Regroup', 'FiftyOne ↗']);
  assert.equal(bar.querySelector('.map-bar-menu'), null, 'the licence alone is no menu (#1635)');
  assert.equal(bar.querySelector('#sim-licence-line').textContent, 'Licence: MIT');
});

test('#1398: the buttons call back; while something computes Recompute and Regroup are off and FiftyOne is gone', () => {
  const calls = [];
  const bar = mapBar({ model: '', busy: false, few: false, on: { compute: () => calls.push('compute'), regroup: () => calls.push('regroup'), openApp: () => calls.push('app') } });
  bar.querySelectorAll('.map-bar-end > .btn').forEach((b) => b.click());
  assert.deepEqual(calls, ['compute', 'regroup', 'app']);
  assert.equal(bar.querySelector('.map-bar-model'), null);
  assert.equal(bar.querySelector('.map-bar-menu'), null);   // nothing in the menu without a licence
  const busy = mapBar({ busy: true, few: false, on: on() });
  assert.deepEqual(labels(busy), ['Recompute', 'Regroup']);
  assert.equal(busy.querySelector('#sim-recompute').disabled, true);
  assert.equal(busy.querySelector('#sim-regroup').disabled, true);
  assert.equal(mapBar({ busy: false, few: true, on: on() }).querySelector('#sim-recompute').disabled, true);
});

test('#1398: items added by other parts of the map go after the licence in the menu', () => {
  const bar = mapBar({ busy: false, few: false, licence: 'MIT', items: [{ label: 'Export', onclick: () => {} }], on: on() });
  bar.querySelector('.map-bar-menu').click();
  assert.deepEqual([...bar.querySelectorAll('[role=menuitem] .menu-label')].map((x) => x.textContent), ['Licence of the model', 'Export']);
});

test('#1739: the bar says which grouping made the clusters', () => {
  assert.equal(groupingLine({ method: 'kmeans', groups: 5 }, 5), 'k-means · 5 clusters');
  assert.equal(groupingLine({ method: 'hdbscan', min_size: 5 }, 1), 'HDBSCAN, at least 5 · 1 cluster');
  assert.equal(groupingLine({ method: 'other' }, 3), 'Automatic · 3 clusters');
  const bar = mapBar({ busy: false, few: false, model: 'DINOv2', grouping: 'k-means · 5 clusters', on: on() });
  const line = bar.querySelector('#sim-grouping-line');
  assert.equal(line.textContent, 'k-means · 5 clusters');
  assert.equal(line.title, 'Grouping in use');
  assert.equal(mapBar({ busy: false, few: false, on: on() }).querySelector('#sim-grouping-line'), null);
});
