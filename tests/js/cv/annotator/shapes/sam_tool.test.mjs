import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import '../../../helpers/jsdom_setup.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createSamTool, POLL_MS, WARM_WAIT_S } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/sam_tool.js');

const MASKS = [1, 4, 9].map((n) => ({ mask: { size: [10, 10], counts: [0, n, 100 - n] }, score: n / 10, area: n / 100 }));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A tool on a stand-in canvas (200 × 100 px on screen) with a stand-in server. */
function make({ masks = MASKS, packages = [], ready = true, consent = false, answer = true, labels = [], target, status = 'running', warm = null, loaded, models = null, outline = null } = {}) {
  const element = document.createElement('div');
  document.body.append(element);
  const layers = { labels: document.createElement('div'), suggestions: document.createElement('div') };
  for (const layer of Object.values(layers)) { element.append(layer); layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 }); }
  const calls = [];
  const committed = [];
  const busy = [];
  const next = [];
  let model = 'sam2.1-tiny';
  let asked = consent;
  const api = {
    prepare: async (images, given) => {
      calls.push(['prepare', images, given]);
      if (asked && !given) throw Object.assign(new Error('consent'), { code: 'sam_consent_required', params: { weights_mb: 156, licence: 'Apache-2.0', packages } });
      return { ready: Object.fromEntries(images.map((id) => [id, ready])), job: ready ? {} : { status, job: 'j1' }, ...(loaded === undefined ? {} : { loaded: loaded() }) };
    },
    ...(warm ? { warm: async (wait) => { calls.push(['warm', wait]); return warm(); } } : {}),
    decode: async (image, prompt) => { calls.push(['decode', image, structuredClone(prompt)]); return { candidates: masks, best: masks.length - 1 }; },
    outline: async (mask, simplify) => { calls.push(['outline', mask, simplify]); if (outline) await outline(); return { objects: [{ polygons: [[[0, 0], [0.1, 0], [0.1, 0.1]]], holes: [] }] }; },
    close: async () => { calls.push(['close']); },
    ...(models ? { model: () => model, setModel: (key) => { calls.push(['model', key]); model = key; }, models: async () => ({ models }) } : {}),
  };
  const tool = createSamTool({
    canvas: { element, layer: (name) => layers[name] }, api, image: () => 'img1', upcoming: () => ['img1', 'img2', 'img3', 'img4'],
    currentClass: () => 'dog', labels: () => labels, commit: (made, place) => committed.push(place === undefined ? made : [made, place]), target, ask: async () => { asked = false; return answer; },
    loading: (on) => busy.push(on), nextReady: (on) => next.push(on),
  });
  element.append(tool.panel);
  return { tool, element, layers, calls, committed, busy, next };
}
const press = (target, type, x, y, button = 0, extra = {}) => {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, button, clientX: x, clientY: y, ...extra });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  target.dispatchEvent(event);
};
const key = (k) => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

test('#1666: the tool prepares the image and the next two, a click asks for candidates and Enter keeps the chosen one', async () => {
  const { tool, element, layers, calls, committed } = make();
  tool.setOn(true);
  await settle();
  assert.deepEqual(calls[0], ['prepare', ['img1', 'img2', 'img3'], false]);
  assert.equal(element.classList.contains('is-sam'), true);
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  assert.deepEqual(calls[1], ['decode', 'img1', { points: [[0.5, 0.5, 1]], box: null }]);
  assert.equal(tool.panel.querySelectorAll('.sam-thumb').length, 3);
  assert.equal(tool.state.chosen, 2, 'the best candidate is chosen');
  assert.ok(layers.suggestions.querySelector('.sam-preview') && layers.suggestions.querySelector('.sam-point'));
  key('.');
  assert.equal(tool.state.chosen, 0, '. goes to the next one, round');
  key(',');
  assert.equal(tool.state.chosen, 2);
  key('Enter');
  await settle();
  assert.deepEqual(calls[2], ['outline', MASKS[2].mask, 0.004]);
  assert.equal(committed.length, 1, 'one change for all the polygons');
  const [made, place] = committed[0];
  assert.equal(made.at(-1).label, 'dog');
  assert.equal(place, made.length - 1, 'the mask, one label, is selected');
  assert.equal(tool.state.points.length, 0, 'the prompt goes once kept');
});

