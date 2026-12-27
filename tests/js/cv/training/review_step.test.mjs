import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { REVIEW_PARAMS, downloadYaml, reviewModelName, reviewNodes, reviewWarning, setupFacts, variedParams } = await import('../../../../src/activelabel/web/static/js/cv/training/review_step.js');

setMessages({
  'tr.review_title': 'Review', 'tr.review_default': '(default)', 'tr.review_no_warnings': 'Nothing to check.',
  'tr.review_yaml': 'Download config.yaml', 'tr.review_licence': 'Licence {name}: {models}.',
  'tr.double_compensation_some': '{n} of {total} favour rare classes twice.', 'tr.alert.few_val_images': 'Few validation images ({n}).',
  'tr.p.lr': 'learning rate', 'ds.fold': 'fold {n}', 'tr.opt.adamw': 'AdamW',
  'tr.review_intro': 'Each training.', 'tr.review_default_note': '"default" marks a model default.',
}, 'en');

const child = (id, extra = {}) => ({
  id, combo: 1, fold: null, model: 'resnet18', label: 'ResNet-18', start: 'transfer', values: {},
  params: { lr: 0.001, batch_size: 8, optimizer: 'adamw', image_size: 224, augmentation: 'light', epochs: 10 },
  defaults: ['lr'], augmentations: [], ...extra,
});

test('#957: the review lists each training with its values and marks the model defaults', () => {
  const box = document.createElement('div');
  box.append(...reviewNodes({ children: [child('c1'), child('c2', { fold: 1, label: 'ViT-B/16', params: { lr: 0.0001 }, defaults: [] })], warnings: [], config_yaml: 'x' }));
  const rows = [...box.querySelectorAll('tbody tr')];
  assert.equal(rows.length, 2);
  assert.equal(box.querySelectorAll('thead th').length, 2 + REVIEW_PARAMS.length);
  assert.match(rows[0].textContent, /^c1ResNet-18/);
  assert.match(rows[0].children[2].textContent, /\(default\)/, 'lr comes from the model');
  assert.match(rows[0].children[4].textContent, /AdamW/);
  assert.match(rows[1].children[1].textContent, /ViT-B\/16 · fold 2/);
  assert.equal(rows[1].children[3].textContent, '–', 'a setting the model does not have');
  assert.equal(box.querySelector('.hint.ok').textContent, 'Nothing to check.');
  assert.equal(box.querySelector('p.muted').textContent, 'Each training. "default" marks a model default.');
});

test('#957: the warnings of the review, a custom augmentation and the config.yaml download', () => {
  assert.equal(reviewWarning({ code: 'double_compensation', params: { n: 2, total: 4 } }), '2 of 4 favour rare classes twice.');
  assert.equal(reviewWarning({ code: 'licence', params: { name: 'AGPL-3.0', models: ['yolo26n', 'yolo26s'] } }), 'Licence AGPL-3.0: yolo26n, yolo26s.');
  assert.equal(reviewWarning({ code: 'few_val_images', params: { n: 3, min: 10 } }), 'Few validation images (3).');
  assert.equal(reviewWarning({ code: 'other', params: {} }), 'other');
  const box = document.createElement('div');
  const custom = child('c1', { params: { augmentation: 'custom' }, augmentations: ['hflip', 'blur'] });
  box.append(...reviewNodes({ children: [custom], warnings: [{ code: 'few_val_images', params: { n: 3 } }], config_yaml: 'model: resnet18\n' }));
  assert.match(box.querySelector('tbody td:nth-child(6)').textContent, /: hflip, blur/);
  assert.equal(box.querySelectorAll('thead th').length, 1 + REVIEW_PARAMS.length, 'one training: no column of ids');
  assert.doesNotMatch(box.querySelector('tbody tr').textContent, /c1/);
  assert.equal(box.querySelector('p.muted').textContent, 'Each training.', 'no "default" note when nothing is marked');
  assert.equal(box.querySelectorAll('[data-testid="tr-review-warnings"] li').length, 1);
  const made = [];
  globalThis.URL.createObjectURL = (blob) => { made.push(blob); return 'blob:x'; };
  globalThis.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function click() { made.push(this.getAttribute('download')); };
  box.querySelector('[data-act="yaml"]').click();
  downloadYaml('a: 1\n');
  assert.equal(made[1], 'config.yaml');
  assert.equal(made.length, 4);
});

