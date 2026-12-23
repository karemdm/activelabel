import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { compareCurves, curveSlots, curvesCsv, seriesOf } = await import('../../../../src/activelabel/web/static/js/cv/training/run_curves.js');

setMessages({ 'cc.title': 'Curves', 'cc.more_one': 'First {n} only.', 'cc.more_other': 'First {n} only.', 'rt.csv': 'Export CSV' }, 'en');
const E1 = { label: '#2 big', end: '#2', cls: 'r1', metrics: [{ epoch: 1, val_loss: 1.2, val_map: 0.2 }, { epoch: 2, val_loss: 0.8, val_map: 0.35 }] };
const E2 = { label: '#1', end: '#1', cls: 'r2', metrics: [{ epoch: 1, val_loss: 1.4 }, { epoch: 2, val_loss: 0.9 }, { epoch: 3, val_loss: 0.7 }] };

test('#866: the first three chosen runs keep their colour in the order chosen, whatever the filter', () => {
  assert.deepEqual([...curveSlots([5, 2, 9, 1])], [[1, 'r1'], [2, 'r2'], [5, 'r3']], '#2365: in the order of the columns');
  assert.deepEqual([...curveSlots([5, 2, 9], (n) => n !== 5)], [[2, 'r1'], [9, 'r2']]);
});

test('#866: one series per run with values, and the CSV of the series shown', () => {
  assert.deepEqual(seriesOf([E1, E2], 'val_map').map((s) => [s.name, s.end, s.points]), [['#2 big', '#2', [[1, 0.2], [2, 0.35]]]]);
  const csv = curvesCsv([{ title: 'Loss', series: seriesOf([E1, E2], 'val_loss') }], { sep: ';', decimal: ',', epoch: 'epoch' });
  assert.equal(csv, 'epoch;#2 big · Loss;#1 · Loss\r\n1;1,2;1,4\r\n2;0,8;0,9\r\n3;;0,7\r\n');
  assert.equal(curvesCsv([{ title: 'a,b', series: [{ name: 'x', points: [[1, 0.5]] }] }]), 'epoch,"x · a,b"\r\n1,0.5\r\n');
});

test('#866: the compared curves are small multiples with the short name at the end of each line', () => {
  const box = compareCurves({ entries: [E1, E2], charts: [{ key: 'val_map', title: 'mAP' }, { key: 'val_loss', title: 'Loss' }, { key: 'none', title: 'x' }], more: 1, csv: { sep: ',', decimal: '.' } });
  assert.equal(box.querySelectorAll('.tr-chart').length, 2);
  assert.deepEqual([...box.querySelectorAll('.tr-chart')[1].querySelectorAll('.tr-end')].map((n) => n.textContent.replace(n.querySelector('title').textContent, '')), ['#2', '#1']);
  assert.equal(box.querySelector('.tr-note').textContent, 'First 3 only.');
  assert.ok(box.querySelector('#cc-csv'));
  assert.equal(compareCurves({ entries: [E2], charts: [{ key: 'val_map', title: 'mAP' }], csv: {} }), null);
});
