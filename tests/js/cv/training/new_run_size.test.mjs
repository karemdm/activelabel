import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { sizeHints, sizeHintNodes, SMALL_OBJECT_PX } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_size.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const IMAGE = { name: 'image_size', default: 640, min: 64, max: 2048, multiple: 32 };
const TILE = { name: 'tile_size', default: 0, min: 0, max: 4096, multiple: 32 };

test('sizeHints: photos of 32 px suggest a smaller input size, never below the minimum of the model', () => {
  const stats = { short_side: 32, object_px: null, object_scale: null };
  assert.deepEqual(sizeHints(stats, [IMAGE], {}).map((h) => [h.name, h.value]), [['image_size', 64]]);
  assert.deepEqual(sizeHints({ ...stats, short_side: 200 }, [IMAGE], { image_size: '640' }).map((h) => h.value), [224]);
  assert.match(sizeHints(stats, [IMAGE], {})[0].text, /32 px/);
  assert.deepEqual(sizeHints({ ...stats, short_side: 500 }, [IMAGE], {}), []);   // not well below 640
});

test('sizeHints: a model with a fixed input (ViT, Swin) gets no size suggestion', () => {
  const vit = { name: 'image_size', default: 224, min: 224, max: 224 };
  assert.deepEqual(sizeHints({ short_side: 32 }, [vit], {}), []);
});

test('sizeHints: tiny objects in 4000 px photos suggest tiles of the input size', () => {
  const stats = { short_side: 3000, object_px: 20, object_scale: 20 / 4000 };
  const hints = sizeHints(stats, [IMAGE, TILE], {});
  assert.deepEqual(hints.map((h) => [h.name, h.value]), [['tile_size', 640]]);
  assert.match(hints[0].text, /3\.2 px/);
  assert.ok(20 / 4000 * 640 < SMALL_OBJECT_PX);
  // objects that are already small in the photo gain nothing from tiles; large ones need none
  assert.deepEqual(sizeHints({ ...stats, object_px: 3 }, [IMAGE, TILE], {}), []);
  assert.deepEqual(sizeHints({ ...stats, object_px: 400, object_scale: 0.1 }, [IMAGE, TILE], {}), []);
});

test('sizeHints: a suggestion goes away once its field holds another value than the default', () => {
  assert.deepEqual(sizeHints({ short_side: 32 }, [IMAGE], { image_size: '128' }), []);
  const stats = { short_side: 3000, object_px: 20, object_scale: 0.005 };
  assert.deepEqual(sizeHints(stats, [IMAGE, TILE], { tile_size: '640' }), []);
  assert.deepEqual(sizeHints(null, [IMAGE, TILE], {}), []);
});

test('sizeHintNodes: one line per suggestion, whose Apply button hands it back', () => {
  const applied = [];
  const [node] = sizeHintNodes([{ name: 'image_size', value: 64, text: 'Smaller' }], (h) => applied.push(h.value));
  assert.equal(node.dataset.testid, 'tr-size-hint-image_size');
  assert.match(node.textContent, /Smaller/);
  node.querySelector('[data-act="apply-image_size"]').click();
  assert.deepEqual(applied, [64]);
});
