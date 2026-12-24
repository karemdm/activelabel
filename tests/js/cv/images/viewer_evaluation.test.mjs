import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { evaluationShapes, statusCounts, mountEvaluation, STATUS_COLOUR } = await import('../../../../src/activelabel/web/static/js/cv/images/viewer_evaluation.js');

setMessages({
  'lightbox.eval_title': 'Model m{n} on this image', 'lightbox.eval_tp': 'Right', 'lightbox.eval_fp': 'False positive', 'lightbox.eval_fn': 'Missed',
  'lightbox.eval_key': 'Dashed is predicted.', 'lightbox.annots': 'Annotations', 'lightbox.annot_show': 'Show', 'lightbox.annot_hide': 'Hide', 'lightbox.annot_pref': 'Every image',
  'lightbox.annot_none': 'No annotations on this image.', 'lightbox.annot_error': 'Could not load.', 'lightbox.annot_pre_key': 'Dashed means pre-annotation.', 'lightbox.annot_pre': '{n} pre',
  'md.eval_worst_truth': 'Actual', 'md.eval_worst_pred': 'Predicted', 'md.eval_worst_score': 'Confidence', 'md.eval_none': 'none',
}, 'en');

const BOXES = [
  { status: 'tp', label: 'cat', score: 0.9, bbox: [0.1, 0.1, 0.2, 0.2] },
  { status: 'fp', label: 'dog', score: 0.6, bbox: [0.5, 0.5, 0.2, 0.2] },
  { status: 'fn', label: 'cat', score: null, polygons: [[[0, 0], [0.5, 0], [0.5, 0.5]]] },
];

test('#2545: a prediction is dashed with its confidence, a missed object is solid, and the colour is the status', () => {
  const [tp, fp, fn] = evaluationShapes(BOXES);
  assert.deepEqual([tp.kind, fp.kind, fn.kind], ['box', 'box', 'polygon']);
  assert.deepEqual([tp.pre, fp.pre, fn.pre], [true, true, false]);
  assert.deepEqual([tp.colour, fp.colour, fn.colour], [STATUS_COLOUR.tp, STATUS_COLOUR.fp, STATUS_COLOUR.fn]);
  assert.deepEqual(statusCounts(BOXES), { tp: 1, fp: 1, fn: 1 });
});

async function mountWith(answer, labels = { labels: [], classes: [] }) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    if (answer === null && url.includes('/evaluation/')) return { ok: false, status: 404, text: async () => JSON.stringify({ code: 'evaluation_image_not_found' }) };
    const body = JSON.stringify(url.includes('/evaluation/') ? answer : labels);
    return { ok: true, status: 200, text: async () => body };
  };
  const host = document.createElement('div');
  const panel = document.createElement('div');
  try { mountEvaluation(4, 2, 'abc', host, panel); await tick(); await tick(); await tick(); } finally { globalThis.fetch = real; }
  return { asked, host, panel };
}

test('#2545: the objects of an image are drawn with the counts of right, false positive and missed', async () => {
  const { asked, host, panel } = await mountWith({ kind: 'detection', note: { fp: 1, fn: 1, boxes: BOXES } });
  assert.deepEqual(asked, ['/api/projects/4/models/2/evaluation/images/abc']);
  assert.equal(host.querySelectorAll('rect').length, 2);
  assert.equal(host.querySelectorAll('polygon').length, 1);
  assert.match(panel.textContent, /Model m2 on this image/);
  for (const [status, name] of [['tp', 'Right'], ['fp', 'False positive'], ['fn', 'Missed']]) {
    assert.match(panel.querySelector(`[data-status="${status}"]`).textContent, new RegExp(`${name}\\s*× 1`));
  }
  assert.ok(panel.querySelector('[data-action="toggle-annotations"]'));
});

test('#2545: a classification says the real class, the predicted one and its confidence', async () => {
  const { host, panel } = await mountWith({ kind: 'classification', note: { truth: 'rose', prediction: 'tulip', score: 0.4 } });
  assert.equal(host.children.length, 0);
  assert.match(panel.textContent, /Actualrose/);
  assert.match(panel.textContent, /Predictedtulip/);
});

test('#2545: where the evaluation has nothing to draw the annotations are shown instead', async () => {
  const labels = { labels: [{ label: 'cat', bbox: [0, 0, 0.5, 0.5] }], classes: ['cat'] };
  const kind = await mountWith({ kind: 'regression', note: { error: 0.4 } }, labels);
  assert.equal(kind.asked.length, 2);
  assert.ok(kind.host.querySelector('rect'));
  const gone = await mountWith(null, labels);
  assert.equal(gone.asked[1], '/api/projects/4/images/abc/labels');
  assert.ok(gone.host.querySelector('rect'));
});
