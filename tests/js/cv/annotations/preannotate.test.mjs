import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle as drain, until, wait, pause } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;   // jsdom may lack the modal methods of <dialog>: the smallest stand-ins
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { LANGUAGE_EVENT } = await import('../../../../src/activelabel/web/static/js/shell/language.js');
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { modelOptionText, preannotateBlock, promptProblem, splitPrompts, textKey } = await import('../../../../src/activelabel/web/static/js/cv/annotations/preannotate.js');

/** The tab draws again after a change once the event is over (a zero-delay timer, #1809): `drain` alone can end before it. */
const settle = async () => { await drain(); await pause(5); };

setMessages({ 'pre.none_supported': 'No model can pre-annotate this project yet' }, 'en');

/** Runs fn with the API answering `body`; returns the URLs asked. */
async function withApi(body, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return asked;
}

test('the tab reads the pre-annotations of the project and says when no model fits', async () => {
  let changed = 0;
  const pre = preannotateBlock({ projectId: 4 }, { changed: () => { changed += 1; }, reviewCvat: () => {}, reviewFiftyone: () => {} });
  const asked = await withApi({ models: [{ number: 1, supported: false }], runs: [] }, () => pre.load());
  assert.deepEqual(asked.sort(), ['/api/projects/4/preannotations', '/api/training/environment']);  // the devices are read once
  assert.match(pre.node.textContent, /No model can pre-annotate this project yet/);
  assert.equal(changed, 0);
  assert.equal(typeof pre.choose, 'function');
});

test('#712: a regression project pre-annotates values: targets, no confidence, review in Images', async () => {
  setMessages({
    'pre.form_intro_values': 'Suggests values', 'pre.classes_title_values': 'Targets of the model', 'pre.scope_unlabeled_values': 'Without values',
    'pre.pending_values_one': '{n} image with values by {models}', 'pre.pending_values_other': '{n} images with values by {models}',
    'pre.review_images': 'Review suggested values in Images', 'pre.accept': 'Accept', 'pre.reject': 'Reject', 'pre.review_cvat': 'Review in CVAT',
    'pre.result_values': 'Images: {images}, values: {objects}', 'pre.set_default': 'default',
  }, 'en');
  assert.equal(textKey('pre.pending', true), 'pre.pending_values');
  assert.equal(textKey('pre.pending', false), 'pre.pending');
  assert.equal(textKey('pre.model', true), 'pre.model');   // a text that says the same in both
  const model = { number: 2, supported: true, current: true, label: 'ResNet-18', task_kind: 'regression', options: [], classes: [{ name: 'age', in_project: true }, { name: 'h', in_project: true }] };
  const task = { id: 1, name: 'T1', images: 3, unlabeled: 1, unreviewed: 2, models: ['m2'] };
  const run = { number: 1, model: 2, model_label: 'ResNet-18', task: 1, task_name: 'T1', scope: 'unlabeled', status: 'done', threshold: null, options: {}, counts: { images: 2, objects: 4 } };
  const reviewed = [];
  const pre = preannotateBlock({ projectId: 4, ctx: { project: { task: 'regression', capabilities: CAPABILITIES.regression } } }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {}, reviewImages: (id) => reviewed.push(id) });
  document.body.appendChild(pre.node);
  await withApi({ models: [model], tasks: [task], runs: [run] }, () => pre.load());
  const text = pre.node.textContent;
  assert.match(text, /Suggests values/);
  assert.match(text, /Targets of the model/);
  assert.match(text, /2 images with values by m2/);
  assert.match(text, /Images: 2, values: 4/);
  assert.equal(pre.node.querySelector('#pre-opt-confidence'), null);   // no confidence for a value
  assert.doesNotMatch(text, /Review in CVAT/);
  const button = [...pre.node.querySelectorAll('button')].find((x) => x.textContent === 'Review suggested values in Images');
  button.click();
  assert.deepEqual(reviewed, [1]);
  assert.ok([...pre.node.querySelectorAll('button')].some((x) => x.textContent === 'Reject'));
  pre.node.remove();
});