/** The pixels the stand-in canvas was given, as [column, row] of the painted ones. */
function painted(canvas) {
  const { data, width } = canvas.getContext('2d').images.at(-1);
  const out = [];
  for (let at = 0; at < data.length; at += 4) if (data[at + 3]) out.push([(at / 4) % width, Math.floor(at / 4 / width)]);
  return out;
}

test('#3786: the chosen mask is painted on the preview pixel by pixel, in the color of the tool', async () => {
  const { tool, element, layers } = make();
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  const preview = layers.suggestions.querySelector('.sam-preview');
  assert.deepEqual([preview.width, preview.height], [10, 10]);
  assert.deepEqual(painted(preview), Array.from({ length: 9 }, (_, col) => [col, 0]), 'the 9 pixels of the first row');
  const { data } = preview.getContext('2d').images.at(-1);
  assert.deepEqual([...data.slice(0, 4)], [37, 99, 235, 255]);
  assert.deepEqual([...data.slice(9 * 4, 10 * 4)], [0, 0, 0, 0], 'a pixel off stays clear');
  tool.setOn(false);
  tool.close();
});

test('#3786: a thumbnail shows the square around the object, and what falls outside the square is cut', async () => {
  const run = (...counts) => ({ mask: { size: [20, 20], counts }, score: 0.5, area: 0.05 });
  // three short bars of 5 pixels at rows 10-12, ending at the right border of the image (columns 15-19)
  const masks = [run(215, 5, 15, 5, 15, 5, 140)];
  const { tool, element } = make({ masks });
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  const thumb = tool.panel.querySelector('.sam-thumb-mask');
  assert.deepEqual([thumb.width, thumb.height], [6, 6], 'the square is the object and a margin, not the 20 x 20 image');
  const pixels = painted(thumb);
  assert.equal(pixels.length, 15, 'every pixel of the object is inside the square');
  assert.deepEqual([pixels[0], pixels.at(-1)], [[1, 1], [5, 3]], 'the object is placed from the corner of the square (14, 9)');
  tool.setOn(false);
  tool.close();
});

test('#3786: the thumbnails of the candidates are the same square, so they compare', async () => {
  const { tool, element } = make();
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  const thumbs = [...tool.panel.querySelectorAll('.sam-thumb-mask')];
  assert.deepEqual(thumbs.map((c) => painted(c).length), [1, 4, 9]);
  assert.equal(new Set(thumbs.map((c) => `${c.width}x${c.height}`)).size, 1);
  tool.setOn(false);
  tool.close();
});

test('#3786: without a drawing canvas the preview is an empty canvas and the tool goes on', async () => {
  const real = window.HTMLCanvasElement.prototype.getContext;
  window.HTMLCanvasElement.prototype.getContext = () => null;
  try {
    const { tool, element, layers, committed } = make();
    tool.setOn(true);
    await settle();
    press(element, 'pointerdown', 100, 50);
    press(window, 'pointerup', 100, 50);
    await settle();
    assert.ok(layers.suggestions.querySelector('.sam-preview'));
    key('Enter');
    await settle();
    assert.equal(committed.length, 1);
    tool.setOn(false);
    tool.close();
  } finally {
    window.HTMLCanvasElement.prototype.getContext = real;
  }
});

