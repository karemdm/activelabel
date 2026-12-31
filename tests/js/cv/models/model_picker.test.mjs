import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const picker = await import('../../../../src/activelabel/web/static/js/cv/models/model_picker.js');

const { archsOf, variantsOf, defaultModel, sizeFacts, modelSummary } = picker;

setMessages({
  'tr.size_facts': '{params} M parameters · ~{mb} MB',
  'tr.family.ultralytics': 'Ultralytics', 'tr.family.torchvision': 'torchvision',
  'tr.kind.detection': 'Detection', 'tr.kind.instance': 'Instance', 'tr.kind.semantic': 'Semantic',
  'tr.arch': 'Architecture', 'tr.variant': 'Variant', 'tr.arch.ultralytics': 'Generation', 'tr.variant.ultralytics': 'Size',
  'tr.recommended': 'Recommended', 'tr.recommended_why': 'Recommended to start.', 'tr.size_faster': 'Faster', 'tr.size_accurate': 'More accurate', 'tr.size_suggested': 'Suggested for this computer',
}, 'en');

const mk = (id, family, arch, variant, params_m = null, file_mb = null, task_kind = 'detection') => (
  { id, family, label: `${arch} ${variant}`.trim(), arch, variant, task_kind, params_m, file_mb });

const SIZES = ['n', 's', 'm', 'l', 'x'];
const YOLO11_PARAMS = [2.6, 9.4, 20.1, 25.3, 56.9];
const YOLO11_MB = [5.4, 18.4, 38.8, 49, 109.3];
const CATALOGUE = [
  ...SIZES.map((s) => mk(`yolo26${s}`, 'ultralytics', 'YOLO26', s)),
  ...SIZES.map((s, i) => mk(`yolo11${s}`, 'ultralytics', 'YOLO11', s, YOLO11_PARAMS[i], YOLO11_MB[i])),
  mk('resnet18', 'torchvision', 'ResNet', '18', 11.7, 44.7),
  mk('resnet34', 'torchvision', 'ResNet', '34', 21.8, 83.3),
  mk('resnet50', 'torchvision', 'ResNet', '50', 25.6, 97.8),
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => mk(`effnet-b${i}`, 'torchvision', 'EfficientNet', `B${i}`, 5.3 + i * 10, 20 + i * 40)),
  mk('frcnn-r50', 'torchvision', 'Faster R-CNN', 'ResNet-50 FPN', 41.8, 160),
  mk('frcnn-mobile', 'torchvision', 'Faster R-CNN', 'MobileNetV3 FPN', 18.9, 74),
  mk('retinanet', 'torchvision', 'RetinaNet', 'ResNet-50 FPN', 34, 130),
  mk('googlenet', 'torchvision', 'GoogLeNet', '', 6.6, 50),
];
const byId = (id) => CATALOGUE.find((m) => m.id === id);

test('archsOf lists the architectures of a family in catalogue order, once each (#632)', () => {
  assert.deepEqual(archsOf(CATALOGUE, 'ultralytics'), ['YOLO26', 'YOLO11']);
  assert.deepEqual(archsOf(CATALOGUE, 'torchvision'), ['ResNet', 'EfficientNet', 'Faster R-CNN', 'RetinaNet', 'GoogLeNet']);
  assert.deepEqual(archsOf(CATALOGUE, 'timm'), []);
  assert.deepEqual(archsOf([{ family: 'x', label: 'Only label' }], 'x'), ['Only label']);
});

test('variantsOf returns the models of one architecture of one family, smallest first (#632)', () => {
  assert.deepEqual(variantsOf(CATALOGUE, 'ultralytics', 'YOLO11').map((m) => m.variant), SIZES);
  assert.deepEqual(variantsOf(CATALOGUE, 'torchvision', 'Faster R-CNN').map((m) => m.id), ['frcnn-r50', 'frcnn-mobile']);
  assert.deepEqual(variantsOf(CATALOGUE, 'torchvision', 'YOLO11'), []);
  assert.deepEqual(variantsOf(CATALOGUE, 'ultralytics', 'ResNet'), []);
});

