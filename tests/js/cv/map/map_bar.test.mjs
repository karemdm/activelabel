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
const { aboutLines, groupingLine, mapBar, modelLine } = await import('../../../../src/activelabel/web/static/js/cv/map/map_bar.js');

setMessages({ 'sim.recompute': 'Recompute', 'sim.regroup': 'Regroup', 'sim.open_fo': 'Open in FiftyOne', 'sim.fresh': 'The map is up to date.', 'sim.recompute_other': 'Compute with another model…', 'sim.options': 'Map options', 'sim.about_licence': 'Licence of the model', 'sim.about_model': 'Model of the map',
  'sim.grouping.auto': 'Automatic · {clusters}', 'sim.grouping.kmeans': 'k-means · {clusters}', 'sim.grouping.hdbscan': 'HDBSCAN, at least {min} · {clusters}',
  'sim.clusters_n_one': '{n} cluster', 'sim.clusters_n_other': '{n} clusters', 'sim.grouping_label': 'Grouping in use' }, 'en');

const on = () => ({ compute: () => {}, regroup: () => {}, openApp: () => {} });
const labels = (bar) => [...bar.querySelectorAll('.map-bar-end > .btn')].map((b) => b.textContent);
const items = (bar) => [...bar.querySelectorAll('[role=menuitem] .menu-label')].map((x) => x.textContent);

test('#2160: the date of the model of the map is written as every other screen writes a moment', () => {
  assert.equal(modelLine('DINOv2 ViT-S', 'bad'), 'DINOv2 ViT-S');
  assert.equal(modelLine('DINOv2 ViT-S', '2026-12-13T14:05:00'), `DINOv2 ViT-S · ${fmtDateTime('2026-12-13T14:05:00')}`);
  assert.match(modelLine('DINOv2 ViT-S', '2026-12-13T14:05:00'), /Dec 13, 2026, 2:05 PM$/);
});

test('#3987: one bar of controls; the model, the grouping and the licence open Map options, above its actions', () => {
  const tool = document.createElement('span');
  tool.className = 'left-tool';
  const bar = mapBar({ left: [tool, null], model: 'DINOv2 · 13/12', grouping: 'k-means · 5 clusters', busy: false, few: false, licence: 'Licence: MIT.', on: on() });
  document.body.replaceChildren(bar);
  assert.ok(bar.querySelector('.map-bar-tools .left-tool'));
  assert.deepEqual(labels(bar), [], 'FiftyOne is an item of Map options, as in Continuous Learning');
  assert.equal(bar.querySelector('.map-bar-about'), null, 'no line of text under the bar');
  assert.equal(bar.querySelector('#sim-options').textContent, 'Map options ▾');
  bar.querySelector('#sim-options').click();
  assert.equal(bar.querySelector('.menu-head').textContent, 'Model of the map: DINOv2 · 13/12\nGrouping in use: k-means · 5 clusters\nLicence: MIT');
  assert.match(bar.querySelector('[role=menu]').getAttribute('aria-label'), /^Model of the map: DINOv2/, 'a screen reader hears the facts');
  assert.deepEqual(items(bar), ['Recompute', 'Regroup', 'Open in FiftyOne'], '#3770: the menu has actions');
});

test('#1398: Recompute and Regroup call back with the button of the menu; FiftyOne is an item of the menu', () => {
  const calls = [];
  const bar = mapBar({ model: '', busy: false, few: false, on: { compute: (b) => calls.push(['compute', b.id]), regroup: (b) => calls.push(['regroup', b.id]), openApp: () => calls.push(['app']) } });
  document.body.replaceChildren(bar);
  for (const id of ['#sim-fiftyone', '#sim-recompute', '#sim-regroup']) {
    bar.querySelector('#sim-options').click();
    bar.querySelector(id).click();
  }
  assert.deepEqual(calls, [['app'], ['compute', 'sim-options'], ['regroup', 'sim-options']]);
  assert.equal(bar.querySelector('.menu-head'), null, 'no model, no grouping: no line above the actions');
});

test('#3987: while something computes Recompute and Regroup are off and say why; with too few images Recompute says so', () => {
  const busy = mapBar({ busy: true, few: false, wait: 'Being regrouped.', on: on() });
  document.body.replaceChildren(busy);
  busy.querySelector('#sim-options').click();
  const off = [...busy.querySelectorAll('[role=menuitem][aria-disabled=true]')];
  assert.deepEqual(off.map((x) => x.textContent), ['RecomputeBeing regrouped.', 'RegroupBeing regrouped.', 'Open in FiftyOneBeing regrouped.']);
  const few = mapBar({ busy: false, few: true, fewReason: 'Needs 20 images.', on: on() });
  document.body.replaceChildren(few);
  few.querySelector('#sim-options').click();
  assert.equal(few.querySelector('[role=menuitem][aria-disabled=true]').textContent, 'RecomputeNeeds 20 images.');
  assert.ok(few.querySelector('#sim-regroup'), 'Regroup still runs');
  assert.equal(aboutLines({ licence: 'MIT.' }).join(), 'MIT');
});

test('#1398: the actions added by other parts of the map come after Recompute and Regroup', () => {
  const bar = mapBar({ busy: false, few: false, licence: 'MIT', items: [{ label: 'Export', onclick: () => {} }], on: on() });
  document.body.replaceChildren(bar);
  bar.querySelector('#sim-options').click();
  assert.deepEqual(items(bar), ['Recompute', 'Regroup', 'Open in FiftyOne', 'Export']);
  assert.ok(bar.querySelector('.menu-sep'));
});

test('#3987: an up-to-date map has Recompute off with the reason and "Compute with another model…" opens the dialog', () => {
  const calls = [];
  const bar = mapBar({ busy: false, few: false, fresh: true, on: { compute: (b) => calls.push(b.id), regroup: () => {}, openApp: () => {} } });
  document.body.replaceChildren(bar);
  bar.querySelector('#sim-options').click();
  assert.deepEqual([...bar.querySelectorAll('[role=menuitem][aria-disabled=true]')].map((x) => x.textContent), ['RecomputeThe map is up to date.']);
  assert.deepEqual(items(bar), ['Recompute', 'Compute with another model…', 'Regroup', 'Open in FiftyOne']);
  bar.querySelector('#sim-recompute-other').click();
  assert.deepEqual(calls, ['sim-options']);
  const busy = mapBar({ busy: true, few: false, fresh: true, wait: 'Busy.', on: on() });
  document.body.replaceChildren(busy);
  busy.querySelector('#sim-options').click();
  assert.equal(busy.querySelector('#sim-recompute-other'), null, 'while something computes, only the reason of the wait');
});

test('#1739: the bar says which grouping made the clusters', () => {
  assert.equal(groupingLine({ method: 'kmeans', groups: 5 }, 5), 'k-means · 5 clusters');
  assert.equal(groupingLine({ method: 'hdbscan', min_size: 5 }, 1), 'HDBSCAN, at least 5 · 1 cluster');
  assert.equal(groupingLine({ method: 'other' }, 3), 'Automatic · 3 clusters');
});