test('#3786: the consent says the size and license of the weights and the packages, and No downloads nothing', async () => {
  setMessages({
    'shapes.sam_consent_title': 'Download SAM?', 'shapes.sam_consent_weights': 'Weights {model}: {mb} MB ({licence}).',
    'shapes.sam_consent_packages_one': 'Installs {packages}.', 'shapes.sam_consent_packages_other': 'Installs {packages}.',
    'shapes.sam_consent_ok': 'Download', 'common.cancel': 'Cancel',
  }, 'en');
  try {
    const { tool, calls } = make({ consent: true, packages: ['onnxruntime @ 1.2', 'numpy'] });
    tool.state.o.ask = undefined;   // the real dialog
    tool.setOn(true);
    await settle();
    const dialog = document.querySelector('dialog');
    assert.match(dialog.textContent, /Download SAM\?/);
    assert.match(dialog.textContent, /156 MB \(Apache-2\.0\)/);
    assert.match(dialog.textContent, /Installs onnxruntime, numpy\./, 'the version after @ is not shown');
    assert.equal(dialog.querySelector('button[type="submit"]').textContent, 'Download');
    [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
    await settle();
    assert.equal(document.querySelector('dialog'), null);
    assert.equal(tool.state.phase, 'consent');
    assert.equal(calls.length, 1, 'No: the weights are not asked for');
    tool.close();
  } finally {
    setMessages({}, 'en');
  }
});

test('#1666: right click or Alt + click is a point outside, Backspace takes the last point back and Esc lets all go', async () => {
  const { tool, element, calls } = make();
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 20, 20, 2);
  press(window, 'pointerup', 20, 20, 2);
  press(element, 'pointerdown', 40, 20, 0, { altKey: true });
  press(window, 'pointerup', 40, 20, 0, { altKey: true });
  await settle();
  assert.deepEqual(tool.state.points.map((p) => p[2]), [0, 0]);
  key('Backspace');
  await settle();
  assert.deepEqual(calls.at(-1), ['decode', 'img1', { points: [[0.1, 0.2, 0]], box: null }]);
  key('Escape');
  assert.equal(tool.state.points.length, 0);
  assert.equal(tool.state.candidates.length, 0);
});

test('#1666: a drag of more than 4 px is a box', async () => {
  const { tool, element, calls } = make();
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 20, 10);
  press(window, 'pointermove', 120, 60);
  press(window, 'pointerup', 120, 60);
  await settle();
  assert.deepEqual(calls.at(-1), ['decode', 'img1', { points: [], box: [0.1, 0.1, 0.6, 0.6] }]);
});

test('#1666: nothing is downloaded before the consent, and an image still being prepared is not decoded', async () => {
  const { tool, element, calls } = make({ consent: true, ready: false });
  tool.setOn(true);
  await settle();
  await settle();
  assert.deepEqual(calls.map((c) => c[2]), [false, true], 'asked again with the consent once confirmed');
  assert.equal(tool.state.phase, 'preparing');
  assert.equal(tool.panel.querySelector('.sam-status').textContent, 'shapes.sam_preparing');
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  assert.equal(calls.filter((c) => c[0] === 'decode').length, 0);
  tool.setOn(false);
  tool.close();
});

test('#1666: a refused consent leaves the tool waiting, with nothing asked again', async () => {
  const { tool, calls } = make({ consent: true, answer: false });
  tool.setOn(true);
  await settle();
  await settle();
  assert.equal(tool.state.phase, 'consent');
  assert.equal(calls.length, 1);
  tool.close();
});

test('#1666: on a prepared image the next ones not prepared yet are still asked for, and nothing once all are', async () => {
  const { tool, calls } = make();
  tool.setOn(true);
  await settle();
  assert.deepEqual(calls.map((c) => c[1]), [['img1', 'img2', 'img3']]);
  tool.imageChanged();
  await settle();
  assert.deepEqual(calls.at(-1), ['prepare', ['img1', 'img4'], false], 'img4 is the next one not prepared');
  assert.equal(tool.state.phase, 'ready', 'the image on screen is used meanwhile');
  tool.imageChanged();
  await settle();
  assert.equal(calls.length, 2, 'all prepared: no request');
  tool.close();
});

