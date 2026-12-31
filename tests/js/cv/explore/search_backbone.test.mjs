import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const sb = await import('../../../../src/activelabel/web/static/js/cv/explore/search_backbone.js');

setMessages({
  'ts.backbone_label': 'Model', 'ts.backbone_of_map': '{model} (the map\'s)', 'ts.backbone_map': 'Uses the map.',
  'ts.backbone_first_one': '{model} reads {n} image.', 'ts.backbone_first_other': '{model} reads {n} images.',
  'ts.backbone_download': 'Downloads {mb} MB ({licence}).',
  'ts.phase.embedding': '{model}: {done} of {total}',
}, 'en');

const CLIP = { model: 'clip_vit_b32', label: 'OpenCLIP ViT-B/32', licence: 'MIT', images: 5, embedded: 5, download_mb: 0 };
const SIGLIP = { model: 'siglip_base', label: 'SigLIP base', licence: 'Apache-2.0', images: 5, embedded: 4, download_mb: 0 };
const LISTED = { default: 'siglip_base', map: 'clip_vit_b32', options: [CLIP, SIGLIP] };

test('the option of a model, the one offered first without a choice, and its name', () => {
  assert.equal(sb.optionOf(LISTED, ''), SIGLIP);
  assert.equal(sb.optionOf(LISTED, 'clip_vit_b32'), CLIP);
  assert.equal(sb.optionOf(sb.NO_BACKBONES, ''), null);
  assert.equal(sb.labelOf(LISTED, 'siglip_base'), 'SigLIP base');
  assert.equal(sb.labelOf(LISTED, 'gone'), 'gone');
});

test('the first search says the images it reads and the weights it downloads', () => {
  assert.equal(sb.firstSearchText(CLIP, 'clip_vit_b32'), 'Uses the map.');
  assert.equal(sb.firstSearchText(CLIP, ''), '');   // every image read before, by an earlier search
  assert.equal(sb.firstSearchText(SIGLIP, 'clip_vit_b32'), 'SigLIP base reads 1 image.');
  assert.equal(sb.firstSearchText({ ...SIGLIP, embedded: 0, download_mb: 815 }, ''), 'SigLIP base reads 5 images. Downloads 815 MB (Apache-2.0).');
  assert.equal(sb.firstSearchText(null, ''), '');
  assert.equal(sb.embeddingText({ done: 2, total: 5 }, 'SigLIP base'), 'SigLIP base: 2 of 5');
});

test('the select names the map\'s model and starts on the model chosen', () => {
  const chosen = [];
  const label = sb.backboneSelect(LISTED, 'clip_vit_b32', false, (m) => chosen.push(m));
  const select = label.querySelector('select');
  assert.equal(label.getAttribute('for'), 'ts-backbone');
  assert.deepEqual([...select.options].map((o) => o.textContent), ['OpenCLIP ViT-B/32 (the map\'s)', 'SigLIP base']);
  assert.equal(select.value, 'clip_vit_b32');
  select.value = 'siglip_base';
  select.dispatchEvent(new window.Event('change'));
  assert.deepEqual(chosen, ['siglip_base']);
  assert.equal(sb.backboneSelect(LISTED, '', true, () => {}).querySelector('select').value, 'siglip_base');
  assert.equal(sb.backboneSelect(sb.NO_BACKBONES, '', false, () => {}), null);
});

test('the models are read from the server, none when it does not answer', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(LISTED) });
    assert.deepEqual(await sb.readBackbones(3), LISTED);
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
    assert.equal(await sb.readBackbones(3), sb.NO_BACKBONES);
  } finally { globalThis.fetch = real; }
});
