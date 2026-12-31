import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { licenceParts, maturityText, modelPicker, paramsRange, paramsText, weightsText } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_picker.js');

setMessages({
  'tr.family.ultralytics': 'Ultralytics', 'tr.family.torchvision': 'torchvision',
  'tr.kind.detection': 'Detection', 'tr.kind.instance': 'Instance', 'tr.kind.semantic': 'Semantic',
  'tr.recommended': 'Recommended', 'tr.recommended_why': 'Recommended to start.', 'tr.size_suggested': 'Suggested',
  'tr.pick_params': '{params} M parameters', 'tr.pick_mb': '{mb} MB of weights', 'tr.pick_params_range': '{low} to {high} M parameters',
  'tr.pick_sizes_one': '{n} size', 'tr.pick_sizes_other': '{n} sizes', 'tr.pick_experimental': 'Experimental',
  'tr.maturity_tested': 'Tested', 'tr.licence_weights': 'weights {licence}', 'tr.licence_name.other': 'other license',
  'tr.size_hint': 'Smaller sizes learn faster.', 'tr.size_only': '{name}: the only size',
}, 'en');

const LICENCES = { ultralytics: { code: 'AGPL-3.0', weights: 'AGPL-3.0' }, torchvision: { code: 'BSD-3-Clause', weights: null } };
const mk = (id, family, arch, variant, params_m = null, task_kind = 'detection', experimental = false) => (
  { id, family, label: `${arch} ${variant}`.trim(), arch, variant, task_kind, params_m, experimental, licence: LICENCES[family] });

const SIZES = ['n', 's', 'm', 'l', 'x'];
const CATALOGUE = [
  ...SIZES.map((s, i) => mk(`yolo26${s}`, 'ultralytics', 'YOLO26', s, [2.4, 9.5, 20.4, 24.8, 55.7][i])),
  ...SIZES.map((s, i) => mk(`yolo11${s}`, 'ultralytics', 'YOLO11', s, [2.6, 9.4, 20.1, 25.3, 56.9][i])),
  mk('frcnn-r50', 'torchvision', 'Faster R-CNN', 'ResNet-50 FPN', 41.8),
  mk('frcnn-mobile', 'torchvision', 'Faster R-CNN', 'MobileNetV3 FPN', 18.9),
  mk('retinanet', 'torchvision', 'RetinaNet', 'ResNet-50 FPN', 34, 'detection', true),
];

/** Mounts a picker with its nodes in the document; `done()` removes them. */
function mount(opts) {
  const calls = [];
  const p = modelPicker({ models: CATALOGUE, onChange: (m, sizeOnly) => calls.push([m, sizeOnly]), ...opts });
  document.body.append(p.summary, p.archField, p.variantField);
  const done = () => { p.archField.remove(); p.variantField.remove(); p.summary.remove(); };
  return { p, calls, done };
}

const checked = (node) => [...node.querySelectorAll('input')].filter((i) => i.checked).map((i) => i.value);
const choose = (input) => { input.checked = true; input.dispatchEvent(new window.Event('change')); };

test('#4098: step 1 shows one card per architecture of the family, with the range of its parameters and how many sizes', () => {
  const { p, done } = mount({ family: 'ultralytics', model: 'yolo26m' });
  const cards = [...p.archField.querySelectorAll('label.tr-pick')];
  assert.deepEqual(cards.map((c) => c.querySelector('.tr-pick-name').textContent), ['YOLO26', 'YOLO11']);
  assert.equal(cards[0].querySelector('.tr-pick-meta').textContent, '2.4 to 55.7 M parameters · 5 sizes · AGPL-3.0 · Tested');
  assert.equal(p.archField.getAttribute('role'), 'radiogroup');
  assert.deepEqual(checked(p.archField), ['YOLO26']);
  done();
});