test('#1674: picked with a suggestion selected, the prompt starts from its box and Enter puts the mask in its place', async () => {
  document.body.replaceChildren();   // the tools of the tests before let their keys go
  const guess = { label: 'cat', bbox: [0.1, 0.2, 0.4, 0.5], polygons: [[[0.1, 0.2], [0.5, 0.2], [0.5, 0.7]]], score: 0.42, model: 'm1', attributes: { occluded: true } };
  const labels = [{ label: 'dog', bbox: [0, 0, 0.1, 0.1], polygons: [[[0, 0], [0.1, 0], [0.1, 0.1]]] }, guess];
  const { tool, calls, committed } = make({ labels, target: () => ({ place: 1, label: guess }) });
  tool.setOn(true);
  await settle();
  const decoded = calls.find((c) => c[0] === 'decode');
  assert.deepEqual(decoded[2], { points: [], box: [0.1, 0.2, 0.5, 0.7] }, 'the box of the suggestion, as two corners');
  assert.match(tool.panel.querySelector('.sam-status').textContent, /shapes.sam_refine/);
  key('Enter');
  await settle();
  const [made, place] = committed[0];
  assert.equal(place, 1);
  assert.equal(made.length, 2);
  assert.deepEqual(made[0], labels[0], 'the other labels stay');
  assert.equal(made[1].label, 'cat', 'the class of the suggestion, not the current class');
  assert.deepEqual(made[1].attributes, { occluded: true });
  assert.equal('score' in made[1] || 'model' in made[1], false, 'a label of the person: reviewed');
  assert.deepEqual(made[1].polygons, [[[0, 0], [0.1, 0], [0.1, 0.1]]]);
});

test('#1674: without a suggestion selected, or after Esc, the mask makes new polygons', async () => {
  document.body.replaceChildren();   // the tools of the tests before let their keys go
  const { tool, calls } = make({ target: () => null });
  tool.setOn(true);
  await settle();
  assert.equal(calls.some((c) => c[0] === 'decode'), false, 'nothing to start from');
  const guess = { label: 'cat', bbox: [0.1, 0.2, 0.4, 0.5], score: 0.4 };
  const other = make({ labels: [guess], target: () => ({ place: 0, label: guess }) });
  other.tool.setOn(true);
  await settle();
  key('Escape');
  assert.equal(other.tool.state.refine, null);
  assert.equal(other.tool.state.box, null);
});

test('#1674: a click given while the image is prepared is asked for once it is ready', async () => {
  document.body.replaceChildren();   // the tools of the tests before let their keys go
  const { tool, element, calls } = make({ ready: false });
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  assert.equal(calls.some((c) => c[0] === 'decode'), false, 'not prepared yet');
  tool.state.o.api.prepare = async (images) => ({ ready: Object.fromEntries(images.map((id) => [id, true])), job: {} });
  await new Promise((resolve) => setTimeout(resolve, 1600));   // the next poll
  assert.deepEqual(calls.find((c) => c[0] === 'decode')?.[2], { points: [[0.5, 0.5, 1]], box: null });
  tool.setOn(false);
});

test('an image whose prepare job waits behind another heavy job says it is in the queue', async () => {
  const { tool } = make({ ready: false, status: 'queued' });
  tool.setOn(true);
  await settle();
  assert.equal(tool.panel.querySelector('.sam-status').textContent, 'shapes.sam_queued');
  tool.setOn(false);
  tool.close();
});

test('area8 r2: no button behind the open consent dialog; after a No the panel offers the download again', async () => {
  const { tool } = make({ consent: true, answer: false });
  const retry = () => [...tool.panel.querySelectorAll('button')].find((b) => b.textContent === 'shapes.sam_download' || b.textContent === 'shapes.sam_retry');
  let hiddenWhileAsked = null;
  tool.state.o.ask = async () => { hiddenWhileAsked = retry().hidden; return false; };
  tool.setOn(true);
  await settle();
  await settle();
  assert.equal(hiddenWhileAsked, true);
  assert.equal(retry().hidden, false);
  assert.equal(retry().textContent, 'shapes.sam_download');
});

