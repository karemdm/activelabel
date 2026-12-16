import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { figure, histBars, openOutliers, outlierLine, targetPanel, targetTable } = await import('../../../../src/activelabel/web/static/js/cv/datasets/target_stats.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const ITEMS = [{ key: 'train', label: 'Training', cls: 'train' }, { key: 'val', label: 'Validation', cls: 'val' }];
const part = (over) => ({ count: 2, mean: 1, std: 0.5, min: 0, max: 2, hist: [1, 0, 1], shift: null, outside: 0, ...over });
const ITEM = {
  target: 'age', edges: [0, 1, 2, 3],
  parts: { train: part({}), val: part({ shift: 1.2, outside: 1 }) },
  outliers: { low: -1, high: 4, count: 3, examples: [{ id: 'a', value: 9, part: 'val' }] },
};

test('figure and histBars: a dash without a number; bars scaled to the tallest', () => {
  assert.equal(figure(null), '—');
  assert.equal(figure(2), '2');
  const bars = histBars([2, 1, 0], 'train', [0, 1, 2, 3]);
  assert.deepEqual([...bars.children].map((b) => b.style.height), ['100%', '50%', '0%']);
  assert.ok(bars.children[0].className.includes('ds-train'));
});

test('targetTable: a row per part, the shift and the values off range marked', () => {
  const rows = targetTable(ITEM, ITEMS).querySelectorAll('tbody tr');
  assert.equal(rows.length, 2);
  assert.match(rows[1].textContent, /\+1\.2 σ/);
  assert.equal(rows[1].querySelectorAll('.tg-far').length, 2);
  assert.equal(rows[0].querySelectorAll('.tg-far').length, 0);
});

test('outlierLine and openOutliers: the count, the fences and the images of the outliers', () => {
  const line = outlierLine(ITEM, 3);
  assert.match(line.textContent, /3 outliers .*below -1 or above 4/);
  line.querySelector('button').click();
  const dlg = document.querySelector('dialog.tg-dialog');
  assert.ok(dlg && dlg.querySelector('img').src.endsWith('/api/projects/3/images/a/thumb'));
  assert.match(dlg.textContent, /The first 1 of 3/);
  dlg.close();
  assert.equal(document.querySelector('dialog'), null);
  assert.match(outlierLine({ outliers: { count: 0 } }, 3).textContent, /No outlier/);
  assert.ok(openOutliers(ITEM, 3));
  document.querySelector('dialog').close();
});

test('targetPanel: nothing without a report; the correlations with a value', () => {
  assert.equal(targetPanel(undefined, ITEMS, 1), null);
  const panel = targetPanel({ targets: [ITEM], correlations: [{ a: 'age', b: 'h', r: 0.5, n: 9 }, { a: 'age', b: 'z', r: null, n: 0 }] }, ITEMS, 1);
  assert.match(panel.querySelector('.tg-corr').textContent, /age × h r = 0\.5$/);
});
