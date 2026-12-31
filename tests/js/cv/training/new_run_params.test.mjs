import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { readParam, fieldText, augEntries, carryValues, drawDefaults, drawParams, relocalize, syncAug, valueText, regressionWarning } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_params.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const state = (mode, vals = {}, sel = {}) => ({ st: { mode, vals, sel, aug: {} } });
const int = { name: 'epochs', kind: 'int', min: 1, max: 100, default: 10 };

test('readParam: a switch reads as one boolean, a choice as its first value (every value in a grid)', () => {
  assert.deepEqual(readParam(state('single', { ema: true }), { name: 'ema', kind: 'bool' }), { list: [true] });
  const choice = { name: 'optimizer', kind: 'choice', choices: ['sgd', 'adam'] };
  assert.deepEqual(readParam(state('single', {}, { optimizer: ['adam', 'sgd'] }), choice), { list: ['adam'] });
  assert.deepEqual(readParam(state('grid', {}, { optimizer: ['adam', 'sgd'] }), choice), { list: ['adam', 'sgd'] });
  assert.equal(readParam(state('grid', {}, { optimizer: [] }), choice).error, en['tr.err_required']);
});

test('readParam: numbers are checked like the server checks them', () => {
  const read = (text, spec = int, mode = 'single') => readParam(state(mode, { [spec.name]: text }), spec);
  assert.deepEqual(read('20'), { list: [20] });
  assert.equal(read('').error, en['tr.err_required']);
  assert.match(read('abc').error, /abc/);
  assert.match(read('2.5').error, /2\.5/);
  assert.equal(read('0').error, en['tr.err_range'].replace('{min}', '1').replace('{max}', '100'));
  assert.match(read('30', { ...int, multiple: 32 }).error, /32/);
  assert.deepEqual(read('10, 20', int, 'grid'), { list: [10, 20] });
  assert.equal(read('10, 10', int, 'grid').error, en['tr.err_dup']);
});

test('fieldText and valueText: a grid field writes the decimal sign of the language; a switch shows a tick', () => {
  assert.equal(fieldText('0.5', true), '0.5');
  assert.equal(fieldText('0.5', false), '0.5');
  assert.equal(fieldText(null, true), '');
  assert.equal(valueText({ kind: 'bool' }, true), '✓');
  assert.equal(valueText({ kind: 'bool' }, false), '✗');
  assert.equal(valueText({ kind: 'float' }, 0.0001), '0.0001');
});

test('augEntries: the techniques chosen, with a copy of their settings, in the order of the catalogue', () => {
  const fm = { ...state('single'), augKind: () => ({ techniques: [{ name: 'flip' }, { name: 'blur' }, { name: 'crop' }] }) };
  fm.st.aug = { crop: { scale: 0.5 }, flip: {} };
  const entries = augEntries(fm);
  assert.deepEqual(entries.map((e) => e.name), ['flip', 'crop']);
  entries[1].params.scale = 9;
  assert.equal(fm.st.aug.crop.scale, 0.5);
});

test('carryValues: the first draw sets the defaults; another model keeps what was edited and says what changed', () => {
  const lr = { name: 'lr', kind: 'float', min: 0, max: 1, default: 0.01 };
  const first = { params: [int, lr] };
  const fm = { ...state('single'), modelNow: () => first };
  assert.deepEqual([...carryValues(fm, null)], []);
  assert.deepEqual(fm.st.vals, { epochs: '10', lr: '0.01' });
  fm.st.vals.epochs = '30';
  fm.modelNow = () => ({ params: [int, { name: 'wd', kind: 'float', min: 0, max: 1, default: 0.1 }] });
  const notes = carryValues(fm, first);
  assert.equal(fm.st.vals.epochs, '30');
  assert.equal(fm.st.vals.wd, '0.1');
  assert.ok(notes.length >= 2, 'a new setting and a gone one are said');
});

test('readParam: a number field of a random search reads a list, or a range of a minimum and a maximum (#968)', () => {
  const lr = { name: 'lr', kind: 'float', min: 0, max: 1, default: 0.01 };
  const read = (text, scale) => readParam({ st: { mode: 'random', vals: { lr: text }, sel: {}, scale: { lr: scale } } }, lr);
  assert.deepEqual(read('0.1, 0.2, 0.3', 'list'), { list: [0.1, 0.2, 0.3] });
  assert.deepEqual(read('0.0001, 0.1', 'log'), { list: [0.0001, 0.1], range: 'log' });
  assert.deepEqual(read('0, 0.5', 'linear'), { list: [0, 0.5], range: 'linear' });
  assert.equal(read('0.1, 0.2, 0.3', 'linear').error, en['tr.err_range_two']);
  assert.equal(read('0.2, 0.1', 'linear').error, en['tr.err_range_order']);
  assert.equal(read('0, 0.1', 'log').error, en['tr.err_range_log']);
  assert.deepEqual(readParam({ st: { mode: 'grid', vals: { lr: '0.1, 0.2' }, sel: {}, scale: { lr: 'log' } } }, lr), { list: [0.1, 0.2] });   // a grid has no ranges
});