test('area8 r2: picking another class while a mask is shown names it in the panel', async () => {
  const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
  setMessages({ 'shapes.sam_choose': 'Enter keeps the mask as {label}.' }, 'en');
  let cls = 'dog';
  const { tool, element } = make();
  tool.state.o.currentClass = () => cls;
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  cls = 'cat';
  tool.classChanged();
  assert.match(tool.panel.querySelector('.sam-status').textContent, /cat/);
});

test('#3411: the decoder loads when the annotator opens; the S button and the panel say it until it is loaded', async () => {
  let ready = false;
  const { tool, calls, busy } = make({ warm: () => ({ loaded: ready, loading: !ready }), loaded: () => ready });
  await settle();
  assert.deepEqual(calls[0], ['warm', WARM_WAIT_S], 'asked before the tool is picked, waiting on the server (#3496)');
  assert.deepEqual(busy, [true]);
  tool.setOn(true);
  await settle();
  assert.equal(tool.panel.querySelector('.sam-status').textContent, 'shapes.sam_loading');
  ready = true;
  await new Promise((resolve) => setTimeout(resolve, 1700));   // the next poll (POLL_MS) finds it loaded
  assert.equal(tool.state.loaded, true);
  assert.equal(busy.at(-1), false, 'the S button stops saying it loads');
  assert.equal(tool.panel.querySelector('.sam-status').textContent, 'shapes.sam_hint');
  tool.setOn(false);
  tool.close();
});

test('#3496: the load is asked about with a long wait, and a prepared image is not polled meanwhile', async () => {
  let ready = false;
  const { tool, calls } = make({ warm: () => ({ loaded: ready, loading: !ready }), loaded: () => ready });
  await settle();
  tool.setOn(true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const prepares = calls.filter((c) => c[0] === 'prepare').length;
  await new Promise((resolve) => setTimeout(resolve, POLL_MS + 200));
  assert.equal(calls.filter((c) => c[0] === 'prepare').length, prepares, 'no prepare poll while the warm question runs');
  const waits = calls.filter((c) => c[0] === 'warm');
  assert.ok(waits.length && waits.every((c) => c[1] === WARM_WAIT_S), 'each question may wait on the server');
  ready = true;
  await new Promise((resolve) => setTimeout(resolve, POLL_MS + 200));
  assert.equal(tool.state.loaded, true);
  tool.setOn(false);
  tool.close();
});

test('#3411: without the weights on disk nothing is said to load', async () => {
  const { tool, busy } = make({ warm: () => ({ loaded: false, loading: false }) });
  await settle();
  assert.deepEqual(busy, [false]);
  assert.equal(tool.state.loaded, null);
  tool.close();
});

test('#3411: a decode answered means the decoder is loaded', async () => {
  const { tool, element, busy } = make({ loaded: () => false });
  tool.setOn(true);
  await settle();
  assert.equal(tool.panel.querySelector('.sam-status').textContent, 'shapes.sam_loading', 'a prepare says it still loads');
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  assert.equal(tool.state.loaded, true);
  assert.equal(busy.at(-1), false, 'the S button stops saying it loads');
  tool.setOn(false);
  tool.close();
});

test('#3491: one candidate shows one thumbnail and no hint about the comma and the full stop', async () => {
  const { tool, element } = make();
  tool.state.o.api.decode = async () => ({ candidates: MASKS.slice(0, 1), best: 0 });
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  assert.equal(tool.panel.querySelectorAll('.sam-thumb').length, 1);
  assert.equal(tool.panel.querySelector('.sam-status').textContent, 'shapes.sam_choose_one');
  tool.setOn(false);
  tool.close();
});

test('#3491: while the weights download the panel says it downloads, not that it installs', async () => {
  const { tool } = make({ ready: false, status: 'running' });
  tool.state.o.api.prepare = async (images) => ({ ready: Object.fromEntries(images.map((id) => [id, false])), job: { status: 'running', job: 'j1', phase: 'weights' } });
  tool.setOn(true);
  await settle();
  assert.equal(tool.panel.querySelector('.sam-status').textContent, 'shapes.sam_downloading');
  tool.setOn(false);
  tool.close();
});

test('#3491: a click while the decoder loads is decoded once, even when the next poll finds the image prepared', async () => {
  const { tool, element } = make({ loaded: () => false });
  let decodes = 0;
  let release = () => {};
  tool.state.o.api.decode = () => { decodes += 1; return new Promise((resolve) => { release = () => resolve({ candidates: MASKS, best: 2 }); }); };
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 1700));   // the poll (POLL_MS) answers while the decode waits
  assert.equal(decodes, 1);
  release();
  await settle();
  assert.equal(tool.panel.querySelectorAll('.sam-thumb').length, 3);
  tool.setOn(false);
  tool.close();
});