test('the confidence field counts its steps from a multiple of the step, and "no class" is said once (#663)', async () => {
  setMessages({ 'error.no_class_selected': 'Choose at least one class', 'pre.classes_none_btn': 'None' }, 'en');
  const model = {
    number: 1, supported: true, current: true, label: 'Faster R-CNN', kind: 'detection',
    options: [{ name: 'confidence', type: 'float', default: 0.25, min: 0.001, max: 0.999, step: 0.01, level: 'basic' }],
    classes: [{ name: 'cat', in_project: true }, { name: 'dog', in_project: true }],
  };
  const pre = preannotateBlock({ projectId: 5 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  await withApi({ models: [model], runs: [] }, () => pre.load());
  const confidence = pre.node.querySelector('#pre-opt-confidence');
  assert.equal(confidence.getAttribute('min'), '0');   // 0.25 and 0.7 are whole steps from 0, not from 0.001
  const none = [...pre.node.querySelectorAll('button')].find((b) => b.textContent === 'None');
  none.click();
  await settle();
  const said = [...pre.node.querySelectorAll('.pre-note')].filter((p) => p.textContent.includes('Choose at least one class'));
  assert.equal(said.length, 1);
  assert.equal(said[0].id, 'pre-set-problem');   // the disabled Start button points to it
  pre.node.remove();
});

test('the model list is short and the result of the chosen model is said under it (#338)', async () => {
  setMessages({ 'md.current': 'Current', 'pre.model_result': 'Result of this model: {metric} {value}', 'tr.metric.map50_95': 'mAP50-95' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'Faster R-CNN MobileNetV3 FPN', kind: 'detection', metric: 'map50_95', value: 0.357, options: [], classes: [] };
  assert.equal(modelOptionText(model), 'm1 (Current) · Faster R-CNN MobileNetV3 FPN');
  assert.equal(modelOptionText({ number: 2, label: 'YOLO26 m' }), 'm2 · YOLO26 m');
  const pre = preannotateBlock({ projectId: 5 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  await withApi({ models: [model], runs: [] }, () => pre.load());
  assert.equal(pre.node.querySelector('#pre-model option').textContent, 'm1 (Current) · Faster R-CNN MobileNetV3 FPN');
  assert.equal(pre.node.querySelector('#pre-model-detail').textContent, 'Result of this model: mAP50-95 0.357');
  assert.match(pre.node.querySelector('#pre-model').getAttribute('aria-describedby'), /pre-model-detail/);
  pre.node.remove();
});

test('#2489: a model with a poor validation result says the warning, with its result, in place of the plain result', async () => {
  setMessages({ 'md.current': 'Current', 'pre.model_result': 'Result of this model: {metric} {value}', 'tr.metric.map50_95': 'mAP50-95', 'quality.weak': 'Low validation result ({metric} {value})' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'YOLO26n', kind: 'detection', metric: 'map50_95', value: 0.12, options: [], classes: [] };
  const pre = preannotateBlock({ projectId: 5 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  await withApi({ models: [model], runs: [] }, () => pre.load());
  assert.equal(pre.node.querySelector('#pre-model-detail'), null, 'the result is said once');
  assert.equal(pre.node.querySelector('#pre-model-quality').textContent, 'Low validation result (mAP50-95 0.120)');
  assert.match(pre.node.querySelector('#pre-model').getAttribute('aria-describedby'), /pre-model-quality/);
  pre.node.remove();
});

test('#342: without a saved model the empty state offers Models only when the catalogue has public models for the project', async () => {
  setMessages({ 'pre.no_models': 'Save a model or add a public one', 'pre.no_models_train': 'Train a model and save it', 'pre.go_models': 'Go to Models', 'md.go_training': 'Go to Training' }, 'en');
  for (const [catalogue, text, link] of [[[], 'Train a model and save it', '#training'], [[{ id: 'p1' }], 'Save a model or add a public one', '#models']]) {
    const real = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const body = String(url).endsWith('/models/public-catalog') ? { models: catalogue } : { models: [], runs: [] };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    try {
      const pre = preannotateBlock({ projectId: 6 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
      await pre.load();
      await wait();
      assert.equal(pre.node.querySelector('p').textContent, text);
      assert.equal(pre.node.querySelector('a').getAttribute('href'), link);
    } finally {
      globalThis.fetch = real;
    }
  }
});

test('#325: test-time augmentation is a checkbox of the settings, off by default, sent only when ticked', async () => {
  setMessages({ 'pre.opt.tta': 'Test-time augmentation (TTA)', 'pre.opt_hint.tta': 'About twice as long.', 'pre.opt_default': 'Default: {v}', 'pre.no': 'no', 'pre.yes': 'yes' }, 'en');
  const model = {
    number: 1, supported: true, current: true, label: 'Faster R-CNN', task_kind: 'detection',
    options: [
      { name: 'confidence', type: 'float', default: 0.25, min: 0.001, max: 0.999, step: 0.01, level: 'basic' },
      { name: 'tta', type: 'bool', default: false, min: null, max: null, step: null, level: 'basic' },
    ],
    classes: [{ name: 'cat', in_project: true }],
  };
  const tasks = [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }];
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST' && !url.endsWith('/check')) sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: [model], tasks, runs: [] }) };
  };
  const pre = preannotateBlock({ projectId: 5 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    const box = pre.node.querySelector('#pre-opt-tta');
    assert.equal(box.type, 'checkbox');
    assert.equal(box.checked, false);
    assert.match(pre.node.querySelector(`#${box.getAttribute('aria-describedby')}`).textContent, /About twice as long\. Default: no/);
    pre.node.querySelector('#pre-start').click();
    await until(() => sent.length > 0, { message: 'the run is sent' });
    assert.deepEqual(sent[0].options, {});   // the default is the server's: nothing sent
    pre.node.querySelector('#pre-opt-tta').click();
    await settle();
    assert.equal(pre.node.querySelector('#pre-opt-tta').checked, true);
    pre.node.querySelector('#pre-start').click();
    await until(() => sent.length > 1, { message: 'the run is sent' });
    assert.deepEqual(sent[1].options, { tta: true });
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#331: the tiles of a detector are settings of the form, their default the training\'s when it had tiles', async () => {
  setMessages({
    'pre.opt.tile_size': 'Tiles (px)', 'pre.opt_hint.tile_size': 'For large images.', 'pre.opt.tile_full_image': 'Also the whole image',
    'pre.opt_default': 'Default {v}.', 'pre.opt_trained': 'The model was trained on these tiles: {v}.', 'pre.no': 'no', 'pre.yes': 'yes',
  }, 'en');
  const model = {
    number: 1, supported: true, current: true, label: 'Faster R-CNN', task_kind: 'detection',
    options: [
      { name: 'confidence', type: 'float', default: 0.25, min: 0.001, max: 0.999, step: 0.01, level: 'basic' },
      { name: 'tile_size', type: 'int', default: 512, min: 0, max: 4096, step: 32, level: 'basic', trained: true },
      { name: 'tile_full_image', type: 'bool', default: true, min: null, max: null, step: null, level: 'advanced' },
    ],
    classes: [{ name: 'cat', in_project: true }],
  };
  const tasks = [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }];
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST' && !url.endsWith('/check')) sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: [model], tasks, runs: [] }) };
  };
  const pre = preannotateBlock({ projectId: 7 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    const size = pre.node.querySelector('#pre-opt-tile_size');
    assert.equal(size.type, 'number');
    assert.equal(size.value, '512');
    assert.equal(size.step, '32');
    assert.match(pre.node.querySelector(`#${size.getAttribute('aria-describedby')}`).textContent, /For large images\. The model was trained on these tiles: 512\./);
    const whole = pre.node.querySelector('#pre-opt-tile_full_image');
    assert.equal(whole.checked, true);
    assert.equal(whole.closest('details').open, false, 'an advanced setting stays under "more settings"');
    pre.node.querySelector('#pre-start').click();
    await until(() => sent.length > 0, { message: 'the run is sent' });
    assert.deepEqual(sent[0].options, {});   // the training's tiles are the server's default: nothing sent
    const field = pre.node.querySelector('#pre-opt-tile_size');
    field.value = '0';
    field.dispatchEvent(new window.Event('change'));
    await settle();
    pre.node.querySelector('#pre-start').click();
    await until(() => sent.length > 1, { message: 'the run is sent' });
    assert.deepEqual(sent[1].options, { tile_size: 0 });   // turned off for this run
    const off = pre.node.querySelector('#pre-opt-tile_size');
    off.value = '100.5';
    off.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(pre.node.querySelector('#pre-opt-tile_size').getAttribute('aria-invalid'), 'true');
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#625: an open-vocabulary model says it looks for the chosen classes by name', async () => {
  setMessages({ 'pre.model_open_vocab': 'Looks for each chosen class by its name' }, 'en');
  const classes = [{ name: 'cat', in_project: true }, { name: 'traffic light', in_project: true }];
  const model = { number: 3, supported: true, public: true, open_vocabulary: true, label: 'OWLv2 B/16 (open vocabulary)', task_kind: 'detection', options: [], classes };
  const pre = preannotateBlock({ projectId: 6 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  await withApi({ models: [model], runs: [] }, () => pre.load());
  assert.equal(pre.node.querySelector('#pre-model-open').textContent, 'Looks for each chosen class by its name');
  assert.match(pre.node.querySelector('#pre-model').getAttribute('aria-describedby'), /pre-model-open/);
  pre.node.remove();
});

test('#625: the texts of a class split by commas or lines, and their problems', () => {
  assert.deepEqual(splitPrompts(' a traffic light on a pole ,\ntraffic signal\n, traffic signal'), ['a traffic light on a pole', 'traffic signal']);
  assert.equal(promptProblem(' , \n'), 'pre.prompt_empty');
  assert.equal(promptProblem('x'.repeat(201)), 'pre.prompt_long');
  assert.equal(promptProblem(Array.from({ length: 11 }, (_, i) => `cat ${i}`).join(',')), 'pre.prompt_many');
  assert.equal(promptProblem('x'.repeat(200)), null);
});

test('#625: an open-vocabulary model has a search text per chosen class, sent with the run and kept for the next', async () => {
  setMessages({
    'pre.prompts_title': 'Search text of each class', 'pre.prompt_reset': 'Use the name', 'pre.prompt_empty': 'Write at least one text',
    'pre.set_prompts_one': '{n} class with its own search text', 'pre.set_prompts_other': '{n} classes with their own search texts',
  }, 'en');
  const classes = [{ name: 'cat', in_project: true }, { name: 'traffic light', in_project: true }];
  const model = { number: 3, supported: true, public: true, open_vocabulary: true, label: 'OWLv2', task_kind: 'detection', options: [], classes, prompts: { cat: ['a cat', 'kitten'] } };
  const tasks = [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }];
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST' && !url.endsWith('/check')) sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: [model], tasks, runs: [] }) };
  };
  const pre = preannotateBlock({ projectId: 8 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    const [cat, light] = pre.node.querySelectorAll('.pre-prompts textarea');
    assert.equal(cat.value, 'a cat, kitten');   // saved by the last run of this model
    assert.equal(light.value, 'traffic light');   // the class name by default
    assert.match(pre.node.querySelector('.pre-settings summary').textContent, /1 class with its own search text/);
    light.value = 'a traffic light on a pole';
    light.dispatchEvent(new window.Event('change'));
    await until(() => pre.node.querySelectorAll('.pre-prompts textarea')[1] !== light, { message: 'the form is drawn again' });
    pre.node.querySelector('#pre-start').click();
    await until(() => sent.length > 0, { message: 'the run is sent' });
    assert.deepEqual(sent[0].prompts, { cat: 'a cat, kitten', 'traffic light': 'a traffic light on a pole' });
    const empty = pre.node.querySelectorAll('.pre-prompts textarea')[1];
    empty.value = ' , ';
    empty.dispatchEvent(new window.Event('change'));
    await until(() => pre.node.querySelectorAll('.pre-prompts textarea')[1] !== empty, { message: 'the form is drawn again' });
    const field = pre.node.querySelectorAll('.pre-prompts textarea')[1];
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    assert.equal(pre.node.querySelector(`#${field.getAttribute('aria-describedby')}`).textContent, 'Write at least one text');
    assert.equal(pre.node.querySelector('#pre-start').disabled, true);
    [...pre.node.querySelectorAll('.pre-prompts .pre-reset')].find((b) => b.closest('.field').contains(field)).click();
    await until(() => pre.node.querySelectorAll('.pre-prompts textarea')[1].value === 'traffic light', { message: 'the text is back to the class name' });
    assert.equal(pre.node.querySelector('#pre-start').disabled, false);
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#1637: "queued" is said while the run waits and is gone once it is not running any more', async () => {
  setMessages({ 'pre.started': 'Pre-annotation queued.' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'Faster R-CNN', task_kind: 'detection', options: [], classes: [{ name: 'cat', in_project: true }] };
  const tasks = [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }];
  let runs = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST') runs = [{ number: 1, status: 'queued', model: 1, task: 1, scope: 'unlabeled' }];
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: [model], tasks, runs }) };
  };
  const pre = preannotateBlock({ projectId: 5 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    pre.node.querySelector('#pre-start').click();
    await settle();
    assert.equal(pre.node.querySelector('[aria-live="polite"]').textContent, 'Pre-annotation queued.');
    runs = [{ number: 1, status: 'done', model: 1, task: 1, scope: 'unlabeled', finished: '2026-12-18T10:00:00Z' }];
    await pre.load();
    assert.equal(pre.node.querySelector('[aria-live="polite"]').textContent, '');
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#1808: any type can reject its suggestions, and what waits for review stays without a model that pre-annotates', async () => {
  setMessages({
    'pre.reject': 'Reject', 'pre.accept': 'Accept', 'pre.review_title': 'To review', 'pre.history': 'History',
    'pre.pending_one': '{n} image by {models}', 'pre.pending_other': '{n} images by {models}', 'pre.go_models': 'Go to Models',
    'pre.result': 'Images: {images}, objects: {objects}', 'pre.result_replaced_one': '{n} earlier suggestion removed', 'pre.result_replaced_other': '{n} earlier suggestions removed',
    'pre.none_supported': 'No model can pre-annotate this project yet',
  }, 'en');
  const task = { id: 1, name: 'T1', images: 3, unlabeled: 1, unreviewed: 2, models: ['m3'] };
  const run = { number: 1, model: 3, model_label: 'SSD', task: 1, task_name: 'T1', scope: 'unreviewed', status: 'done', threshold: 0.3, options: {}, counts: { images: 2, objects: 5, replaced: 4 } };
  const model = { number: 3, supported: true, current: true, label: 'SSD', task_kind: 'detection', options: [], classes: [{ name: 'car', in_project: true }] };
  for (const [models, reviewable] of [[[model], true], [[{ ...model, supported: false }], false]]) {
    const pre = preannotateBlock({ projectId: 4, ctx: { project: { task: 'detection', capabilities: CAPABILITIES.detection } } }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
    document.body.appendChild(pre.node);
    await withApi({ models, tasks: [task], runs: [run] }, () => pre.load());
    const text = pre.node.textContent;
    assert.match(text, /2 images by m3/, `review shown (${reviewable})`);
    pre.node.querySelector('.pre-review-menu').click();   // Reject is the last item of the menu (#2281)
    assert.ok([...document.querySelectorAll('[role="menuitem"]')].some((x) => x.textContent === 'Reject'));
    assert.match(text, /4 earlier suggestions removed/);
    if (!reviewable) assert.equal(pre.node.querySelector('a[href="#models"]').textContent, 'Go to Models');
    pre.node.remove();
  }
});

test('#1810: while a run goes the tab asks only for the runs, and everything again once it ends', async () => {
  const model = { number: 1, supported: true, current: true, label: 'Faster R-CNN', task_kind: 'detection', options: [], classes: [{ name: 'cat', in_project: true }] };
  let runs = [{ number: 1, status: 'running', model: 1, task: 1, scope: 'unlabeled', done: 1, total: 3 }];
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = url.includes('runs_only=true') ? { runs, runs_total: 1 } : { models: [model], tasks: [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }], runs, runs_total: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const pre = preannotateBlock({ projectId: 6 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  try {
    await pre.load();
    await pre.load();
    runs = [{ ...runs[0], status: 'done', counts: { images: 3, objects: 3 } }];
    await pre.load();
    const own = asked.filter((u) => u.startsWith('/api/projects/6/') && !u.endsWith('/check'));
    assert.deepEqual(own, ['/api/projects/6/preannotations', '/api/projects/6/preannotations?runs_only=true', '/api/projects/6/preannotations?runs_only=true', '/api/projects/6/preannotations']);
    assert.match(pre.node.textContent, /T1/);   // the tasks read at the start are kept while only the runs are asked
  } finally {
    globalThis.fetch = real;
  }
});

test('#1809: a run that advances changes its line only, and the scope is not changed by itself when a run empties it', async () => {
  setMessages({ 'pre.progress_of': 'Progress of pre-annotation {n}', 'pre.running': 'Pre-annotating {done} of {total}', 'queue.cancel': 'Stop', 'pre.start_none': 'No images in this scope', 'pre.scope_unreviewed_short': 'Unreviewed' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'Faster R-CNN', task_kind: 'detection', options: [], classes: [{ name: 'cat', in_project: true }] };
  let task = { id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 };
  let runs = [{ number: 1, status: 'running', model: 1, task: 1, scope: 'unlabeled', done: 1, total: 3 }];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = url.includes('runs_only=true') ? { runs } : { models: [model], tasks: [task], runs };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const pre = preannotateBlock({ projectId: 7 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    const stop = [...pre.node.querySelectorAll('button')].find((b) => b.textContent === 'Stop');
    assert.match(pre.node.querySelector('.pre-live').textContent, /Pre-annotating 1 of 3/);
    runs = [{ ...runs[0], done: 2 }];
    await pre.load();
    assert.match(pre.node.querySelector('.pre-live').textContent, /Pre-annotating 2 of 3/);
    assert.ok(stop.isConnected, 'the Stop button is the same one, so the keyboard focus stays on it');
    assert.equal(pre.node.querySelector('progress').value, 67);
    assert.equal(pre.node.querySelector('progress').getAttribute('aria-label'), 'Progress of pre-annotation 1', '#3855: each bar has the number of its run');
    runs = [{ ...runs[0], status: 'done', counts: { images: 3, objects: 3 } }];
    task = { ...task, unlabeled: 0, unreviewed: 3 };
    await pre.load();
    assert.equal(pre.node.querySelector('#pre-scope-unlabeled').checked, true, 'the scope stays where the person left it');
    assert.equal(pre.node.querySelector('#pre-start').disabled, true);
    assert.match(pre.node.textContent, /No images in this scope/);
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#1809: the form is not drawn again while a button is pressed, only once it is let go', async () => {
  const model = { number: 1, supported: true, current: true, label: 'Faster R-CNN', task_kind: 'detection', options: [{ name: 'confidence', type: 'float', default: 0.25, min: 0.001, max: 0.999, step: 0.01, level: 'basic' }], classes: [{ name: 'cat', in_project: true }] };
  const pre = preannotateBlock({ projectId: 8 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await withApi({ models: [model], tasks: [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }], runs: [] }, () => pre.load());
    const start = pre.node.querySelector('#pre-start');
    start.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
    const field = pre.node.querySelector('#pre-opt-confidence');
    field.value = '0.4';
    field.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(pre.node.querySelector('#pre-start'), start, 'the button under the pointer is still there');
    window.dispatchEvent(new window.Event('pointerup'));
    await until(() => pre.node.querySelector('#pre-start') !== start, { message: 'the form is drawn again once the pointer is up' });
    assert.equal(pre.node.querySelector('#pre-opt-confidence').value, '0.4');
  } finally {
    pre.node.remove();
  }
});

test('#1811: the keypoint sentence is only in the test-time augmentation hint of keypoint models, and the device hint shows only when a GPU is there', async () => {
  setMessages({
    'pre.opt_hint.tta': 'Mirrors the image.', 'pre.opt_hint.tta_keypoints': 'Mirrors the image. Needs the left/right pairs.',
    'pre.device_help': 'Automatic takes the GPU.',
    'pre.classes_all': 'All', 'pre.classes_all_values': 'All targets', 'pre.classes_none_btn': 'None', 'pre.classes_none_btn_values': 'No target',
  }, 'en');
  const tta = { name: 'tta', type: 'bool', default: false, min: 0, max: 1, step: 1, level: 'basic' };
  const model = (kind) => ({ number: 1, supported: true, current: true, label: 'M', task_kind: kind, options: [tta], classes: [{ name: 'a', in_project: true }, { name: 'b', in_project: true }] });
  for (const [kind, project, hint, buttons] of [['keypoints', 'keypoints', /left\/right pairs/, 'All'], ['detection', 'detection', /^Mirrors the image\.\s/, 'All'], ['regression', 'regression', /^Mirrors the image\.\s/, 'All targets']]) {
    const pre = preannotateBlock({ projectId: 9, ctx: { project: { task: project, capabilities: CAPABILITIES[project] } } }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
    document.body.appendChild(pre.node);
    await withApi({ models: [model(kind)], tasks: [{ id: 1, name: 'T1', unlabeled: 1, unreviewed: 0 }], runs: [] }, () => pre.load());
    assert.match(pre.node.querySelector('#pre-opt-tta-hint').textContent, hint, kind);
    assert.ok([...pre.node.querySelectorAll('button')].some((b) => b.textContent === buttons), `${kind}: ${buttons}`);
    assert.equal(pre.node.querySelector('#pre-device-hint'), null);   // the answer holds only auto and cpu here: nothing to explain
    pre.node.remove();
  }
  const gpu = preannotateBlock({ projectId: 9 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(gpu.node);
  await withApi({ models: [model('detection')], tasks: [{ id: 1, name: 'T1', unlabeled: 1, unreviewed: 0 }], runs: [], devices: ['auto', 'cpu', 'cuda:0'] }, async () => { await gpu.load(); await settle(); });   // the environment answer lists a GPU
  assert.equal(gpu.node.querySelector('#pre-device-hint').textContent, 'Automatic takes the GPU.');
  gpu.node.remove();
});

test('#1807: "Accept as they are" asks, gives the keyboard to the confirming button, and posts the accept even when the tab is drawn again meanwhile', async () => {
  setMessages({ 'pre.accept': 'Accept as they are', 'pre.accept_title': 'Accept the pre-annotations of {task}?', 'pre.accept_text_one': '{n} image', 'pre.accept_text_other': '{n} images', 'pre.accepted_other': '{n} accepted', 'pre.reject': 'Reject', 'common.cancel': 'Cancel', 'common.close': 'Close', 'review.batch_note': 'Not trained on until checked.', 'review.batch_note_teaches': 'Trained on.' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'SSD', task_kind: 'detection', metric: 'map50_95', value: 0.6, options: [], classes: [{ name: 'cat', in_project: true }] };
  const task = { id: 7, name: 'T7', images: 3, unlabeled: 0, unreviewed: 3, models: ['m1'] };
  const answer = { models: [model], tasks: [task], runs: [], images: 3 };
  const posts = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === 'POST') posts.push([url, options.body]);
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  const pre = preannotateBlock({ projectId: 5 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    for (const how of ['keyboard', 'mouse']) {
      posts.length = 0;
      const open = [...pre.node.querySelectorAll('button')].find((b) => b.textContent.includes('Accept as they are'));
      if (how === 'mouse') open.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
      open.focus();
      open.click();   // Enter on a button is a click
      if (how === 'mouse') window.dispatchEvent(new window.Event('pointerup'));
      const dlg = document.querySelector('dialog[open]');
      assert.ok(dlg, `${how}: the question is open`);
      assert.equal(document.activeElement, dlg.querySelector('button[type="submit"]'), `${how}: the confirming button has the focus, so Enter answers it`);
      assert.match(dlg.textContent, /3 images Not trained on until checked\./, '#4072: the question says the batch does not teach until checked');
      await pre.load();   // the tab is asked again (every two seconds) while the question is open
      await settle();
      assert.equal(document.querySelector('dialog[open]'), dlg, `${how}: still open`);
      dlg.close('ok');   // Enter on the confirming button of a form dialog
      await settle();
      assert.equal(posts.length, 1, `${how}: one accept posted`);
      assert.match(posts[0][0], /\/api\/projects\/5\/preannotations\/accept$/);
      assert.deepEqual(JSON.parse(posts[0][1]), { task: 7 });
    }
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#4174: the question says what the review says of a batch, and the images whose class a person gave are said skipped', async () => {
  setMessages({ 'pre.accept': 'Accept as they are', 'pre.accept_title': 'Accept {task}?', 'pre.accept_text_other': '{n} images', 'pre.accepted_one': '{n} accepted', 'pre.accepted_other': '{n} accepted', 'common.cancel': 'Cancel',
    'review.batch_note': 'Not trained on until checked.', 'review.batch_note_teaches': 'The project lets a batch teach.', 'review.skipped_protected_other': '{n} images skipped: a person had already given them a class.' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'SSD', task_kind: 'detection', metric: 'map50_95', value: 0.6, options: [], classes: [{ name: 'cat', in_project: true }] };
  const answer = { models: [model], tasks: [{ id: 7, name: 'T7', images: 3, unlabeled: 0, unreviewed: 3, models: ['m1'] }], runs: [], images: 3 };
  const done = { images: 1, labels: 1, skipped: [{ id: 'a', problem: 'label_protected' }, { id: 'b', problem: 'label_protected' }], backup: 'x' };
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => ({ ok: true, status: 200, text: async () => JSON.stringify(options.method === 'POST' ? done : answer) });
  const toasts = document.body.appendChild(document.createElement('div'));
  toasts.id = 'toasts';
  const pre = preannotateBlock({ projectId: 5, ctx: { project: { task: 'detection', batch_teaches: false } } }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    [...pre.node.querySelectorAll('button')].find((b) => b.textContent.includes('Accept as they are')).click();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /3 images Not trained on until checked\./);
    dlg.close('ok');
    await settle();
    assert.match(toasts.textContent, /2 images skipped: a person had already given them a class\./);
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
    toasts.remove();
  }
});

test('#1809: a task waiting for review has "Review in the app", which opens the annotator\'s review of that task and comes back here', async () => {
  setMessages({ 'pre.review_app': 'Review in the app', 'pre.review_app_aria': 'Review {name} in the app', 'pre.accept': 'Accept', 'pre.reject': 'Reject', 'pre.pending_one': '{n} image by {models}', 'pre.pending_other': '{n} images by {models}' }, 'en');
  const model = { number: 3, supported: true, current: true, label: 'SSD', task_kind: 'detection', options: [], classes: [{ name: 'car', in_project: true }] };
  const task = { id: 4, name: 'T4', images: 3, unlabeled: 0, unreviewed: 2, models: ['m3'] };
  const pre = preannotateBlock({ projectId: 9, ctx: { project: { task: 'detection', capabilities: CAPABILITIES.detection } } }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await withApi({ models: [model], tasks: [task], runs: [] }, () => pre.load());
    const link = pre.node.querySelector('a.pre-review-app');
    assert.equal(link.getAttribute('href'), '/projects/9/annotate?task=4&mode=review&from=annotations%2Fpreannotate');
    assert.equal(link.getAttribute('aria-label'), 'Review T4 in the app');
  } finally {
    pre.node.remove();
  }
});

test('#1809: the "changed" badge follows the chosen model: its own defaults, kept for each model when switching', async () => {
  setMessages({ 'pre.set_changed': 'changed', 'pre.settings': 'Settings', 'pre.set_default': 'default', 'pre.threshold': 'Minimum confidence' }, 'en');
  const options = (def) => [{ name: 'confidence', type: 'float', default: def, min: 0.001, max: 0.999, step: 0.01, level: 'basic' }];
  const classes = [{ name: 'cat', in_project: true }];
  const models = [
    { number: 1, supported: true, current: true, label: 'A', options: options(0.61), classes },
    { number: 2, supported: true, label: 'B', options: options(0.25), classes },
  ];
  const pre = preannotateBlock({ projectId: 91 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  await withApi({ models, runs: [] }, () => pre.load());
  const badge = () => !!pre.node.querySelector('.pre-settings .pre-changed');
  const pick = async (number) => { const sel = pre.node.querySelector('#pre-model'); sel.value = String(number); sel.dispatchEvent(new window.Event('change')); await settle(); };
  assert.equal(badge(), false);
  const confidence = pre.node.querySelector('#pre-opt-confidence');
  confidence.value = '0.4';
  confidence.dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle();
  assert.equal(badge(), true);
  await pick(2);
  assert.equal(badge(), false);   // the other model keeps its own defaults
  assert.equal(pre.node.querySelector('#pre-opt-confidence').value, '0.25');
  await pick(1);
  assert.equal(badge(), true);    // and the first one still has its change
  assert.equal(pre.node.querySelector('#pre-opt-confidence').value, '0.4');
  localStorage?.removeItem?.('al-pre-settings');
  pre.node.remove();
});

test('#1809: a run can take one job of a task or every task, the counts follow the choice and the request says which', async () => {
  setMessages({ 'pre.all_tasks': 'All tasks', 'pre.job': 'Job', 'pre.job_whole': 'Every job', 'pre.job_range': 'Job {n} ({first}-{last})', 'pre.task_unlabeled_one': '{n} to do', 'pre.task_unlabeled_other': '{n} to do', 'pre.start_one': 'Pre-annotate {n}', 'pre.start_other': 'Pre-annotate {n}' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'M', task_kind: 'detection', options: [], classes: [{ name: 'cat', in_project: true }] };
  const tasks = [
    { id: 1, name: 'T1', unlabeled: 5, unreviewed: 1, jobs: [{ n: 1, first: 1, last: 3, images: 3, unlabeled: 1, unreviewed: 1 }, { n: 2, first: 4, last: 6, images: 3, unlabeled: 4, unreviewed: 0 }] },
    { id: 2, name: 'T2', unlabeled: 2, unreviewed: 0 },
  ];
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST' && !url.endsWith('/check')) sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: [model], tasks, runs: [] }) };
  };
  const pre = preannotateBlock({ projectId: 5 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  const choose = async (id, value) => { const sel = pre.node.querySelector(id); sel.value = value; sel.dispatchEvent(new window.Event('change')); await settle(); };
  const count = () => pre.node.querySelector('#pre-scope-unlabeled + *, label[for="pre-scope-unlabeled"] .count').textContent;
  try {
    await pre.load();
    assert.equal(pre.node.querySelector('#pre-task').value, 'all');   // several tasks: all of them, as the list says (#2307)
    assert.equal(pre.node.querySelector('#pre-job'), null);           // every task: no job choice
    await choose('#pre-task', '2');
    assert.equal(pre.node.querySelector('#pre-job'), null);           // a task of one job has no job choice
    await choose('#pre-task', 'all');
    assert.equal(count(), '7');
    pre.node.querySelector('#pre-start').click();
    await settle();
    assert.deepEqual([sent[0].task, sent[0].job], [null, null]);
    await choose('#pre-task', '1');
    assert.equal(pre.node.querySelector('#pre-job').options.length, 3);
    await choose('#pre-job', '2');
    assert.equal(count(), '4');
    pre.node.querySelector('#pre-start').click();
    await settle();
    assert.deepEqual([sent[1].task, sent[1].job], [1, 2]);
    await choose('#pre-task', '2');
    assert.equal(pre.node.querySelector('#pre-job'), null);   // the job goes with its task
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#1809: the images selected in the gallery are a choice of their own: counted by the server, sent as images, and gone when the selection is cleared', async () => {
  setMessages({
    'pre.all_tasks': 'All tasks', 'pre.selection_one': 'Gallery selection ({n} image)', 'pre.selection_other': 'Gallery selection ({n} images)',
    'pre.task_unlabeled_one': '{n} to do', 'pre.task_unlabeled_other': '{n} to do', 'pre.start_one': 'Pre-annotate {n}', 'pre.start_other': 'Pre-annotate {n}',
    'pre.history': 'History ({n})', 'pre.task': 'Task',
  }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'M', task_kind: 'detection', options: [], classes: [{ name: 'cat', in_project: true }] };
  const tasks = [{ id: 1, name: 'T1', unlabeled: 5, unreviewed: 0 }];
  const sent = [];
  let runs = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST' && !url.endsWith('/check')) sent.push([url, JSON.parse(init.body)]);
    const body = url.endsWith('/preannotations/selection') ? { images: 3, unlabeled: 2, unreviewed: 1 } : { models: [model], tasks, runs };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  let selected = [];
  const ctx = { project: { task: 'detection', capabilities: CAPABILITIES.detection }, gallerySelected: () => selected };
  const pre = preannotateBlock({ projectId: 5, ctx }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  const task = () => pre.node.querySelector('#pre-task');
  const count = (scope) => pre.node.querySelector(`label[for="pre-scope-${scope}"] .count`).textContent;
  try {
    await pre.load();
    assert.deepEqual([...task().options].map((o) => o.value), ['1'], 'nothing selected: no such choice');
    selected = ['a', 'b', 'c'];
    await pre.load();
    assert.equal(task().value, '1', 'a selection is never chosen by itself');
    assert.deepEqual([...task().options].map((o) => o.textContent), ['T1 · 5 to do', 'Gallery selection (3 images) · 2 to do']);
    task().value = 'selection';
    task().dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(pre.node.querySelector('#pre-job'), null);
    assert.deepEqual([count('unlabeled'), count('unreviewed')], ['2', '1']);
    pre.node.querySelector('#pre-start').click();
    await settle();
    const start = sent.find(([url]) => url.endsWith('/preannotations'));
    assert.deepEqual([start[1].task, start[1].job, start[1].images], [null, null, ['a', 'b', 'c']]);
    runs = [{ number: 1, model: 1, model_label: 'M', task: null, selection: 3, scope: 'unlabeled', status: 'done', options: {}, threshold: 0.3, counts: { images: 2, objects: 5 } }];
    selected = [];
    await pre.load();
    assert.equal(task().value, '1', 'the selection was cleared: the form goes back to a task');
    assert.match(pre.node.querySelector('.pre-history').textContent, /Gallery selection \(3 images\)/);
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#3688: the history has the shared pager: the range of every run, and another page reads its runs from the server', async () => {
  setMessages({ 'grid.range': '{from}–{to} of {total}', 'pre.history': 'History ({n})' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'Faster R-CNN', task_kind: 'detection', options: [], classes: [{ name: 'cat', in_project: true }] };
  const many = (top, n) => Array.from({ length: n }, (_, i) => ({ number: top - i, status: 'done', model: 1, task: 1, scope: 'unlabeled', counts: { images: 1, objects: 1 } }));
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = url.includes('offset=50') ? { runs: many(10, 10), runs_total: 60 } : { models: [model], tasks: [], runs: many(60, 50), runs_total: 60 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const pre = preannotateBlock({ projectId: 6 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  try {
    await pre.load();
    await settle();
    assert.equal(pre.node.querySelector('.pre-history .pager-range').textContent, '1–50 of 60');
    [...pre.node.querySelectorAll('.pre-history .pager-pages button')].find((b) => b.textContent === '2').click();
    await settle();
    assert.ok(asked.some((u) => u.includes('runs_only=true&limit=50&offset=50')));
    assert.equal(pre.node.querySelector('.pre-history .pager-range').textContent, '51–60 of 60');
  } finally {
    globalThis.fetch = real;
  }
});

test('#3749: the history goes back to the first page without a read, a failed read keeps the page shown, and a new run does not replace the page open', async () => {
  setMessages({ 'grid.range': '{from}–{to} of {total}', 'pre.history': 'History ({n})' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'Faster R-CNN', task_kind: 'detection', options: [], classes: [{ name: 'cat', in_project: true }] };
  const many = (top, n) => Array.from({ length: n }, (_, i) => ({ number: top - i, status: 'done', model: 1, task: 1, scope: 'unlabeled', counts: { images: 1, objects: 1 } }));
  const asked = [];
  let failing = false;
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    if (failing && url.includes('offset=50')) return { ok: false, status: 500, text: async () => JSON.stringify({ message: 'boom' }) };
    const body = url.includes('offset=50') ? { runs: many(10, 10), runs_total: 60 } : { models: [model], tasks: [], runs: many(60, 50), runs_total: 60 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const pre = preannotateBlock({ projectId: 6 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  const range = () => pre.node.querySelector('.pre-history .pager-range').textContent;
  const go = async (label) => { [...pre.node.querySelectorAll('.pre-history .pager-pages button')].find((b) => b.textContent === label).click(); await settle(); };
  try {
    await pre.load();
    await settle();
    await go('2');
    assert.equal(range(), '51–60 of 60');
    const reads = asked.length;
    await go('1');
    assert.equal(range(), '1–50 of 60');
    assert.equal(asked.length, reads, 'the first page is the newest runs the tab already has: no read');
    failing = true;
    await go('2');
    assert.equal(range(), '1–50 of 60', 'the read failed: the page shown stays');
    failing = false;
    await go('2');
    assert.equal(range(), '51–60 of 60');
    const first = pre.node.querySelector('.pre-history tbody tr td').textContent;
    await pre.load();
    await settle();
    assert.equal(range(), '51–60 of 60', 'a new read of the tab keeps the page open');
    assert.equal(pre.node.querySelector('.pre-history tbody tr td').textContent, first);
  } finally {
    globalThis.fetch = real;
  }
});

test('#1810: a cancelled run says what it kept, and says only "Cancelled" when it kept nothing', async () => {
  setMessages({
    'pre.history': 'History', 'pre.none_supported': 'No model', 'tr.st_cancelled': 'Cancelled',
    'pre.result_cancelled': 'Cancelled — kept {images} and {objects}', 'pre.kept_images_one': '{n} image', 'pre.kept_images_other': '{n} images', 'pre.kept_labels_one': '{n} label', 'pre.kept_labels_other': '{n} labels',
  }, 'en');
  const base = { model: 3, model_label: 'SSD', task: 1, task_name: 'T1', scope: 'unlabeled', status: 'cancelled', options: {} };
  const runs = [{ ...base, number: 3, counts: { images: 1, objects: 1 } }, { ...base, number: 2, counts: { images: 4, objects: 9 } }, { ...base, number: 1, counts: {} }];
  const model = { number: 3, supported: false, label: 'SSD', task_kind: 'detection', options: [], classes: [] };
  const pre = preannotateBlock({ projectId: 4, ctx: { project: { task: 'detection', capabilities: CAPABILITIES.detection } } }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  await withApi({ models: [model], tasks: [], runs }, () => pre.load());
  const text = pre.node.textContent;
  assert.match(text, /Cancelled — kept 4 images and 9 labels/);
  assert.match(text, /Cancelled — kept 1 image and 1 label/, 'the plural is right (#3214)');
  assert.equal((text.match(/Cancelled(?! —)/g) || []).length, 1, 'the run that kept nothing says only Cancelled');
  pre.node.remove();
});

test('#1987: the language switch draws the tab again, so a hint that joins two texts is not left half in the old language', async () => {
  const text = { 'pre.threshold_cls': 'Below it the image stays without a label.', 'pre.opt_hint.margin': 'Closest classes.', 'pre.opt_default': 'Default {v}.' };
  setMessages(text, 'en');
  const model = {
    number: 1, supported: true, current: true, label: 'ResNet-18', task_kind: 'classification',
    options: [{ name: 'confidence', type: 'float', default: 0.5, min: 0, max: 1, step: 0.01, level: 'basic' }], classes: [{ name: 'a', in_project: true }],
  };
  const pre = preannotateBlock({ projectId: 6 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  await withApi({ models: [model], runs: [] }, () => pre.load());
  const hint = () => pre.node.querySelector('#pre-opt-confidence-hint').textContent;
  assert.match(hint(), /^Below it the image stays without a label\. Default 0\.5/);
  setMessages({ 'pre.threshold_cls': 'Abaixo dela a imagem fica sem rótulo.', 'pre.opt_default': 'Padrão {v}.' }, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent(LANGUAGE_EVENT, { detail: { language: 'pt' } }));
  await settle();
  assert.match(hint(), /^Abaixo dela a imagem fica sem rótulo\. Padrão 0,5/);
  pre.node.remove();
  document.dispatchEvent(new window.CustomEvent(LANGUAGE_EVENT, { detail: { language: 'en' } }));   // gone from the page: no error
});

window.HTMLElement.prototype.scrollIntoView = window.HTMLElement.prototype.scrollIntoView || function scrollIntoView() {};   // jsdom has none

/** A tab for `models` (and `runs`) whose API records the POSTs; returns the tab, the bodies sent and a `done` that restores everything. */
async function openTab({ models, runs = [], devices = ['auto', 'cpu'], seen = false, left = null }) {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (url.endsWith('/check')) return { ok: true, status: 200, text: async () => JSON.stringify({ already_done: seen, left: seen ? 0 : left }) };   // asked before Start, never a run
    if (init.method === 'POST') sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ models, tasks: [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }], runs, devices }) };
  };
  const pre = preannotateBlock({ projectId: 77 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  await pre.load();
  await settle();
  const start = async (count) => { pre.node.querySelector('#pre-start').click(); await until(() => sent.length >= count, { message: 'the run is sent' }); };
  const done = () => { globalThis.fetch = real; pre.node.remove(); localStorage?.removeItem?.('al-pre-settings'); };
  return { pre, sent, start, done };
}
const OPTION = (name, level, def = 0.5) => ({ name, type: 'float', default: def, min: 0.01, max: 0.99, step: 0.01, level });
const MODEL = (extra = {}) => ({ number: 1, supported: true, current: true, label: 'M', task_kind: 'detection', options: [OPTION('confidence', 'basic', 0.25)], classes: ['a', 'b', 'c'].map((name) => ({ name, in_project: true })), ...extra });

test('#2770: a choice the model already looked at has Start off, with the reason, before the click', async () => {
  setMessages({ 'error.preannotation_already_done': 'This model already looked at every image of this choice with these settings.', 'pre.start': 'Pre-annotate {n}' }, 'en');
  const { pre, done } = await openTab({ models: [MODEL()], seen: true });
  try {
    const button = pre.node.querySelector('#pre-start');
    assert.equal(button.disabled, true);
    const hint = pre.node.querySelector('#pre-start-hint');
    assert.match(hint.textContent, /already looked at every image/);
    assert.equal(button.getAttribute('aria-describedby'), 'pre-start-hint');
  } finally { done(); }
  const fresh = await openTab({ models: [MODEL()] });
  try {
    assert.equal(fresh.pre.node.querySelector('#pre-start').disabled, false);
    assert.equal(fresh.pre.node.querySelector('#pre-start-hint'), null);
  } finally { fresh.done(); }
});

test('#3141: the button counts the images a run will look at, and the hint says the others are skipped', async () => {
  setMessages({ 'pre.start_one': 'Pre-annotate {n} image', 'pre.start_other': 'Pre-annotate {n} images', 'pre.start_skipped_one': '{n} skipped', 'pre.start_skipped_other': '{n} skipped' }, 'en');
  const { pre, done } = await openTab({ models: [MODEL()], left: 2 });
  try {
    assert.match(pre.node.querySelector('#pre-start').textContent, /Pre-annotate 2 images/);
    assert.match(pre.node.querySelector('#pre-skipped-hint').textContent, /1 skipped/);
  } finally { done(); }
  const all = await openTab({ models: [MODEL()], left: 3 });
  try {
    assert.match(all.pre.node.querySelector('#pre-start').textContent, /Pre-annotate 3 images/);
    assert.equal(all.pre.node.querySelector('#pre-skipped-hint'), null);
  } finally { all.done(); }
});

test('#3338: after a stop the button goes on with the images left, and a stopped run that saw them all says how far it went', async () => {
  setMessages({ 'pre.resume_one': 'Resume ({n} image left)', 'pre.resume_other': 'Resume ({n} images left)', 'pre.start_skipped_one': '{n} skipped', 'pre.start_skipped_other': '{n} skipped',
    'pre.start_stopped_done_one': 'one: run {run} reached {reached}, found {found}', 'pre.start_stopped_done_other': '{n}: run {run} reached {reached}, found {found}', 'pre.kept_images_one': '{n} image', 'pre.kept_images_other': '{n} images' }, 'en');
  const stopped = { number: 4, status: 'cancelled', model: 1, counts: { images: 1, empty: 1 } };
  const { pre, done } = await openTab({ models: [MODEL()], runs: [stopped], left: 2 });
  try {
    const button = pre.node.querySelector('#pre-start');
    assert.equal(button.disabled, false);
    assert.match(button.textContent, /Resume \(2 images left\)/);
  } finally { done(); }
  const all = await openTab({ models: [MODEL()], runs: [stopped], seen: true });
  try {
    assert.equal(all.pre.node.querySelector('#pre-start').disabled, true);
    assert.equal(all.pre.node.querySelector('#pre-start-hint').textContent, '3: run 4 reached 2 images, found 1');
  } finally { all.done(); }
});

test('#553: the tab offers the devices of the training dialog and sends the one chosen as the device of the run', async () => {
  setMessages({ 'tr.device_gpu': 'GPU {n}', 'tr.device_cpu': 'CPU', 'tr.device_auto': 'Automatic' }, 'en');
  const { pre, sent, start, done } = await openTab({ models: [MODEL()], devices: ['auto', 'cpu', 'cuda:0'] });
  try {
    const select = pre.node.querySelector('#pre-device');
    assert.deepEqual([...select.options].map((o) => [o.value, o.textContent]), [['auto', 'Automatic'], ['cpu', 'CPU'], ['cuda:0', 'GPU 0']]);
    await start(1);
    assert.equal(sent[0].device, 'auto');
    select.value = 'cuda:0';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
    await start(2);
    assert.equal(sent[1].device, 'cuda:0');
  } finally { done(); }
});

test('#86: the classes are chips up to twelve and a searchable list of at most a hundred above; only a chosen subset is sent, and Invert flips it', async () => {
  setMessages({ 'pre.classes_invert': 'Invert', 'pre.classes_all': 'All', 'pre.classes_partial': 'Showing {n} of {total}', 'pre.classes_search': 'Search classes' }, 'en');
  const { pre, sent, start, done } = await openTab({ models: [MODEL()] });
  try {
    const chip = (name) => [...pre.node.querySelectorAll('.pre-chips .chip-btn')].find((b) => b.textContent === name);
    assert.equal(pre.node.querySelector('#pre-class-search'), null, 'a few classes: chips, no search');
    await start(1);
    assert.equal('classes' in sent[0], false, 'every class chosen: nothing is sent');
    chip('b').click();
    await settle();
    assert.equal(chip('b').getAttribute('aria-pressed'), 'false');
    await start(2);
    assert.deepEqual(sent[1].classes, ['a', 'c']);
    [...pre.node.querySelectorAll('.pre-set-tools button')].find((b) => b.textContent === 'Invert').click();
    await settle();
    await start(3);
    assert.deepEqual(sent[2].classes, ['b']);
    [...pre.node.querySelectorAll('.pre-set-tools button')].find((b) => b.textContent === 'All').click();
    await settle();
    await start(4);
    assert.equal('classes' in sent[3], false);
  } finally { done(); }
  const names = Array.from({ length: 150 }, (_, i) => `class${i}`);
  const many = await openTab({ models: [MODEL({ classes: names.map((name) => ({ name, in_project: true })) })] });
  try {
    assert.equal(many.pre.node.querySelector('.pre-chips'), null, 'over twelve classes: a list');
    assert.equal(many.pre.node.querySelectorAll('.pre-class-items li').length, 100);
    assert.match(many.pre.node.querySelector('.pre-class-list .hint').textContent, /Showing 100 of 150/);
    const search = many.pre.node.querySelector('#pre-class-search');
    search.value = 'class14';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    await settle();
    assert.equal(many.pre.node.querySelectorAll('.pre-class-items li').length, 11, 'class14 and class140 to class149');
  } finally { many.done(); }
});

test('#86: the settings show the basic parameters and keep the others folded, which open when one is changed', async () => {
  setMessages({ 'pre.params_more': 'More parameters', 'pre.set_changed': 'changed' }, 'en');
  const model = MODEL({ options: [OPTION('confidence', 'basic', 0.25), OPTION('nms', 'advanced', 0.5)] });
  const first = await openTab({ models: [model] });
  try {
    const more = first.pre.node.querySelector('.pre-more');
    assert.equal(more.open, false);
    assert.equal(first.pre.node.querySelector('.pre-more > summary').textContent, 'More parameters');
    assert.equal(first.pre.node.querySelector('#pre-threshold'), null, 'the confidence is one of the settings, not a field of its own');
    assert.equal(first.pre.node.querySelectorAll('.pre-opts')[0].querySelector('#pre-opt-nms'), null, 'an advanced parameter is not among the basic ones');
    assert.ok(more.querySelector('#pre-opt-nms'));
    const nms = more.querySelector('#pre-opt-nms');
    nms.value = '0.7';
    nms.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
    assert.equal(first.pre.node.querySelector('.pre-more').open, true, 'a changed advanced parameter is not hidden');
    assert.ok(first.pre.node.querySelector('.pre-settings .pre-changed'));
    await first.start(1);
    assert.deepEqual(first.sent[0].options, { nms: 0.7 });
  } finally { first.done(); }
});

test('#86: Repeat on a run of the list fills the form with its model, scope, parameters and classes', async () => {
  setMessages({ 'pre.repeat': 'Repeat', 'pre.repeat_aria': 'Repeat run {n}' }, 'en');
  const run = { number: 3, model: 1, model_label: 'M', task: 1, task_name: 'T1', scope: 'unlabeled', status: 'done', threshold: 0.4, options: { confidence: 0.4 }, classes: ['a'], counts: { images: 2, objects: 4 } };
  const { pre, sent, start, done } = await openTab({ models: [MODEL()], runs: [run] });
  try {
    pre.node.querySelector('.pre-repeat').click();
    await settle();
    assert.equal(pre.node.querySelector('#pre-opt-confidence').value, '0.4');
    assert.equal(pre.node.querySelector('.pre-chips .chip-btn.active').textContent, 'a');
    await start(1);
    assert.deepEqual([sent[0].model, sent[0].scope, sent[0].options, sent[0].classes], [1, 'unlabeled', { confidence: 0.4 }, ['a']]);
  } finally { done(); }
});

test('#3255: a run with a log and Repeat puts both in one menu, so the last column of the history stays narrow', async () => {
  setMessages({ 'pre.repeat': 'Repeat', 'pre.log': 'Log', 'pre.run_actions': 'Actions of run {n}' }, 'en');
  const run = { number: 4, model: 1, model_label: 'M', task: null, scope: 'unlabeled', status: 'done', started: '2026-01-01T00:00:00Z', threshold: 0.4, options: { confidence: 0.4 }, classes: ['a'], counts: { images: 2, objects: 4 } };
  const { pre, done } = await openTab({ models: [MODEL()], runs: [run] });
  try {
    const cell = pre.node.querySelector('.pre-history td[data-col="menu"]');
    assert.equal(cell.querySelectorAll('button').length, 1);
    assert.equal(cell.querySelector('button').getAttribute('aria-label'), 'Actions of run 4');
    assert.equal(cell.querySelector('.pre-repeat'), null);
  } finally { done(); }
});

test('#2307: a run that left images without a label says how many and offers a lower confidence; Review in CVAT is off without CVAT', async () => {
  setMessages({ 'pre.result_partial': '{empty} of {total} got no label at {v}', 'pre.repeat_lower': 'Repeat at {v}', 'pre.review_cvat': 'Review in CVAT', 'open.cvat_not_configured': 'CVAT is not set up', 'pre.task_unlabeled_one': '{n}', 'pre.task_unlabeled_other': '{n}', 'pre.result_done': 'Done', 'pre.start_one': 'Go {n}', 'pre.start_other': 'Go {n}' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'M', task_kind: 'detection', options: [{ name: 'confidence', default: 0.25, min: 0, max: 1, type: 'float' }], classes: [{ name: 'cat', in_project: true }] };
  const run = { number: 1, status: 'done', model: 1, threshold: 0.5, options: { confidence: 0.5 }, scope: 'unlabeled', task: null, counts: { images: 9, empty: 44, objects: 9 } };
  const tasks = [{ id: 1, name: 'T1', unlabeled: 5, unreviewed: 2 }];
  const real = globalThis.fetch;
  let runs = [];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ models: [model], tasks, runs }) });
  const pre = preannotateBlock({ projectId: 5 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {}, cvatReady: () => false });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    runs = [run];   // the run ended during this visit
    await pre.load();
    assert.match(pre.node.textContent, /44 of 53 got no label at 0\.5/);
    const lower = pre.node.querySelector('[data-act=repeat-lower]');
    assert.equal(lower.textContent, 'Repeat at 0.25');
    assert.equal(pre.node.querySelector('.pre-row-actions a.primary.pre-review-app') != null, true, 'the app is the primary action');
    pre.node.querySelector('.pre-review-menu').click();
    const cvat = [...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent.includes('Review in CVAT'));
    assert.equal(cvat.getAttribute('aria-disabled'), 'true');
    assert.match(cvat.textContent, /CVAT is not set up/);
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('a failed run says why in the language of the page when the failure has a code, and its own text when not', async () => {
  setMessages({
    'tr.st_failed': 'Failed', 'md.interrupted': 'Stopped when ActiveLabel closed.', 'pre.history': 'History ({n})', 'pre.outcome': 'Outcome',
    'error.preannotation_kind_mismatch': 'This model makes {kind} labels, but the project is now {task}.',
  }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'YOLO', task_kind: 'detection', options: [], classes: [] };
  const base = { model: 1, model_label: 'YOLO', task: null, scope: 'unlabeled', status: 'failed', threshold: 0.25, options: {}, counts: {} };
  const runs = [
    { ...base, number: 3, error: 'This model makes detection labels, but the project is now regression.', error_code: 'preannotation_kind_mismatch', error_params: { kind: 'detection', task: 'regression' } },
    { ...base, number: 2, error: 'interrupted' },
    { ...base, number: 1, error: 'A text the server only wrote in English', error_code: 'unknown_code', error_params: {} },
  ];
  const pre = preannotateBlock({ projectId: 4, ctx: { project: { task: 'detection', capabilities: CAPABILITIES.detection } } }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {}, reviewImages: () => {} });
  document.body.appendChild(pre.node);
  await withApi({ models: [model], tasks: [], runs }, () => pre.load());
  const fails = [...pre.node.querySelectorAll('.pre-fail')].map((x) => x.textContent);
  assert.deepEqual(fails, [
    'Failed: This model makes detection labels, but the project is now regression.',
    'Failed: Stopped when ActiveLabel closed.',
    'Failed: A text the server only wrote in English',
  ]);
  pre.node.remove();
});

test('the first run of a public model says it downloads the weights, then counts the images', async () => {
  setMessages({ 'pre.running': 'Pre-annotating {done} of {total}', 'pre.downloading_weights': 'Downloading the weights of the model (first run only)…', 'queue.cancel': 'Stop' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'OWL-ViT', task_kind: 'detection', options: [], classes: [{ name: 'cat', in_project: true }] };
  let runs = [{ number: 1, status: 'running', model: 1, task: 1, scope: 'unlabeled', done: 0, total: 3, message: 'weights_download' }];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = url.includes('runs_only=true') ? { runs } : { models: [model], tasks: [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }], runs };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const pre = preannotateBlock({ projectId: 7 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    assert.match(pre.node.querySelector('.pre-live').textContent, /Downloading the weights/);
    runs = [{ ...runs[0], done: 1, message: '' }];
    await pre.load();
    assert.match(pre.node.querySelector('.pre-live').textContent, /Pre-annotating 1 of 3/);
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#3570: before the first image a run says it prepares the environment, then loads the model, not "0 of 3"', async () => {
  setMessages({ 'pre.running': 'Pre-annotating {done} of {total}', 'pre.preparing_environment': 'Preparing the environment', 'pre.loading_model': 'Loading the model', 'queue.cancel': 'Stop' }, 'en');
  const model = { number: 1, supported: true, current: true, label: 'ResNet 18', task_kind: 'classification', options: [], classes: [] };
  let runs = [{ number: 1, status: 'running', phase: 'environment', model: 1, task: 1, scope: 'unlabeled', done: 0, total: 3, message: '' }];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = url.includes('runs_only=true') ? { runs } : { models: [model], tasks: [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }], runs };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const pre = preannotateBlock({ projectId: 7 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    const live = () => pre.node.querySelector('.pre-live').textContent;
    assert.match(live(), /Preparing the environment/);
    runs = [{ ...runs[0], phase: 'predicting' }];
    await pre.load();
    assert.match(live(), /Loading the model/);
    runs = [{ ...runs[0], done: 1 }];
    await pre.load();
    assert.match(live(), /Pre-annotating 1 of 3/);
  } finally {
    globalThis.fetch = real;
    pre.node.remove();
  }
});

test('#3560: an interrupted run with images left has Resume in its menu, which queues the same run again', async () => {
  setMessages({ 'pre.repeat': 'Repeat', 'pre.log': 'Log', 'pre.run_actions': 'Actions of run {n}', 'pre.resume_one': 'Resume ({n} image left)', 'pre.resume_other': 'Resume ({n} images left)' }, 'en');
  const run = { number: 4, model: 1, model_label: 'M', task: 1, scope: 'unlabeled', status: 'failed', error_code: 'server_restarted', started: '2026-01-01T00:00:00Z', threshold: 0.4, options: { confidence: 0.4 }, classes: ['a'], counts: { images: 1 }, total: 4, left: 3 };
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (url.endsWith('/check')) return { ok: true, status: 200, text: async () => JSON.stringify({ already_done: false, left: 2 }) };
    if (init.method === 'POST') posted.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/resume') ? { ...run, status: 'queued' } : { models: [MODEL()], tasks: [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }], runs: [run], devices: ['auto'] }) };
  };
  const pre = preannotateBlock({ projectId: 77 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    await settle();
    assert.match(pre.node.querySelector('#pre-start').textContent, /Resume/, 'the form goes on after an interruption too');
    pre.node.querySelector('.pre-history td[data-col="menu"] button').click();
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    assert.deepEqual(items.map((x) => x.textContent), ['Resume (3 images left)', 'Log', 'Repeat']);
    items[0].click();
    await until(() => posted.length > 0, { message: 'Resume is sent' });
    assert.ok(posted[0].endsWith('/projects/77/preannotations/4/resume'));
  } finally { globalThis.fetch = real; pre.node.remove(); document.querySelectorAll('[role="menu"]').forEach((m) => m.remove()); }
});

test('#3560: a run that is not stopped, or has no image left, has no Resume', async () => {
  setMessages({ 'pre.repeat': 'Repeat', 'pre.log': 'Log', 'pre.run_actions': 'Actions of run {n}' }, 'en');
  const run = { number: 5, model: 1, model_label: 'M', task: 1, scope: 'unlabeled', status: 'cancelled', started: '2026-01-01T00:00:00Z', threshold: 0.4, options: { confidence: 0.4 }, counts: { images: 4 }, total: 4, left: 0 };
  const { pre, done } = await openTab({ models: [MODEL()], runs: [run] });
  try {
    pre.node.querySelector('.pre-history td[data-col="menu"] button').click();
    assert.deepEqual([...document.querySelectorAll('[role="menuitem"]')].map((x) => x.textContent), ['Log', 'Repeat']);
  } finally { done(); document.querySelectorAll('[role="menu"]').forEach((m) => m.remove()); }
});

test('#3435: a running run has Pause, which calls the pause route; a paused run says Paused and what it kept', async () => {
  setMessages({ 'pre.running': 'Pre-annotating {done} of {total}', 'queue.cancel': 'Stop', 'tr.pause': 'Pause', 'tr.st_paused': 'Paused', 'pre.result_paused': 'Paused — kept {images} and {objects}', 'pre.kept_images_one': '{n} image', 'pre.kept_images_other': '{n} images', 'pre.kept_labels_one': '{n} label', 'pre.kept_labels_other': '{n} labels' }, 'en');
  const base = { model: 1, task: 1, scope: 'unlabeled', options: {} };
  const runs = [{ ...base, number: 3, status: 'running', done: 1, total: 3 }, { ...base, number: 2, status: 'cancelled', paused: true, counts: { images: 2, objects: 5 } }, { ...base, number: 1, status: 'cancelled', paused: true, counts: {} }];
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST') posted.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: [MODEL()], tasks: [{ id: 1, name: 'T1', unlabeled: 3, unreviewed: 0 }], runs, devices: ['auto'] }) };
  };
  const pre = preannotateBlock({ projectId: 9 }, { changed: () => {}, reviewCvat: () => {}, reviewFiftyone: () => {} });
  document.body.appendChild(pre.node);
  try {
    await pre.load();
    const text = pre.node.textContent;
    assert.match(text, /Paused — kept 2 images and 5 labels/);
    assert.match(text, /Paused(?! —)/, 'a paused run that kept nothing says only Paused');
    pre.node.querySelector('button[data-act="pause"]').click();
    await until(() => posted.length > 0, { message: 'Pause is sent' });
    assert.ok(posted[0].endsWith('/projects/9/preannotations/3/pause'));
  } finally { globalThis.fetch = real; pre.node.remove(); }
});
