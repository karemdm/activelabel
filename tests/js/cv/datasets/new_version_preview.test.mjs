import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { blockedParts, drawReport } = await import('../../../../src/activelabel/web/static/js/cv/datasets/new_version_preview.js');

test('blockedParts keeps only the training and validation parts that are empty', () => {
  assert.deepEqual(blockedParts({ empty_parts: ['test', 'val', 'train'] }), ['val', 'train']);
  assert.deepEqual(blockedParts({}), []);
});

test('drawReport fills the preview box with the table and the sizes', () => {
  const previewBox = document.createElement('div');
  const host = { step: { projectId: 1, ctx: { project: { task: 'detection' } } }, cls: false, previewBox, allowBox: document.createElement('input') };
  const sizes = { train: 7, val: 2, test: 1 };
  const d = { options: {}, stats: {}, warnings: [], leaks: null };
  drawReport(host, d, sizes, [{ key: 'train', label: 'Train', n: 7, cls: 'train' }, { key: 'val', label: 'Validation', n: 2, cls: 'val' }]);
  assert.ok(previewBox.querySelector('table.ds-table'));
  assert.ok(previewBox.querySelector('.ds-ok'));
});