test('#2160: the review names a model as the other screens do (architecture and variant), the label of the server when it is unknown', () => {
  const nameOf = reviewModelName([{ id: 'ssdlite320_mobilenet_v3_large', arch: 'SSDlite', variant: '320 MobileNetV3', label: 'SSDlite320 MobileNetV3' }]);
  const box = document.createElement('div');
  box.append(...reviewNodes({ children: [child('c1', { model: 'ssdlite320_mobilenet_v3_large', label: 'SSDlite320 MobileNetV3' })], warnings: [], config_yaml: '' }, nameOf));
  assert.equal(box.querySelector('tbody .tr-review-model').textContent, 'SSDlite 320 MobileNetV3');
  assert.equal(nameOf({ model: 'other', label: 'Other' }), 'Other');
});

test('#2295: the review lists what the form chose besides the table: version, start, metric, device', () => {
  const box = document.createElement('div');
  box.append(...reviewNodes({ children: [child('c1')], warnings: [], config_yaml: '' }, undefined, [['Split version', 'v2 · 80/10/10'], ['Device', 'CPU']]));
  assert.deepEqual([...box.querySelectorAll('.tr-review-facts dt')].map((n) => n.textContent), ['Split version', 'Device']);
  assert.deepEqual([...box.querySelectorAll('.tr-review-facts dd')].map((n) => n.textContent), ['v2 · 80/10/10', 'CPU']);
  const none = document.createElement('div');
  none.append(...reviewNodes({ children: [child('c1')], warnings: [], config_yaml: '' }));
  assert.equal(none.querySelector('.tr-review-facts'), null);
});

test('#2304: the warnings of the form come first in the review, before those of the server', () => {
  const box = document.createElement('div');
  box.append(...reviewNodes({ children: [child('c1')], warnings: [{ code: 'few_val_images', params: { n: 3 } }], config_yaml: '' }, undefined, [], ['v2 changed']));
  const items = [...box.querySelectorAll('[data-testid=tr-review-warnings] li')].map((li) => li.textContent);
  assert.equal(items.length, 2);
  assert.equal(items[0], 'v2 changed');
  const only = document.createElement('div');
  only.append(...reviewNodes({ children: [child('c1')], warnings: [], config_yaml: '' }, undefined, [], ['v2 changed']));
  assert.equal(only.querySelector('.hint.ok'), null, 'no "nothing to check" next to a warning');
});

test('the review says what a missing training environment installs, the time and the weights the run downloads', () => {
  setMessages({
    'tr.review_env': 'Environment', 'tr.review_env_missing': 'Not installed yet.', 'tr.downloads': 'Weights download',
    'tr.review_weights_size': 'about {mb} MB', 'tr.review_weights_unknown': 'size not known', 'tr.review_time': 'Estimated time',
  }, 'en');
  assert.deepEqual(setupFacts({ exists: true }, 0), []);
  assert.deepEqual(setupFacts({ exists: true }, 9.5, '4 min to 6 min'), [['Estimated time', '4 min to 6 min'], ['Weights download', 'about 9.5 MB']], 'weights not kept: said with the environment there too');
  assert.deepEqual(setupFacts({ exists: true }, null), [], 'an unknown size is said only with the environment missing');
  assert.deepEqual(setupFacts(null, 0), [], 'nothing is claimed before the environment answers');
  assert.deepEqual(setupFacts({ exists: false }, 0), [['Environment', 'Not installed yet.']], 'from scratch: no weights');
  assert.deepEqual(setupFacts({ exists: false }, 44.7), [['Environment', 'Not installed yet.'], ['Weights download', 'about 44.7 MB']]);
  assert.equal(setupFacts({ exists: false }, null)[1][1], 'size not known');
});

test('the review shows the settings the trainings differ in: the seed of replicas, a grid over another setting', () => {
  const box = document.createElement('div');
  box.append(...reviewNodes({ children: [child('c1', { values: { seed: 42 } }), child('c2', { values: { seed: 43 } })], warnings: [], config_yaml: '' }));
  assert.equal(box.querySelectorAll('thead th')[2].textContent, 'seed', 'its column comes first');
  assert.deepEqual([...box.querySelectorAll('tbody tr')].map((r) => r.children[2].textContent), ['42', '43']);
  assert.deepEqual(variedParams([{ values: { lr: 0.1, weight_decay: 0.01 } }, { values: { lr: 0.2, weight_decay: 0 } }]), ['weight_decay'], 'lr has its own column already');
  assert.deepEqual(variedParams([{ values: {} }, {}]), []);
});