test('#4098: step 2 shows the sizes as cards with their parameters and the hint above them', () => {
  const { p, done } = mount({ family: 'ultralytics', model: 'yolo26m' });
  const inputs = [...p.variantField.querySelectorAll('input[name="tr-size"]')];
  assert.deepEqual(inputs.map((i) => i.closest('label').querySelector('.tr-pick-name').textContent), SIZES);
  assert.deepEqual(checked(p.variantField), ['yolo26m']);
  assert.equal(p.variantField.querySelector('.tr-pick-hint').textContent, 'Smaller sizes learn faster.');
  assert.equal(inputs[2].closest('label').querySelector('.tr-pick-meta').textContent, '20.4 M parameters');
  done();
});

test('#4098: picking a size card calls onChange with sizeOnly true and the summary names kind, family, architecture and size', () => {
  const { p, calls, done } = mount({ family: 'ultralytics', model: 'yolo26m' });
  choose(p.variantField.querySelector('input[value="yolo26l"]'));
  assert.deepEqual(calls.map(([m, only]) => [m.id, only]), [['yolo26l', true]]);
  assert.equal(p.get().id, 'yolo26l');
  assert.deepEqual(checked(p.variantField), ['yolo26l']);
  assert.equal(p.summary.textContent, 'Detection›Ultralytics›YOLO26›l');
  assert.equal(p.summary.querySelectorAll('button.tr-crumb').length, 3, 'the family, architecture and size are buttons to their step');
  done();
});

test('#4098: another architecture card keeps the size name in the other generation and reports sizeOnly false', () => {
  const { p, calls, done } = mount({ family: 'ultralytics', model: 'yolo26m' });
  choose(p.archField.querySelector('input[value="YOLO11"]'));
  assert.deepEqual(calls.map(([m, only]) => [m.id, only]), [['yolo11m', false]]);
  assert.deepEqual(checked(p.archField), ['YOLO11']);
  done();
});

test('#4098: a crumb of the summary takes the focus to the checked card of its step', () => {
  const { p, done } = mount({ family: 'ultralytics', model: 'yolo26m' });
  const [, , size] = p.summary.querySelectorAll('button.tr-crumb');
  size.click();
  assert.equal(document.activeElement, p.variantField.querySelector('input[value="yolo26m"]'));
  done();
});

test('#4098: an architecture with one size says it instead of offering a choice; an experimental one says so', () => {
  const { p, done } = mount({ family: 'torchvision', model: 'retinanet' });
  assert.equal(p.variantField.querySelector('input'), null);
  assert.equal(p.variantField.querySelector('.tr-variant-only').textContent, 'ResNet-50 FPN: the only size · 34 M parameters');
  const card = [...p.archField.querySelectorAll('label.tr-pick')].find((c) => c.textContent.includes('RetinaNet'));
  assert.equal(card.querySelector('.tr-pick-meta').textContent, '34 M parameters · BSD-3-Clause · Experimental');
  done();
});

test('#4098: a family whose license waits has its cards off', () => {
  const { p, done } = mount({ family: 'ultralytics', model: 'yolo26n', locked: (f) => f === 'ultralytics' });
  assert.ok([...p.archField.querySelectorAll('input'), ...p.variantField.querySelectorAll('input')].every((i) => i.disabled));
  p.setFamily('torchvision', CATALOGUE.find((m) => m.id === 'frcnn-r50'));
  assert.ok([...p.archField.querySelectorAll('input')].every((i) => !i.disabled));
  done();
});

test('#4098: two kinds of model in one family name the kind on each card, the cards of one kind together', () => {
  const seg = [
    mk('maskrcnn', 'torchvision', 'Mask R-CNN', 'ResNet-50 FPN', null, 'instance'),
    mk('fcn', 'torchvision', 'FCN', 'ResNet-50', null, 'semantic'),
    mk('deeplab50', 'torchvision', 'DeepLabV3', 'ResNet-50', null, 'semantic'),
  ];
  const p = modelPicker({ models: seg, family: 'torchvision', model: 'maskrcnn', onChange: () => {} });
  assert.deepEqual([...p.archField.querySelectorAll('.tr-pick-meta')].map((m) => m.textContent), ['Instance · BSD-3-Clause · Tested', 'Semantic · BSD-3-Clause · Tested', 'Semantic · BSD-3-Clause · Tested']);
  const plain = modelPicker({ models: CATALOGUE, family: 'ultralytics', model: 'yolo26n', onChange: () => {} });
  assert.ok(![...plain.archField.querySelectorAll('.tr-pick-meta')].some((m) => m.textContent.includes('Detection')));
});

