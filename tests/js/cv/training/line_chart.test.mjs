import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { chartScale, epochsOf, lineChart, nearestEpoch, spreadLabels, valuesAt } = await import('../../../../src/activelabel/web/static/js/cv/training/line_chart.js');

setMessages({ 'tr.epoch_n': 'Epoch {n}', 'cc.epoch': 'epoch' }, 'en');
const A = { name: 'train', points: [[1, 1.2], [2, 0.61], [3, 0.42]] };
const B = { name: 'val', points: [[1, 1.3], [2, 0.7], [3, null], [4, 0.5]] };

test('#866: the value axis has round ticks around the values, never below zero for non-negative ones', () => {
  const sc = chartScale([A, B]);
  assert.deepEqual(sc.yTicks, [0, 0.5, 1, 1.5]);
  assert.equal(sc.y0, 0);
  assert.equal(sc.y1, 1.5);
  assert.deepEqual(sc.xTicks, [1, 2, 3, 4]);
  assert.deepEqual(chartScale([{ name: 'x', points: [[1, 0.01], [2, 0.03]] }]).yTicks, [0.01, 0.015, 0.02, 0.025, 0.03]);
  assert.deepEqual(chartScale([{ name: 'lr', points: [[1, 1e-4], [2, 5e-5], [3, 0]] }]).yTicks, [0, 5e-5, 1e-4]);
  // a learning rate decaying from 0.00098 to 0.00009: a single round tick falls between them, the step stays round
  assert.deepEqual(chartScale([{ name: 'lr', points: [[1, 0.00098], [6, 0.0006], [12, 0.00009]] }]).yTicks, [0, 0.0005, 0.001]);
  assert.equal(chartScale([{ name: 'x', points: [] }]), null);
  const flat = chartScale([{ name: 'x', points: [[1, 0.5], [2, 0.5]] }]);
  assert.ok(flat.y0 < 0.5 && flat.y1 > 0.5);
});

test('#866: a first value far above the rest stays out of the scale', () => {
  const sc = chartScale([{ name: 'rmse', points: [[1, 900], [2, 12], [3, 10], [4, 9], [5, 8]] }]);
  assert.equal(sc.cut, 12);
  assert.ok(sc.y1 < 900 && sc.y1 >= 12);
});

test('#866: the epoch under the pointer and every series value at it', () => {
  assert.deepEqual(epochsOf([A, B]), [1, 2, 3, 4]);
  assert.equal(nearestEpoch([1, 2, 3, 4], 2.6), 3);
  assert.equal(nearestEpoch([], 2), null);
  assert.deepEqual(valuesAt([A, B], 3).map((v) => v.value), [0.42, null]);
  assert.deepEqual(spreadLabels([50, 52, 10], 13), [50, 63, 10]);
});

test('#866: the arrow keys move a crosshair and a tooltip with every series', () => {
  const fig = lineChart({ title: 'Loss', series: [A, B], best: 2, endLabels: true });
  document.body.append(fig);
  const chart = fig.querySelector('svg');
  assert.equal(chart.getAttribute('tabindex'), '0');
  assert.equal(chart.getAttribute('role'), 'group', 'an image role takes no keys (#2614)');
  assert.deepEqual([...fig.querySelectorAll('.tr-end')].map((n) => n.lastChild.textContent), ['train', 'val']);   // after the title with the whole name
  chart.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  const tip = fig.querySelector('.tr-tip');
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /Epoch 1/);
  assert.equal(tip.querySelectorAll('.tr-tip-row').length, 2);
  chart.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  assert.match(tip.textContent, /Epoch 4/);
  assert.equal(tip.querySelectorAll('.tr-tip-row').length, 1);   // the train series has no epoch 4
  assert.equal(fig.querySelector('.tr-cross').getAttribute('visibility'), 'visible');
  chart.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(tip.hidden, true);
  fig.remove();
});

test('#2365: the x axis says it counts epochs', () => {
  const chart = lineChart({ title: 'Loss', series: [{ name: 'train', points: [[1, 0.5], [2, 0.4]] }] });
  assert.equal(chart.querySelector('.tr-axis-name').textContent, 'epoch');
});

test('the left margin grows with the longest value of the axis, so a small learning rate is not cut off', () => {
  const left = (fig) => Number(fig.querySelector('line.tr-grid').getAttribute('x1'));
  const loss = lineChart({ title: 'loss', series: [{ name: 'a', points: [[1, 1.3], [2, 0.7]] }] });
  const rate = lineChart({ title: 'lr', series: [{ name: 'a', points: [[1, 2e-5], [2, 8e-5]] }], label: (v) => v.toFixed(5).replace('.', ',') });
  assert.equal(left(loss), 46);
  assert.ok(left(rate) >= 14 + 6.6 * '0,00008'.length);
});

test('#3265: a run of one epoch has only its own tick on the epoch axis, with the point in the middle', () => {
  const sc = chartScale([{ name: 'loss', points: [[1, 4]] }]);
  assert.deepEqual(sc.xTicks, [1]);
  assert.equal((sc.x0 + sc.x1) / 2, 1);
});

test('#4103: every chart has "View as a table" under it, with the epochs and the series that have values', () => {
  setMessages({ 'tr.epoch_n': 'Epoch {n}', 'cc.epoch': 'epoch', 'tr.chart_epoch': 'Epoch', 'tr.chart_table': 'View as a table', 'tr.chart_hide_table': 'Hide the table' }, 'en');
  const fig = lineChart({ title: 'Loss', series: [A, B, { name: 'empty', points: [] }] });
  const toggle = fig.querySelector('.tr-chart-table-toggle');
  assert.equal(toggle.textContent, 'View as a table');
  const table = fig.querySelector('.tr-chart-table');
  assert.equal(table.hidden, true);
  assert.deepEqual([...table.querySelectorAll('thead th')].map((th) => th.textContent), ['Epoch', 'train', 'val']);
  assert.equal(table.querySelectorAll('tbody tr').length, 4);
  toggle.click();
  assert.equal(table.hidden, false);
});