test('defaultModel takes the default architecture, else the first one, in the suggested size when it has it (#632)', () => {
  assert.equal(defaultModel(CATALOGUE, 'ultralytics', { ultralytics: 'YOLO11' }).id, 'yolo11n');
  assert.equal(defaultModel(CATALOGUE, 'ultralytics', { ultralytics: 'YOLO11' }, 'm').id, 'yolo11m');
  assert.equal(defaultModel(CATALOGUE, 'ultralytics').id, 'yolo26n');   // no map: the first architecture
  assert.equal(defaultModel(CATALOGUE, 'ultralytics', { ultralytics: 'Nope' }).id, 'yolo26n');   // unknown default
  assert.equal(defaultModel(CATALOGUE, 'ultralytics', {}, 's').id, 'yolo26s');
  assert.equal(defaultModel(CATALOGUE, 'ultralytics', {}, 'z').id, 'yolo26n');   // the size is not there: the first variant
  assert.equal(defaultModel(CATALOGUE, 'torchvision', { torchvision: 'Faster R-CNN' }, 'm').id, 'frcnn-r50');
  assert.equal(defaultModel(CATALOGUE, 'timm', {}, 'm'), null);
});

test('sizeFacts is empty without params and says parameters and megabytes with them (#632)', () => {
  assert.equal(sizeFacts(byId('yolo26n')), '');
  assert.equal(sizeFacts(byId('yolo11n')), '2.6 M parameters · ~5 MB');
  assert.equal(sizeFacts(byId('yolo11x')), '56.9 M parameters · ~109 MB');
});

test('modelSummary names the family, architecture, variant and task in one line (#632)', () => {
  assert.equal(modelSummary(byId('yolo26m')), 'Ultralytics YOLO26 m · Detection');
  assert.equal(modelSummary(byId('googlenet')), 'torchvision GoogLeNet · Detection');   // no variant: nothing between
  assert.equal(modelSummary({ family: 'zzz', label: 'Label', variant: '', task_kind: 'odd' }), 'zzz Label · odd');   // unknown texts
});

test('modelName names every family in one style, and largeForCpu marks networks of 100 M parameters or more (#668)', () => {
  const { modelName, largeForCpu } = picker;
  assert.equal(modelName({ id: 'resnet18', label: 'ResNet-18', arch: 'ResNet', variant: '18' }), 'ResNet 18');
  assert.equal(modelName({ id: 'timm_resnet18', label: 'ResNet 18', arch: 'ResNet', variant: '18' }), 'ResNet 18');
  assert.equal(modelName({ id: 'tv_efficientnet_b5', label: 'EfficientNet-B5', arch: 'EfficientNet', variant: 'B5' }), 'EfficientNet B5');
  assert.equal(modelName({ id: 'yolo26m', label: 'YOLO26m', arch: 'YOLO26', variant: 'm' }), 'YOLO26 m');
  assert.equal(modelName({ id: 'googlenet', label: 'GoogLeNet', arch: 'GoogLeNet', variant: '' }), 'GoogLeNet');
  assert.equal(modelName({ id: 'x', label: 'Only a label' }), 'Only a label');
  const { modelFullName } = picker;   // the family tells torchvision's and timm's ResNet 18 apart in runs and models
  assert.equal(modelFullName({ id: 'resnet18', arch: 'ResNet', variant: '18', family: 'torchvision' }), 'ResNet 18 (torchvision)');
  assert.equal(modelFullName({ id: 'x', label: 'Only a label' }), 'Only a label');
  assert.equal(largeForCpu({ params_m: 644.8 }), true);
  assert.equal(largeForCpu({ params_m: 100 }), true);
  assert.equal(largeForCpu({ params_m: 60.2 }), false);
  assert.equal(largeForCpu({ params_m: null }), false);
});