test('#4098: setSuggested moves an untouched picker to the suggested size and marks it; a touched one stays', () => {
  const { p, calls, done } = mount({ family: 'ultralytics', model: 'yolo26n' });
  p.setSuggested('s', false);
  assert.equal(calls.length, 0);
  p.setSuggested('s', true);
  assert.deepEqual(calls.map(([m, only]) => [m.id, only]), [['yolo26s', true]]);
  assert.match(p.variantField.querySelector('input[value="yolo26s"]').closest('label').textContent, /Suggested/);
  p.setSuggested('q', true);
  assert.equal(p.get().id, 'yolo26s');
  done();
});

test('#3554 #4098: the cards of the recommended model are marked and the summary says why; another model makes no claim', () => {
  const { p, done } = mount({ family: 'ultralytics', model: 'yolo26n', recommended: 'yolo26n' });
  const marked = [...p.archField.querySelectorAll('label.tr-pick')].filter((c) => c.querySelector('.tr-pick-badge'));
  assert.deepEqual(marked.map((c) => c.querySelector('input').value), ['YOLO26']);
  assert.equal(p.variantField.querySelector('input[value="yolo26n"]').closest('label').querySelector('.tr-pick-badge').textContent, 'Recommended');
  assert.match(p.summary.textContent, /Recommended to start\./);
  p.setFamily('ultralytics', CATALOGUE.find((m) => m.id === 'yolo11n'));
  assert.doesNotMatch(p.summary.textContent, /Recommended to start/);
  assert.match(p.summary.title, /yolo11n/);
  done();
});

test('#4098: paramsRange says one number for alike sizes and nothing without sizes; paramsText says one model', () => {
  assert.equal(paramsRange([{ params_m: 3 }, { params_m: 3 }]), '3 M parameters');
  assert.equal(paramsRange([{ params_m: null }]), '');
  assert.equal(paramsText({ params_m: 2.54 }), '2.5 M parameters');
  assert.equal(paramsText({ params_m: null }), '');
});

test('#4099: licenceParts gives the code license, then the weights one when it differs; nothing the catalog does not know', () => {
  assert.deepEqual(licenceParts({ licence: { code: 'AGPL-3.0', weights: 'AGPL-3.0' } }), ['AGPL-3.0']);
  assert.deepEqual(licenceParts({ licence: { code: 'Apache-2.0', weights: 'other' } }), ['Apache-2.0', 'weights other license']);
  assert.deepEqual(licenceParts({ licence: { code: 'MIT', weights: null } }), ['MIT']);
  assert.deepEqual(licenceParts({}), []);
});

test('#4099: maturityText says Experimental only when every network is, Tested otherwise', () => {
  assert.equal(maturityText([{ experimental: true }, { experimental: true }]), 'Experimental');
  assert.equal(maturityText([{ experimental: true }, { experimental: false }]), 'Tested');
});

test('#4104: a size card says the MB of its weights on a second line, after its parameters', () => {
  assert.equal(weightsText({ file_mb: 98.6 }), '99 MB of weights');
  assert.equal(weightsText({}), '', 'an unknown size says nothing');
  const at = CATALOGUE.findIndex((m) => m.id === 'yolo26m');
  const saved = CATALOGUE[at];
  CATALOGUE[at] = { ...saved, file_mb: 38.6 };
  const { p, done } = mount({ family: 'ultralytics', model: 'yolo26m' });
  const card = p.variantField.querySelector('input[value="yolo26m"]').closest('label');
  assert.deepEqual([...card.querySelectorAll('.tr-pick-meta')].map((n) => n.textContent), ['20.4 M parameters', '39 MB of weights']);
  CATALOGUE[at] = saved;
  done();
});
