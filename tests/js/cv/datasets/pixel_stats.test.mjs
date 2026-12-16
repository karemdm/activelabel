import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { pixelPanel, pixelTable, shareText, tinyLine } = await import('../../../../src/activelabel/web/static/js/cv/datasets/pixel_stats.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const ITEMS = [{ key: 'train', label: 'Training', cls: 'train' }, { key: 'val', label: 'Validation', cls: 'val' }, { key: 'test', label: 'Test', cls: 'test' }];
const REPORT = {
  classes: ['road', 'car'],
  edges: [0, 0.5, 1],
  parts: {
    train: { images: 3, pixels: 300, background: 0.6, classes: { road: 0.395, car: 0.005 }, cover: [1, 2] },
    val: { images: 0, pixels: 0, background: null, classes: {}, cover: [0, 0] },
  },
  tiny: { car: 2, road: 0 },
  tiny_px: 16,
};

test('shareText: a dash without a share; more digits under 1 %', () => {
  assert.equal(shareText(null), '—');
  assert.equal(shareText(0.395), '39.5%');
  assert.equal(shareText(0.0004), '0.04%');
  assert.equal(shareText(0), '0%');
});

test('pixelTable: a row per part with a report, a column per class and the coverage histogram', () => {
  const table = pixelTable(REPORT, ITEMS);
  const rows = [...table.querySelectorAll('tbody tr')];
  assert.equal(rows.length, 2);
  assert.deepEqual([...rows[0].children].slice(0, 5).map((c) => c.textContent), ['Training', '3', '60%', '39.5%', '0.5%']);
  assert.equal(rows[0].querySelectorAll('.tg-bar').length, 2);
  assert.deepEqual([...rows[1].children].slice(2, 5).map((c) => c.textContent), ['—', '—', '—']);
  assert.deepEqual([...table.querySelectorAll('thead th')].map((c) => c.textContent).slice(3, 5), ['road', 'car']);
});

test('tinyLine: the regions under the limit by class, or that there are none', () => {
  assert.equal(tinyLine(REPORT).textContent, '2 regions under 16 pixels, hard for a model to learn: car 2');
  assert.equal(tinyLine({ ...REPORT, tiny: {} }).textContent, 'No region under 16 pixels.');
});

test('pixelPanel: null without a report; titled or not', () => {
  assert.equal(pixelPanel(undefined, ITEMS), null);
  assert.equal(pixelPanel({ parts: {} }, ITEMS), null);
  assert.equal(pixelPanel(REPORT, ITEMS).querySelector('h4').textContent, 'Pixels per class');
  assert.equal(pixelPanel(REPORT, ITEMS, false).querySelector('h4'), null);
});
