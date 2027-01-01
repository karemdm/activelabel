import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { scheduleClash, singleClassRisk, startHelpText, listWithoutSeparator, listExample } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_rules.js');
const { effectiveBatch, reproducibilityRows, tilingText } = await import('../../../../src/activelabel/web/static/js/cv/training/run_format.js');

test('scheduleClash refuses a warmup or a patience longer than the training, over every grid value (#546)', () => {
  assert.equal(scheduleClash({ epochs: [10], warmup_epochs: [30] }).field, 'warmup_epochs');
  assert.equal(scheduleClash({ epochs: [3, 20], warmup_epochs: [5] }).epochs, 3);
  assert.equal(scheduleClash({ epochs: [3], patience: [50] }).field, 'patience');
  assert.equal(scheduleClash({ epochs: [3], patience: [3] }).key, 'error.patience_exceeds_epochs');
  assert.equal(scheduleClash({ epochs: [10], warmup_epochs: [10], patience: [0] }), null);
  assert.equal(scheduleClash({ warmup_epochs: [5] }), null);
});

test('startHelpText says only what is true of the model for each way of starting (#653)', () => {
  setMessages({
    'tr.start_transfer_help': 'T', 'tr.start_transfer_rcnn': 'R', 'tr.start_transfer_yolo': 'Y',
    'tr.start_finetune_help': 'F', 'tr.start_finetune_factor': 'B', 'tr.start_finetune_layers': 'L', 'tr.start_finetune_yolo': 'FY',
    'tr.start_scratch_help': 'S',
  }, 'en');
  const rcnn = { family: 'torchvision', arch: 'Faster R-CNN', params: [{ name: 'trainable_backbone_layers' }] };
  const classifier = { family: 'torchvision', arch: 'ResNet', params: [] };
  const yolo = { family: 'ultralytics', arch: 'YOLO', params: [] };
  assert.equal(startHelpText(rcnn, 'transfer'), 'T R');
  assert.equal(startHelpText(rcnn, 'finetune'), 'F B L');
  assert.equal(startHelpText(classifier, 'finetune'), 'F B');
  assert.equal(startHelpText(classifier, 'transfer'), 'T');
  assert.equal(startHelpText(yolo, 'transfer'), 'T Y');
  assert.equal(startHelpText(yolo, 'finetune'), 'F FY');
  assert.equal(startHelpText(rcnn, 'scratch'), 'S');
});

test('listWithoutSeparator and listExample follow the decimal sign of the language (#653)', () => {
  setMessages({}, 'pt-BR');
  assert.equal(listWithoutSeparator('0,1,0,2'), true);
  assert.equal(listWithoutSeparator('0,1'), false);
  assert.equal(listWithoutSeparator('0,1; 0,2'), false);
  assert.equal(listExample(), '0,1; 0,2');
  assert.equal(listExample(true), '8; 16');
  setMessages({}, 'en');
  assert.equal(listWithoutSeparator('0,1,0,2'), false);
  assert.equal(listExample(), '0.1, 0.2');
  assert.equal(listExample(true), '8, 16');
});

test('effectiveBatch says the batch of each optimizer step only when batches are accumulated (#319)', () => {
  setMessages({ 'tr.setup_effective_value': '{n} ({batch} × {k})' }, 'en');
  assert.equal(effectiveBatch({ batch_size: 8, effective_batch: 32 }), '32 (8 × 4)');
  assert.equal(effectiveBatch({ batch_size: 8, effective_batch: 8 }), '');
  assert.equal(effectiveBatch({ batch_size: 8 }), '', 'a run made before #319 has no effective batch');
  assert.equal(effectiveBatch(null), '');
});