test('#2015: the lists typed in the fields of a grid take the decimal sign and the separator of the new language', () => {
  const grid = { st: { mode: 'grid', vals: { lr: '0,01; 0,001', epochs: '10; 20', name: 'x, y', ema: true } } };
  setMessages(en, 'en');
  relocalize(grid, 'pt-BR');
  assert.deepEqual(grid.st.vals, { lr: '0.01, 0.001', epochs: '10, 20', name: 'x, y', ema: true });   // a text that is not a list of numbers stays
  const back = { st: { mode: 'grid', vals: { lr: '0.01, 0.001' } } };
  setMessages({ ...en, 'x': 'x' }, 'pt-BR');
  relocalize(back, 'en');
  assert.equal(back.st.vals.lr, '0,01; 0,001');
  const single = { st: { mode: 'single', vals: { lr: '0.001' } } };
  relocalize(single, 'en');
  assert.equal(single.st.vals.lr, '0.001');   // a plain value is written by the language when the field is drawn
  setMessages(en, 'en');
});

test('#546, #653: in Portuguese a grid reads the decimal comma, the hint names the right separator, and numbers show the comma', async () => {
  const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
  const { plain } = await import('../../../../src/activelabel/web/static/js/cv/training/run_format.js');
  const spec = { name: 'lr', kind: 'float', min: 0, max: 1, default: 0.01 };
  setMessages(pt, 'pt-BR');
  try {
    const read = (text) => readParam(state('grid', { lr: text }), spec);
    assert.deepEqual(read('0,01; 0,001'), { list: [0.01, 0.001] }, 'the list is separated by a semicolon, the decimal sign is the comma');
    assert.equal(read('0,1,0,2').error, pt['tr.err_list_sep'].replace('{v}', '0,1,0,2').replace('{example}', '0,1; 0,2'), 'several values with no list separator: the hint names it');
    assert.equal(plain(0.0001), '0,0001', 'a hyperparameter is shown exactly, with the decimal sign of the language');
    assert.match(pt['tr.mode_grid_help'], /ponto e vírgula/);
  } finally { setMessages(en, 'en'); }
});

test('#2160: a decimal typed in one field follows the language, and a plain stored value is read as a plain number', () => {
  const lr = { name: 'lr', kind: 'float', min: 0, max: 1, default: 0.01 };
  setMessages(en, 'en');
  assert.deepEqual(readParam(state('single', { lr: '0.005' }), lr), { list: [0.005] });
  assert.match(readParam(state('single', { lr: '0,005' }), lr).error, /0,005/);   // English has no decimal comma
  const typed = { st: { mode: 'single', vals: { lr: '0,005', epochs: '20' } } };
  relocalize(typed, 'pt-BR');   // the language went from Portuguese to English
  assert.deepEqual(typed.st.vals, { lr: '0.005', epochs: '20' });
  assert.equal(fieldText('0.005', true), '0.005');
});

/** The state of a dialog whose model offers a crop (a decimal setting) and a blur (a whole number), both chosen. */
function augState() {
  const crop = { name: 'random_resized_crop', help: '', conflicts: [], params: [{ name: 'scale_min', kind: 'float', min: 0.05, max: 1, default: 0.8 }] };
  const blur = { name: 'blur', help: '', conflicts: [], params: [{ name: 'kernel', kind: 'int', min: 3, max: 15, default: 3 }] };
  const augBox = document.createElement('fieldset');
  document.body.append(augBox);
  return {
    augBox,
    st: { mode: 'single', vals: {}, sel: { augmentation: ['custom'] }, aug: { random_resized_crop: { scale_min: 0.8 }, blur: { kernel: 3 } }, augBad: new Set(), augRange: {} },
    augKind: () => ({ techniques: [crop, blur] }), augLevels: () => ['custom'], projectPairs: () => null, onChange: () => {},
    modelNow: () => ({ id: 'resnet18', family: 'torchvision' }), cat: { models: [] }, env: { projectId: 1 },
  };
}

