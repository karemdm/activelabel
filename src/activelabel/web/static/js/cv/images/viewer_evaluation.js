// @ts-check
/* What an evaluation found on one of its worst images (#2545), in the lightbox the gallery opens from "See the worst
   images": for objects (boxes and polygons) the predictions the model got right (green), the false positives (red) and
   the objects of the person it missed (amber), drawn over the image with the counts and the confidence of each; for
   a classification the real class, the predicted one and its confidence. Other kinds, or an image the result has
   nothing on, show the annotations as usual. */
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { score } from './grid.js';
import { annotationLayer, mountAnnotations, shapesOf, toggleButton } from './viewer_labels.js';

/** The colour of each kind of object (the tokens follow the theme). */
export const STATUS_COLOUR = { tp: 'var(--success)', fp: 'var(--danger)', fn: 'var(--warning)' };
/** The statuses in the order the legend lists them. */
const STATUSES = ['tp', 'fp', 'fn'];

/**
 * The shapes to draw for the objects of an image of an evaluation: a prediction is dashed and says its confidence
 * (it is drawn as a pre-annotation), an object the model missed is solid; the colour is the status.
 * @param {{status: string, label: string, score: number|null, bbox?: number[], polygons?: number[][][]}[]} boxes
 *   The objects of the image (the API's `note.boxes`).
 * @returns {object[]} The shapes (see `shapesOf`), each with its `status`.
 */
export function evaluationShapes(boxes) {
  const labels = boxes.map((b) => ({ label: b.label, bbox: b.bbox, polygons: b.polygons, ...(typeof b.score === 'number' ? { score: b.score } : {}) }));
  return shapesOf(labels, [], null, [], {}).map((shape, i) => ({ ...shape, status: boxes[i].status, colour: STATUS_COLOUR[boxes[i].status], swatch: STATUS_COLOUR[boxes[i].status] }));
}

/**
 * How many objects there are of each status.
 * @param {{status: string}[]} boxes The objects of the image.
 * @returns {Record<string, number>} The count of `tp`, `fp` and `fn`.
 */
export function statusCounts(boxes) {
  const counts = { tp: 0, fp: 0, fn: 0 };
  for (const b of boxes) counts[b.status] += 1;
  return counts;
}

/**
 * The key to the colours: one line per status that has objects, with a swatch, its name and its count.
 * @param {Record<string, number>} counts The count of each status.
 * @returns {HTMLElement} The list.
 */
function statusLegend(counts) {
  return el('ul', { class: 'lb-legend lb-eval-legend' }, ...STATUSES.filter((s) => counts[s]).map((s) =>
    el('li', { 'data-status': s },
      el('span', { class: 'lb-swatch', style: `--c:${STATUS_COLOUR[s]}`, 'aria-hidden': 'true' }),
      el('span', { class: 'lb-legend-name' }, t(`lightbox.eval_${s}`)),
      el('span', { class: 'muted' }, `× ${counts[s]}`))));
}

/**
 * What the model said on an image of a classification: the real class, its class and the confidence.
 * @param {{truth?: string, prediction?: string|null, score?: number|null}} note The note of the image.
 * @returns {HTMLElement} The list of facts.
 */
function classFacts(note) {
  return el('dl', { class: 'facts compact' },
    el('div', null, el('dt', null, t('md.eval_worst_truth')), el('dd', { translate: 'no' }, note.truth || '–')),
    el('div', null, el('dt', null, t('md.eval_worst_pred')), el('dd', { translate: 'no' }, note.prediction || t('md.eval_none'))),
    typeof note.score === 'number' ? el('div', null, el('dt', null, t('md.eval_worst_score')), el('dd', null, score(note.score))) : null);
}

/**
 * Draws the answer of the evaluation for an image of objects or a classification.
 * @param {{kind: string, note: any}} found The API's answer.
 * @param {number} model The model.
 * @param {number|string} projectId The project.
 * @param {HTMLElement} host The layer over the image.
 * @param {HTMLElement} panel The side panel.
 * @returns {boolean} Whether the kind of evaluation is one this draws.
 */
function show(found, model, projectId, host, panel) {
  const { kind, note } = found;
  const title = el('h3', null, t('lightbox.eval_title', { n: model }));
  if (kind === 'classification') {
    fill(panel, title, classFacts(note));
    return true;
  }
  if (!['detection', 'segmentation'].includes(kind) || !Array.isArray(note.boxes)) return false;
  const counts = statusCounts(note.boxes);
  fill(host, annotationLayer(evaluationShapes(note.boxes)));
  fill(panel,
    el('div', { class: 'lb-annots-head' }, title, toggleButton(host, projectId)),
    statusLegend(counts),
    el('p', { class: 'muted small lb-pre-key' }, t('lightbox.eval_key')));
  return true;
}

/**
 * Reads what the evaluation of a model found on an image and draws it: the layer into `host`, the counts and the key
 * into `panel`. Where there is nothing to draw (another kind of evaluation, an image the result no longer lists, a
 * failure) the annotations of the image are shown instead.
 * @param {number|string} projectId The project.
 * @param {number} model The model.
 * @param {string} imageId The image.
 * @param {HTMLElement} host The layer over the image.
 * @param {HTMLElement} panel The side panel.
 * @param {(() => void)|null} [onListed] Called once the panel lists the objects of the image.
 * @returns {AbortController} Aborts the reading (moving to another image does).
 */
export function mountEvaluation(projectId, model, imageId, host, panel, onListed = null) {
  const controller = new AbortController();
  const plain = () => {
    const inner = mountAnnotations(projectId, imageId, host, panel, onListed);
    controller.signal.addEventListener('abort', () => inner.abort());
  };
  api('GET', `/projects/${projectId}/models/${model}/evaluation/images/${encodeURIComponent(imageId)}`, { signal: controller.signal })
    .then((found) => { if (show(found, model, projectId, host, panel)) { if (onListed && found.kind !== 'classification') onListed(); } else plain(); })
    .catch((err) => { if (!err || err.name !== 'AbortError') plain(); });
  return controller;
}
