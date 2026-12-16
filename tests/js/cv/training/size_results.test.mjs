import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { SIZES, sizeRows, sizeBlock } = await import('../../../../src/activelabel/web/static/js/cv/training/size_results.js');

setMessages({
  'tr.by_size': 'By object size', 'tr.by_size_help': 'Help', 'tr.size': 'Size', 'tr.metric.map50': 'mAP50',
  'tr.metric.map50_95': 'mAP50-95', 'tr.support.objects': 'Objects',
  'dist.area.tiny': 'Tiny', 'dist.area.small': 'Small', 'dist.area.medium': 'Medium', 'dist.area.large': 'Large',
}, 'en');

const PART = {
  map50: 0.9,
  by_size: {
    large: { map50: 1, map50_95: 0.8, objects: 3 },
    tiny: { map50: null, map50_95: null, objects: 0 },
    small: { map50: 0.5, map50_95: 0.25, objects: 4 },
  },
};

test('the sizes come smallest first, and only those the part has (#886)', () => {
  assert.deepEqual(SIZES, ['tiny', 'small', 'medium', 'large']);
  assert.deepEqual(sizeRows(PART).map((r) => r.key), ['tiny', 'small', 'large']);
  assert.equal(sizeBlock({ map50: 0.9 }), null);  // an older run: no block
});

test('a size without objects shows a dash, not 0 (#886)', () => {
  const rows = [...sizeBlock(PART).querySelectorAll('tbody tr')].map((r) => [...r.children].map((c) => c.textContent));
  assert.deepEqual(rows[0], ['Tiny', '—', '—', '0']);
  assert.equal(rows[1][0], 'Small');
  assert.equal(rows[2][3], '3');
});