test('#3527: the outline detail and the buttons show only once there is something to keep or to discard', async () => {
  const { tool, element } = make();
  tool.setOn(true);
  await settle();
  const simplify = tool.panel.querySelector('.sam-simplify');
  const actions = tool.panel.querySelector('.sam-actions');
  assert.ok(simplify.hidden && actions.hidden, 'nothing clicked: nothing to keep or discard');
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  assert.ok(!simplify.hidden && !actions.hidden, 'a mask: its detail, Accept and Discard');
  tool.clear();
  assert.ok(simplify.hidden && actions.hidden, 'discarded: hidden again');
  tool.setOn(false);
  tool.close();
});

test('#3528: Accept and Discard show their keys as small caps beside the word, hidden from the screen reader', () => {
  const { tool } = make();
  const [accept, discard] = tool.panel.querySelectorAll('.sam-actions .btn');
  assert.equal(accept.querySelector('kbd').textContent, 'Enter');
  assert.equal(discard.querySelector('kbd').textContent, 'Esc');
  assert.ok([accept, discard].every((b) => b.querySelector('kbd').getAttribute('aria-hidden') === 'true' && !/\(/.test(b.textContent)));
  tool.close();
});

const NETWORKS = [{ key: 'sam2.1-tiny', label: 'SAM 2.1 Tiny', licence: 'Apache-2.0' }, { key: 'mobilesam', label: 'MobileSAM', licence: 'MIT' }];

test('#4089: the panel offers SAM 2.1 and MobileSAM with the licence of each; switching prepares the image again and keeps the points', async () => {
  const { tool, element, layers, calls } = make({ models: NETWORKS });
  tool.setOn(true);
  await settle();
  const buttons = [...element.querySelectorAll('.sam-engine')];
  assert.deepEqual(buttons.map((b) => b.dataset.engine), ['sam2.1-tiny', 'mobilesam']);
  assert.deepEqual(buttons.map((b) => b.querySelector('.sam-engine-licence').textContent), ['Apache-2.0', 'MIT']);
  assert.deepEqual(buttons.map((b) => b.getAttribute('aria-pressed')), ['true', 'false']);
  assert.equal(element.querySelector('.sam-engines').hidden, false);
  press(layers.labels, 'pointerdown', 50, 50);
  press(window, 'pointerup', 50, 50);
  await settle();
  calls.length = 0;
  buttons[1].click();
  await settle();
  await settle();
  assert.deepEqual(calls[0], ['model', 'mobilesam']);
  assert.ok(calls.some((c) => c[0] === 'prepare' && c[1][0] === 'img1'), 'the image is prepared again for the new network');
  const decoded = calls.find((c) => c[0] === 'decode');
  assert.deepEqual(decoded?.[2].points, [[0.25, 0.5, 1]], 'the point stays and is decoded by the new network');
  assert.equal(element.querySelector('.sam-engine[data-engine="mobilesam"]').getAttribute('aria-pressed'), 'true');
  tool.close();
});

test('#4089: a server that offers one network shows no picker', async () => {
  const { tool, element } = make({ models: NETWORKS.slice(0, 1) });
  tool.setOn(true);
  await settle();
  assert.equal(element.querySelector('.sam-engines').hidden, true);
  tool.close();
});

test('#4089: "Next image ready" follows the next image prepared, only while the tool is in use', async () => {
  const { tool, next } = make();
  tool.setOn(true);
  await settle();
  assert.equal(next.at(-1), true);
  tool.setOn(false);
  assert.equal(next.at(-1), false);
  tool.close();
});

test('#4089: the next image still being prepared does not say it is ready', async () => {
  const { tool, next } = make({ ready: false });
  tool.setOn(true);
  await settle();
  assert.equal(next.includes(true), false);
  tool.close();
});

/** An outline answer held back until `release` is called. */
function heldOutline() {
  document.body.replaceChildren();   // the tools of the tests before leave the page, so their keys go
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  return { outline: () => held, release: () => release() };
}

test('#4363: Enter twice before the outline answers keeps the mask once, and Accept waits meanwhile', async () => {
  const { outline, release } = heldOutline();
  const { tool, element, committed, calls } = make({ outline });
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 100, 50);
  press(window, 'pointerup', 100, 50);
  await settle();
  key('Enter');
  const accept = tool.panel.querySelector('.sam-actions .btn.primary');
  assert.equal(accept.disabled, true, 'Accept cannot be pressed while the outline is traced');
  key('Enter');
  accept.click();
  release();
  await settle();
  await settle();
  assert.equal(calls.filter((c) => c[0] === 'outline').length, 1, 'one outline asked');
  assert.equal(committed.length, 1, 'one change');
  tool.setOn(false);
  tool.close();
});

