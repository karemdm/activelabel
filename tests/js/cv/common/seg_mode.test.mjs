import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { SEG_MODES, segModeOf, segModePicker, trainKinds } = await import('../../../../src/activelabel/web/static/js/cv/common/seg_mode.js');

setMessages({ 'segmode.instance': 'Each object apart', 'segmode.semantic': 'Regions by class' }, 'en');

test('#986: a segmentation project without a mode is an instance one, and another task has none', () => {
  assert.deepEqual(SEG_MODES, ['instance', 'semantic']);
  assert.equal(segModeOf({ task: 'segmentation', capabilities: CAPABILITIES.segmentation }), 'instance');
  assert.equal(segModeOf({ task: 'segmentation', capabilities: CAPABILITIES.segmentation, segmentation_mode: 'semantic' }), 'semantic');
  assert.equal(segModeOf({ task: 'detection', capabilities: CAPABILITIES.detection, segmentation_mode: 'semantic' }), null);
  assert.equal(segModeOf(null), null);
});

test('#986: the two cards choose the mode and say so with an event', () => {
  const picker = segModePicker('m', 'nonsense');
  document.body.append(picker.node);
  assert.equal(picker.get(), 'instance');
  assert.deepEqual([...picker.node.querySelectorAll('.task-card-title')].map((n) => n.textContent), ['Each object apart', 'Regions by class']);
  let heard = 0;
  document.body.addEventListener('segmode', () => { heard += 1; });
  const semantic = picker.node.querySelector('input[value="semantic"]');
  semantic.checked = true;
  semantic.dispatchEvent(new window.Event('change'));
  assert.equal(picker.get(), 'semantic');
  assert.equal(heard, 1);
  assert.ok(picker.node.querySelector('label[for="m-semantic"]').classList.contains('selected'));
  assert.equal(document.activeElement, picker.node.querySelector('input[value="semantic"]'));
  picker.set('instance');
  assert.equal(picker.node.querySelector('input[value="instance"]').checked, true);
  picker.node.remove();
});

test('#986: an instance project trains both kinds of model, a semantic one only semantic ones', () => {
  assert.deepEqual(trainKinds({ task: 'segmentation', capabilities: CAPABILITIES.segmentation }), ['instance', 'semantic']);
  assert.deepEqual(trainKinds({ task: 'segmentation', capabilities: CAPABILITIES.segmentation, segmentation_mode: 'semantic' }), ['semantic']);
  assert.equal(trainKinds({ task: 'detection', capabilities: CAPABILITIES.detection }), null);
});