test('#2295: a decimal setting of a technique writes and reads the decimal sign of the language, as the learning rate', () => {
  const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
  setMessages(pt, 'pt-BR');
  try {
    const s = augState();
    syncAug(s);
    const crop = /** @type {HTMLInputElement} */ (s.augBox.querySelector('#tr-aug-random_resized_crop-scale_min'));
    assert.equal(crop.type, 'text');
    assert.equal(crop.value, '0,8');
    crop.value = '0,6';
    crop.dispatchEvent(new Event('input'));
    assert.equal(s.st.aug.random_resized_crop.scale_min, 0.6);
    crop.value = '2';
    crop.dispatchEvent(new Event('input'));
    assert.equal(crop.getAttribute('aria-invalid'), 'true', 'out of its range');
    const kernel = /** @type {HTMLInputElement} */ (s.augBox.querySelector('#tr-aug-blur-kernel'));
    assert.equal(kernel.type, 'number', 'a whole number keeps the number field');
  } finally { setMessages(en, 'en'); document.body.replaceChildren(); }
});

test('#2846: in a regression project each technique says what it changes in the targets, with a warning when chosen', () => {
  const tech = (name) => ({ name, help: '', conflicts: [], params: [] });
  const s = {
    ...augState(), env: { projectId: 1, ctx: { project: { task: 'regression' } } },
    augKind: () => ({ techniques: [tech('hflip'), tech('color_jitter'), tech('blur')] }),
  };
  s.st.aug = {};
  syncAug(s);
  assert.equal(s.augBox.querySelector('#tr-aug-reg-warn'), null, 'nothing chosen, nothing to warn');
  assert.match(s.augBox.querySelector('#tr-aug-hflip-hint').textContent, /position and direction/);
  assert.match(s.augBox.querySelector('#tr-aug-color_jitter-hint').textContent, /brightness, contrast and color/);
  const flip = /** @type {HTMLInputElement} */ (s.augBox.querySelector('#tr-aug-hflip'));
  flip.checked = true;
  flip.dispatchEvent(new Event('change'));
  const warn = s.augBox.querySelector('#tr-aug-reg-warn');
  assert.equal(warn.textContent, en['tr.aug_reg_warn'].replace('{list}', `${en['tr.aug.hflip']} (${en['tr.aug_reg.mirror']})`));
  assert.equal(s.st.augLevel, 'custom');
  assert.equal(regressionWarning({ ...s, env: { ctx: { project: { task: 'classification' } } } }), '', 'only regression warns');
  document.body.replaceChildren();
});

test('#4100: the basic settings are drawn in view and the others under More options; a changed one says its default', () => {
  const specs = [int, { name: 'batch_size', kind: 'int', min: 1, max: 512, default: 8 }, { name: 'optimizer', kind: 'choice', choices: ['sgd', 'adamw'], default: 'adamw' },
    { name: 'mosaic', kind: 'bool', default: true, group: 'model' }];
  const s = {
    st: { mode: 'single', start: 'transfer', vals: { epochs: '10', batch_size: '16', mosaic: true }, sel: { optimizer: ['adamw'] }, aug: {}, augBad: new Set() },
    modelNow: () => ({ params: specs }), paramsBox: document.createElement('div'), moreInner: document.createElement('div'),
    moreBox: document.createElement('details'), augBox: document.createElement('fieldset'), restoreBtn: document.createElement('button'),
    errEls: {}, defaultEls: {}, augLevels: () => [], augKind: () => ({ techniques: [], presets: {} }), onChange: () => {},
  };
  s.moreBox.append(s.moreInner);
  document.body.replaceChildren(s.paramsBox, s.moreBox);
  drawParams(s);
  assert.deepEqual([...s.paramsBox.querySelectorAll('[id^="tr-p-"]:not(p)')].map((n) => n.id), ['tr-p-epochs', 'tr-p-batch_size']);
  assert.deepEqual([...s.moreInner.querySelectorAll('[id^="tr-p-"]:not(p)')].map((n) => n.id), ['tr-p-optimizer', 'tr-p-mosaic'], 'the common ones first, then the model\'s own');
  drawDefaults(s);
  assert.equal(s.defaultEls.batch_size.textContent, 'Default: 8');
  assert.equal(s.defaultEls.batch_size.hidden, false);
  assert.ok(s.defaultEls.epochs.hidden);
  assert.equal(s.restoreBtn.hidden, false);
  assert.equal(s.moreBox.open, false, 'nothing differs under More options');
  s.st.sel.optimizer = ['sgd'];
  drawDefaults(s);
  assert.equal(s.moreBox.open, true, 'a setting that differs under More options keeps it open');
  document.body.replaceChildren();
});