test('reproducibilityRows names the seed, the mode and the software; the dataset is in the configuration (#327, #2087)', () => {
  setMessages({ 'tr.p.seed': 'Seed', 'tr.p.deterministic': 'Deterministic', 'tr.opt.on': 'on', 'tr.opt.off': 'off', 'tr.dataset': 'Dataset',
    'tr.dataset_short': 'v{n}', 'tr.repro_software': 'Software', 'tr.repro_platform': 'System' }, 'en');
  const rows = reproducibilityRows({ seed: 7, deterministic: false, python: '3.12.1', torch: '2.5.0', cuda: null, numpy: '2.1', platform: 'Linux' });
  assert.deepEqual(rows, [['Seed', '7'], ['Deterministic', 'off'], ['Software', 'Python 3.12.1 · PyTorch 2.5.0 · NumPy 2.1'], ['System', 'Linux']]);
  assert.deepEqual(reproducibilityRows(undefined), [], 'a run made before the record');
  const named = reproducibilityRows({ python: '3.12.1', torch: '2.5.0' }, '0.8.3');
  assert.deepEqual(named, [['Software', 'ActiveLabel 0.8.3 · Python 3.12.1 · PyTorch 2.5.0']], 'the app that ran it (#2830)');
  assert.deepEqual(reproducibilityRows(undefined, '0.8.3'), [], 'no software row without the record of the worker');
});

test('tilingText says the tiles a training was cut into, and nothing for whole images (#331)', () => {
  setMessages({
    'tr.setup_tiles_value': '{size} px, overlap {overlap} · {tiles} from {photos}', 'tr.setup_tiles_n_one': '{n} training tile', 'tr.setup_tiles_n_other': '{n} training tiles',
    'tr.setup_tiles_photos_one': '{n} image', 'tr.setup_tiles_photos_other': '{n} images',
  }, 'en');
  const tiling = { size: 640, overlap: 0.2, min_visible: 0.25, photos: { train: 50, val: 10 }, tiles: { train: 1234, val: 300 } };
  assert.equal(tilingText(tiling), '640 px, overlap 0.2 · 1,234 training tiles from 50 images');
  assert.equal(tilingText({ size: 640, photos: { train: 1 }, tiles: { train: 1 } }), '640 px, overlap 0 · 1 training tile from 1 image', 'one of each');
  assert.equal(tilingText(null), '');
  assert.equal(tilingText(undefined), '', 'a run made before #331 has no tiling');
  assert.equal(tilingText({ size: 0 }), '');
});

test('singleClassRisk names the networks without batch norm that Adam or AdamW trains at 1e-3 or more (#981)', () => {
  const params = (lr) => [{ name: 'lr', default: lr }, { name: 'optimizer', default: 'adamw' }];
  const models = [
    { id: 'vgg16', no_batch_norm: true, params: params(1e-4) },
    { id: 'alexnet', no_batch_norm: true, params: params(1e-4) },
    { id: 'resnet18', no_batch_norm: false, params: params(1e-3) },
  ];
  const ids = (body) => singleClassRisk({ params: {}, grid: {}, ...body }, models).map((m) => m.id);
  assert.deepEqual(ids({ model: 'vgg16' }), [], 'its own default is safe');
  assert.deepEqual(ids({ model: 'vgg16', params: { lr: 0.001 } }), ['vgg16']);
  assert.deepEqual(ids({ model: 'vgg16', params: { lr: 0.001, optimizer: 'sgd' } }), [], 'SGD is not concerned');
  assert.deepEqual(ids({ model: 'resnet18', params: { lr: 0.01 } }), [], 'a network with batch norm is not concerned');
  assert.deepEqual(ids({ model: 'alexnet', grid: { lr: [0.0001, 0.003] } }), ['alexnet'], 'any value of a grid');
  assert.deepEqual(ids({ model: 'alexnet', params: { lr: 0.001 }, grid: { optimizer: ['sgd', 'adam'] } }), ['alexnet']);
  /* a grid of models without the learning rate in the body: each one keeps its own default */
  assert.deepEqual(ids({ model: 'resnet18', models: ['resnet18', 'vgg16', 'alexnet'] }), []);
  assert.deepEqual(ids({ model: 'resnet18', models: ['resnet18', 'vgg16', 'alexnet'], params: { lr: 0.002 } }), ['vgg16', 'alexnet']);
});