test('#4363: Esc or Discard while the outline is traced keeps nothing', async () => {
  for (const cancel of ['Escape', 'discard']) {
    const { outline, release } = heldOutline();
    const { tool, element, committed } = make({ outline });
    tool.setOn(true);
    await settle();
    press(element, 'pointerdown', 100, 50);
    press(window, 'pointerup', 100, 50);
    await settle();
    key('Enter');
    if (cancel === 'Escape') key('Escape');
    else tool.panel.querySelectorAll('.sam-actions .btn')[1].click();
    release();
    await settle();
    await settle();
    assert.equal(committed.length, 0, `${cancel}: nothing kept`);
    assert.equal(tool.panel.querySelector('.sam-actions .btn.primary').disabled, true, `${cancel}: nothing left to accept`);
    tool.setOn(false);
    tool.close();
  }
});

test('#4363: a press cut short keeps the box the candidates were asked for, and another image drops the press', async () => {
  document.body.replaceChildren();
  const { tool, element, calls } = make();
  tool.setOn(true);
  await settle();
  press(element, 'pointerdown', 20, 20);
  press(window, 'pointermove', 120, 80);
  press(window, 'pointerup', 120, 80);
  await settle();
  const box = tool.state.box;
  assert.ok(box, 'a box was drawn');
  press(element, 'pointerdown', 40, 40);
  press(window, 'pointermove', 160, 90);
  window.dispatchEvent(new window.Event('pointercancel'));
  assert.deepEqual(tool.state.box, box, 'the box of the candidates stays');
  assert.equal(tool.state.candidates.length, 3);
  press(element, 'pointerdown', 40, 40);
  tool.imageChanged();
  assert.equal(tool.state.gesture, null, 'the press on the other image is dropped');
  const decodes = calls.filter((c) => c[0] === 'decode').length;
  press(window, 'pointerup', 40, 40);
  await settle();
  assert.equal(calls.filter((c) => c[0] === 'decode').length, decodes, 'its release asks nothing');
  tool.setOn(false);
  tool.close();
});
