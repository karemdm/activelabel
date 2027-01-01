// @ts-check
/* Evaluating a saved model on one part of a dataset version (#611): the "Evaluate" button of a model card, the
 * progress while it runs and, once done, the metrics, the metrics of each class, the confusion matrix and the way
 * to the worst images and to the FiftyOne App (Model Evaluation panel). The job runs in the global queue like the
 * similarity map; the result is kept per model. The button opens a dialog (#1762) that chooses the data version, its
 * part and test-time augmentation (#325: the model also predicts on the mirror image of every image, about twice as
 * long; the result says so). The worst images are listed with what the model said on each. An evaluation canceled or
 * cut by closing the app keeps what it predicted: Retomar goes on with the images left (#3437). */
import { api } from '../../shell/api.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { el, icon } from '../../shell/dom.js';
import { resumeButton } from '../../shell/resume_button.js';
import { setUnavailable, whenOn } from '../../shell/unavailable.js';
import { fmtDateTime, fmtMetric, nf3, num, t, tn } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { isActiveJob } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { confusionGrid } from '../training/confusion_grid.js';
import { alertText } from '../training/training_state.js';
import { FLOOR, classReading, readingNode, readingOf, shortMark } from '../training/metric_ci.js';
import { partName } from '../common/names.js';
import { openEvaluate } from './model_evaluate_dialog.js';
import { isImported } from './model_package.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';

/**
 * The line that says where an evaluation is: its place in the queue (#1762), its phase.
 * @param {{status?: string, queue_position?: number|null, phase?: string, total?: number, done?: number, message?: string}} state
 *   The evaluation of a model.
 * @returns {string} The line ('' when it is not running).
 */
export function statusText(state) {
  if (state.status === 'queued') return queuedText(state);
  if (state.status !== 'running') return '';
  if (state.phase === 'predicting' && state.total) return tn('md.eval_predicting', state.total, { done: num(state.done || 0) });
  if (state.phase === 'fiftyone') return t('md.eval_fiftyone');
  if (state.message && state.message.startsWith('train_env_install:')) return t('md.installing', { pkg: state.message.split(':')[1] });
  return t('md.eval_environment');
}

/**
 * What the predictions of an evaluation had to reach to count: every one of them (a detector, as in its training
 * run), or a minimum confidence. Empty for a result saved before the threshold was recorded, and for objects counted
 * at a threshold (#1761), which `thresholdText` tells.
 * @param {{confidence?: number, kind?: string, metrics?: {threshold?: number}}} r The result of an evaluation.
 * @returns {string} The text, or ''.
 */
export function confidenceText(r) {
  if (typeof r.confidence !== 'number' || ['classification', 'regression', 'semantic'].includes(r.kind)) return ''; // one class per image (#2360), a value, or a class per pixel
  if (r.metrics && typeof r.metrics.threshold === 'number') return '';
  return r.confidence > 0 ? t('md.eval_conf_from', { c: nf3.format(r.confidence) }) : t('md.eval_conf_all');
}

/**
 * The confidence the precision, recall, F1, counts, classes and matrix of objects were counted at, and where it comes
 * from (#1761); the mAP uses every prediction. Empty for a result saved before.
 * @param {{metrics?: {threshold?: number, threshold_source?: string}}} r The result of an evaluation.
 * @returns {string} The text, or ''.
 */
export function thresholdText(r) {
  const m = r.metrics || {};
  if (typeof m.threshold !== 'number') return '';
  const source = t(m.threshold_source === 'validation' ? 'md.eval_threshold_validation' : 'md.eval_threshold_default');
  return t('md.eval_threshold', { c: nf3.format(m.threshold), source });
}

/**
 * The part an evaluation was made on, in words: "Test of version 3" (a K-fold validation part: "Fold 1 of ..."; a task:
 * "Task Field", #4204).
 * @param {{part: string, version: number|null, fold?: number|null, version_deleted?: boolean, task?: number, task_name?: string}} r The result of an evaluation.
 * @returns {string} The text ("... (deleted)" when the version was deleted).
 */
export function whereText(r) {
  if (r.part === 'task') return t('md.eval_where_task', { task: r.task_name || `#${r.task}` });   // #4204
  const part = r.fold != null && r.part !== 'test' ? t('ds.fold', { n: r.fold + 1 }) : partName(r.part);
  return t(r.version_deleted ? 'md.eval_where_deleted' : 'md.eval_where', { part, version: r.version }); // #1827
}

/** Below this many images a result changes a lot with one image more or less (the training warns at the same size). */
export const FEW_IMAGES = 10;

/**
 * The warning of a result measured on few images (#2360), or null.
 * @param {{images?: number}} r The result of an evaluation.
 * @returns {HTMLElement|null} The warning.
 */
export function fewImagesNote(r) {
  if (!r.images || r.images >= FEW_IMAGES) return null;
  return el('p', { class: 'md-eval-few', role: 'note' }, icon('warning', 14), el('span', null, tn('md.eval_few_images', r.images)));
}

/**
 * The alerts of a result (#2818): the test part shares near-identical images with other parts, so its score is optimistic.
 * They read as the alerts of the runs and the versions.
 * @param {{alerts?: {code: string, params?: object}[]}} r The result of an evaluation.
 * @returns {HTMLElement[]} One note per alert.
 */
export function leakNotes(r) {
  return (r.alerts || []).map((a) => el('p', { class: 'md-eval-few', role: 'note' }, icon('warning', 14), el('span', null, alertText(a))));
}

/**
 * The main numbers of a result, as the `[label, value]` pairs of the cards.
 * @param {Record<string, any>} result The result of an evaluation (`kind`, `metrics`).
 * @returns {Array<Array<*>>} The label and the value of each card.
 */
export function mainMetrics(result) {
  const m = result.metrics || {};
  if (result.kind === 'classification') {
    return [[t('tr.metric.accuracy'), m.accuracy], [t('tr.metric.macro_f1'), m.macro_f1]];
  }
  if (result.kind === 'regression') { // one target: its errors in its unit; several: the mean of the normalized ones (#960)
    const own = m.mae != null ? [[t('tr.metric.mae'), m.mae], [t('tr.metric.rmse'), m.rmse]] : [];
    // the normalized RMSE chooses a training of several targets (#2598); evaluations made before it have none
    const rmse = m.rmse_norm != null ? [[t('tr.metric.rmse_norm'), m.rmse_norm]] : [];
    return [...own, ...rmse, [t('tr.metric.mae_norm'), m.mae_norm], [t('tr.metric.r2'), m.r2]];
  }
  if (result.kind === 'keypoints') return [[t('md.eval_oks'), m.oks], [t('md.eval_found'), m.found]];   // #960
  if (result.kind === 'semantic') return [[t('tr.metric.miou'), m.miou], [t('tr.metric.dice'), m.dice], [t('tr.metric.pixel_accuracy'), m.pixel_accuracy]]; // #1760
  return [[t('tr.metric.precision'), m.precision], [t('tr.metric.recall'), m.recall], [t('tr.metric.f1'), m.f1], [t('tr.metric.map50_95'), m.map]];
}

/**
 * The cards with the main metrics of an evaluation.
 * @param {any} result The result.
 * @returns {HTMLElement} The list.
 */
export function metricCards(result) {
  /* each with its interval and n (#4102): the accuracy, the first card of a classification, is a share of the images */
  const share = (i) => (result.kind === 'classification' && i === 0 ? result.images : null);
  return el('dl', { class: 'tr-stats md-eval-stats' }, ...mainMetrics(result).map(([label, value], i) =>
    el('div', { class: 'tr-stat' }, el('dt', null, label), el('dd', null, value == null ? '–' : readingNode(readingOf(value, result.images, { share: share(i) }))))));
}

/**
 * The classes in the order of the project (the one of the confusion matrix, #1762); a class it no longer has goes last.
 * @template {{class: string}} T
 * @param {T[]} rows The rows of the classes.
 * @param {string[]} order The classes of the project.
 * @returns {T[]} The same rows in that order.
 */
function projectOrder(rows, order) {
  const rank = (c) => { const at = order.indexOf(c); return at < 0 ? order.length : at; };
  return rows.map((row, i) => ({ row, i })).sort((a, b) => rank(a.row.class) - rank(b.row.class) || a.i - b.i).map((x) => x.row);
}

/**
 * The cell that opens the wrong images of a class in Images (#4107), or says it has none.
 * @param {any} row The row of the class.
 * @param {string[]|undefined} ids The ids of its wrong images.
 * @param {(ids: string[], cls: string) => void} open Opens them in the gallery.
 * @returns {HTMLElement} The cell.
 */
function errorsCell(row, ids, open) {
  if (!row.support && !(ids && ids.length)) return el('td', null);
  if (!ids || !ids.length) return el('td', { class: 'muted' }, t('md.eval_no_errors'));
  const label = tn('md.eval_show_errors_title', ids.length, { class: row.class });
  return el('td', null, el('button', { type: 'button', class: 'btn small', 'data-act': 'eval-errors', title: label, 'aria-label': label, onclick: () => open(ids, row.class) },
    t('md.eval_show_errors', { n: num(ids.length) })));
}

/**
 * The table with the metrics of each class, in the order of the project, each row with its Show errors (#4107).
 * @param {any[]} rows The rows of the classes.
 * @param {string} kind The kind of evaluation.
 * @param {string[]} [order] The classes of the project.
 * @param {{byClass: Record<string, string[]>, open: (ids: string[], cls: string) => void}|null} [errors] The wrong
 *   images of each class and what opens them; null for a result saved before #4107 (no column).
 * @returns {HTMLElement|null} The table, or null without classes.
 */
export function classTable(rows, kind, order = [], errors = null) {
  if (!rows.length) return null;
  /* a class with no image in the part has nothing to find: "—", and it stays out of the macro F1 (#2360) */
  const score = (r, k) => (r.support === 0 || r[k] == null ? '—' : readingNode(classReading(r, k), { n: false }));   // #4102
  const empty = kind === 'classification' && rows.some((r) => r.support === 0);
  const short = (r) => r.support > 0 && r.support < FLOOR;   // marked, in its place (#4102)
  return el('div', { class: errors ? 'tr-block md-eval-classes has-errors' : 'tr-block md-eval-classes' },
    el('h4', null, t('md.eval_classes')),
    el('div', { class: 'tr-table-wrap md-eval-scroll' }, el('table', { class: 'tr-table', 'aria-label': t('md.eval_classes') },
      el('thead', null, el('tr', null,
        el('th', { scope: 'col' }, t('md.eval_class')), el('th', { scope: 'col' }, t('tr.metric.precision')),
        el('th', { scope: 'col' }, t('tr.metric.recall')), el('th', { scope: 'col' }, t('tr.metric.f1')), el('th', { scope: 'col' }, kind === 'detection' ? t('tr.support.objects') : t('md.eval_support_images')),
        errors ? el('th', { scope: 'col' }, t('md.eval_errors')) : null)),
      el('tbody', null, ...projectOrder(rows, order).map((r) => el('tr', { class: short(r) ? 'is-short' : null },
        el('th', { scope: 'row', title: r.class }, r.class, short(r) ? shortMark(r.support) : null),
        el('td', null, score(r, 'precision')), el('td', null, score(r, 'recall')), el('td', null, score(r, 'f1')), el('td', null, num(r.support)),
        errors ? errorsCell(r, errors.byClass[r.class], errors.open) : null))))),
    empty ? el('p', { class: 'muted tr-note' }, t('md.eval_no_images_class')) : null);
}

/**
 * The table with the IoU, Dice and pixels of the background and of each class of a semantic segmentation (#1760).
 * @param {Record<string, any>[]|null|undefined} rows The row of each class (`class`, `iou`, `dice`, `support`).
 * @returns {HTMLElement|null} The table, or null without rows.
 */
export function pixelTable(rows) {
  if (!rows || !rows.length) return null;
  const heads = [t('md.eval_class'), t('tr.metric.iou'), t('tr.metric.dice'), t('tr.support.pixels')];
  return el('div', { class: 'tr-block md-eval-classes' },
    el('h4', null, t('md.eval_classes')),
    el('div', { class: 'tr-table-wrap md-eval-scroll' }, el('table', { class: 'tr-table', 'aria-label': t('md.eval_classes') },
      el('thead', null, el('tr', null, ...heads.map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', null, ...rows.map((r) => {
        const name = r.class === 'background' ? t('px.background') : r.class;
        return el('tr', null, el('th', { scope: 'row' }, name),
          el('td', null, fmtMetric(r.iou)), el('td', null, fmtMetric(r.dice)), el('td', null, num(r.support)));
      })))));
}

/**
 * The table with the errors of each target of a regression evaluation (#960), in the order of the project.
 * @param {Record<string, any>[]|null|undefined} rows The row of each target (`target`, `mae`, `rmse`, `r2`, `images`...).
 * @returns {HTMLElement|null} The table, or null without rows.
 */
export function targetTable(rows) {
  if (!rows || !rows.length) return null;
  const norm = rows.some((r) => r.rmse_norm != null);   // older evaluations have no normalized RMSE
  const heads = [t('md.eval_target'), t('tr.metric.mae'), t('tr.metric.rmse'), t('tr.metric.r2'), ...(norm ? [t('tr.metric.rmse_norm')] : []), t('tr.metric.mae_norm'), t('md.eval_support_images')];
  return el('div', { class: 'tr-block md-eval-classes' },
    el('h4', null, t('md.eval_targets')),
    el('div', { class: 'tr-table-wrap md-eval-scroll' }, el('table', { class: 'tr-table', 'aria-label': t('md.eval_targets') },
      el('thead', null, el('tr', null, ...heads.map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', null, ...rows.map((r) => el('tr', null,
        el('th', { scope: 'row', title: r.target }, r.target),
        el('td', null, fmtMetric(r.mae)), el('td', null, fmtMetric(r.rmse)), el('td', null, r.r2 == null ? '–' : fmtMetric(r.r2)),
        norm ? el('td', null, fmtMetric(r.rmse_norm)) : null, el('td', null, fmtMetric(r.mae_norm)), el('td', null, num(r.images))))))));
}

/**
 * The classes of the matrix in the order of the project (the one of the confusion matrix of a training), not by frequency:
 * rows and columns move together, the extra last ones stay last.
 * @param {string[]} classes The classes the server chose (the most frequent first).
 * @param {number[][]} matrix The matrix, with the extra rows and columns after the classes.
 * @param {string[]} order The classes in the order of the project.
 * @returns {{classes: string[], matrix: number[][]}} The same matrix with the classes in that order.
 */
export function inProjectOrder(classes, matrix, order) {
  const rank = (c) => { const at = order.indexOf(c); return at < 0 ? order.length : at; };
  const perm = classes.map((_, i) => i).sort((a, b) => rank(classes[a]) - rank(classes[b]) || a - b);
  const all = [...perm, ...matrix.map((_, i) => i).filter((i) => i >= classes.length)];
  return { classes: perm.map((i) => classes[i]), matrix: all.map((i) => all.map((j) => (matrix[i] || [])[j])) };
}

/**
 * The confusion matrix (real class in rows, predicted in columns); `other` and `missing` are the extra last ones.
 * `order`: the classes of the project, which gives the order of the rows (as in the matrix of a training).
 * @param {Record<string, any>} confusion The confusion of the result (`classes`, `matrix`, `other`, `missing`, `background`).
 * @param {string} [kind] The kind of evaluation.
 * @param {string[]} [order] The classes of the project.
 * @returns {HTMLElement|null} The matrix, or null when it is empty.
 */
export function confusionTable(confusion, kind = 'detection', order = []) {
  const ordered = confusion.matrix && order.length ? inProjectOrder(confusion.classes || [], confusion.matrix, order) : { classes: [...(confusion.classes || [])], matrix: confusion.matrix || [] };
  const names = ordered.classes;
  if (confusion.other) names.push(t('md.eval_other_classes'));
  if (confusion.missing) names.push(t('md.eval_none'));
  if (confusion.background) names.push(t('px.background')); // a semantic segmentation (#1760): its pixels
  const matrix = ordered.matrix;
  if (!names.length || !matrix.length) return null;
  return el('div', { class: 'tr-block md-eval-matrix' },
    el('h4', null, t('tr.confusion')),
    el('p', { class: 'muted tr-note' }, t('tr.confusion_help'), confusion.missing ? ` ${t(kind === 'classification' ? 'md.eval_none_help_class' : 'md.eval_none_help')}` : ''),
    confusionGrid(names, matrix, names.map((_, i) => i)));
}

/** The worst images listed in the result; the button shows them all in the gallery. */
export const WORST_SHOWN = 8;

/**
 * The columns of the worst images of a kind of evaluation: their headers and how each note fills them.
 * @param {string} kind The kind of evaluation.
 * @returns {[string, (note: any) => string][]} The columns after the image.
 */
function worstColumns(kind) {
  const score = (v) => (v == null ? '–' : fmtMetric(v));
  if (kind === 'classification') {
    return [[t('md.eval_worst_truth'), (n) => n.truth || '–'], [t('md.eval_worst_pred'), (n) => n.prediction || t('md.eval_none')], [t('md.eval_worst_score'), (n) => score(n.score)]];
  }
  if (kind === 'detection') return [[t('md.eval_worst_fp'), (n) => num(n.fp || 0)], [t('md.eval_worst_fn'), (n) => num(n.fn || 0)]];
  if (kind === 'regression') return [[t('md.eval_worst_error'), (n) => score(n.error)]];
  if (kind === 'keypoints') return [[t('md.eval_oks'), (n) => score(n.oks)]];
  return [[t('tr.metric.miou'), (n) => score(n.miou)]];
}

/**
 * The first worst images of a result, each with what the model said on it (#1762); null for a result saved before.
 * @param {{kind: string, worst?: string[], worst_notes?: Record<string, {name?: string}>}} r The result (each note may name its image).
 * @param {(id: string) => string} thumb The address of an image's thumbnail.
 * @returns {HTMLElement|null} The table.
 */
export function worstTable(r, thumb) {
  const notes = r.worst_notes;
  const ids = (r.worst || []).filter((id) => notes && notes[id]).slice(0, WORST_SHOWN);
  if (!ids.length) return null;
  const cols = worstColumns(r.kind);
  return el('div', { class: 'tr-block md-eval-worst' },
    el('h4', null, t('md.eval_worst_title')),
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table', 'aria-label': t('md.eval_worst_title') },
      el('thead', null, el('tr', null, el('th', { scope: 'col' }, t('md.eval_worst_image')), ...cols.map(([h]) => el('th', { scope: 'col' }, h)))),
      el('tbody', null, ...ids.map((id) => el('tr', null,
        el('td', null, el('img', { class: 'md-eval-thumb', src: thumb(id), alt: notes[id].name || '', loading: 'lazy', title: notes[id].name || id })),
        ...cols.map(([, value]) => el('td', null, value(notes[id])))))))),
    (r.worst || []).length > ids.length ? el('p', { class: 'muted tr-note' }, t('md.eval_worst_more', { n: ids.length, total: num(r.worst.length) })) : null);
}

/**
 * What the store of evaluations keeps.
 *
 * @typedef {object} EvaluationCache
 * @property {number|string} projectId The project.
 * @property {() => void} onChange Redraws.
 * @property {Map<number, {status?: string, job?: string, active?: number|null, result?: object, error?: string}>} states The evaluation of each model number.
 * @property {number|null} activeModel The model being evaluated now.
 * @property {((n: number) => Promise<void>)|null} loadOneFn Reads the evaluation of one model (set once the store exists).
 */

/**
 * The state of the evaluations of a project's models: loaded once, and again while one runs. `onChange` redraws.
 * @param {number|string} projectId The project.
 * @param {() => void} onChange Redraws what shows the evaluations.
 * @returns {{projectId: number|string, get: (n: number) => Record<string, any>, active: () => number|null, setActive: (n: number|null|undefined) => void, signature: () => string, busy: () => boolean, sync: (numbers: number[]) => Promise<void>, start: (n: number, body?: object) => Promise<void>, resume: (n: number) => Promise<void>, cancel: (n: number) => Promise<void>}} The store.
 */
export function evaluationStore(projectId, onChange) {
  /** @type {EvaluationCache} */
  const cache = { projectId, onChange, states: new Map(), activeModel: null, loadOneFn: null };
  cache.loadOneFn = (n) => loadOne(cache, n);
  return {
    projectId,
    /**
     * The state of the evaluation of a model.
     * @param {number} n The model number.
     * @returns {Record<string, any>} The state (empty when none was read).
     */
    get: (n) => cache.states.get(n) || {},
    /**
     * The model being evaluated now (any), or null.
     * @returns {number|null} The model number.
     */
    active: () => cache.activeModel,
    /**
     * Says which model is being evaluated now, as the list of the models tells it (#1765).
     * @param {number|null|undefined} n The model number, or none.
     */
    setActive(n) { cache.activeModel = n ?? null; },
    /**
     * What the cards show, to know when to draw them again.
     * @returns {string} The signature.
     */
    signature: () => JSON.stringify([...cache.states]) + String(cache.activeModel),
    /**
     * Whether an evaluation is queued or running (the page keeps polling).
     * @returns {boolean} Whether one is.
     */
    busy: () => [...cache.states.values()].some(isActiveJob),
    /**
     * Reads the states of models not read yet and of the running ones; forgets the others (read again when asked).
     * @param {number[]} numbers The numbers of the models of the project.
     * @returns {Promise<void>} Settles when they were read.
     */
    async sync(numbers) {
      for (const n of [...cache.states.keys()]) if (!numbers.includes(n)) cache.states.delete(n);
      await Promise.all(numbers.filter((n) => !cache.states.has(n) || isActiveJob(cache.states.get(n))).map(cache.loadOneFn));
    },
    /**
     * Starts the evaluation of model `n` on what `body` says (the dialog's choice; none: the server's default).
     * @param {number} n The model number.
     * @param {object} [body] The request body.
     * @returns {Promise<void>} Settles when it was asked for.
     */
    async start(n, body = { device: 'auto' }) {
      try {
        keep(cache, n, await api('POST', url(cache, n), { json: body }));
        toast(t('md.eval_started'), 'info', 4000);
      } catch (err) { toastError(err); await loadOne(cache, n); }
      cache.onChange();
    },
    /**
     * Goes on with the stopped evaluation of model `n`: only the images it did not reach are predicted (#3437).
     * @param {number} n The model number.
     * @returns {Promise<void>} Settles when it was asked for.
     */
    async resume(n) {
      try {
        keep(cache, n, await api('POST', `${url(cache, n)}/resume`));
        toast(t('md.eval_started'), 'info', 4000);
      } catch (err) { toastError(err); await loadOne(cache, n); }
      cache.onChange();
    },
    /**
     * Cancels the evaluation of model `n` and reads its state again.
     * @param {number} n The model number.
     * @returns {Promise<void>} Settles when the state was read.
     */
    async cancel(n) {
      try { await cancelById((cache.states.get(n) || {}).job); } catch (err) { toastError(err); }
      await loadOne(cache, n);
      cache.onChange();
    },
  };
}

/**
 * The address of a model's evaluation.
 *
 * @param {EvaluationCache} cache The store's state.
 * @param {number} n The number of the model.
 * @returns {string} The address, under /api.
 */
function url(cache, n) {
  return `/projects/${cache.projectId}/models/${n}/evaluation`;
}
/**
 * Keeps the state an answer gave for a model; every answer says which model is being evaluated now.
 *
 * @param {EvaluationCache} cache The store's state.
 * @param {number} n The number of the model.
 * @param {Record<string, any>|null|undefined} s The answer of the server (`active`: the model being evaluated).
 */
function keep(cache, n, s) {
  cache.states.set(n, s || {});
  cache.activeModel = s && s.active != null ? s.active : null;
}
/**
 * Reads the evaluation of one model (a 404 means it has none).
 *
 * @param {EvaluationCache} cache The store's state.
 * @param {number} n The number of the model.
 * @returns {Promise<void>} Settles when the answer was kept.
 */
async function loadOne(cache, n) {
  try {
    keep(cache, n, await api('GET', url(cache, n)));
  } catch (err) { if (err.status !== 404) toastError(err); }
}

/**
 * The "Evaluate" button of a model card (it opens the choice of version and part), or its progress and Cancel while it runs.
 * @param {any} m The model.
 * @param {ReturnType<typeof evaluationStore>} store The evaluations.
 * @returns {HTMLElement} The button, or the progress.
 */
export function evaluateControl(m, store) {
  const s = store.get(m.number);
  if (isActiveJob(s)) {
    return el('span', { class: 'md-export busy', role: 'status' }, el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), statusText(s),
      el('button', { type: 'button', class: 'btn small', 'data-act': 'eval-cancel', onclick: () => store.cancel(m.number) }, t('md.eval_cancel')));
  }
  const other = store.active() != null && store.active() !== m.number ? store.active() : null;
  const hasResult = !!s.result;
  return setUnavailable(el('button', {
    type: 'button', class: 'btn small', 'data-act': 'evaluate', title: t('md.eval_tooltip'),
    onclick: whenOn((e) => openEvaluate({ projectId: store.projectId, model: m, imported: isImported(m), trigger: e.currentTarget, onStart: (body) => store.start(m.number, body) })),
  }, icon('check', 14), hasResult ? t('md.eval_again') : t('md.evaluate')), other != null, other != null ? t('md.eval_other', { n: other }) : '');
}

/**
 * The "Retomar (N restantes)" button of a model whose evaluation was canceled or cut by closing the app (#3437).
 * @param {any} m The model.
 * @param {ReturnType<typeof evaluationStore>} store The evaluations.
 * @returns {HTMLElement|null} The button; null when there is nothing to go on with.
 */
export function resumeControl(m, store) {
  const s = store.get(m.number);
  if (!s.left || isActiveJob(s)) return null;
  const other = store.active() != null && store.active() !== m.number ? store.active() : null;
  return setUnavailable(resumeButton(tn('md.eval_resume', s.left, { n: num(s.left) }), {
    'data-act': 'eval-resume', title: t('md.eval_resume_reason'), onclick: whenOn(() => store.resume(m.number)),
  }), other != null, other != null ? t('md.eval_other', { n: other }) : '');
}

/**
 * What an evaluation left: the failure or cancellation, or the result with its metrics, tables, worst images and ways on.
 * @param {any} m The model.
 * @param {any} state Its evaluation.
 * @param {{worst?: (ids: string[], n: number) => void, errors?: (ids: string[], n: number, cls: string) => void, openApp?: (result: object, n: number) => unknown, thumb?: (id: string) => string}} ways
 *   What the result can do: show the worst images, or the wrong images of a class (#4107), in the gallery, open the App,
 *   and the address of a thumbnail.
 * @returns {HTMLElement|null} The result, or null when there is nothing to show.
 */
export function evaluationResult(m, state, ways) {
  const r = state.result;
  const notes = [];
  if (state.status === 'failed' && state.error === 'interrupted' && state.left) notes.push(el('p', { class: 'muted' }, t('md.eval_interrupted_kept')));
  else if (state.status === 'failed') notes.push(el('p', { class: 'tr-fail', role: 'alert' }, icon('error', 14), el('span', null, t('md.eval_failed', { error: state.error === 'interrupted' ? t('md.interrupted') : state.error || '' }))));
  if (state.status === 'cancelled') notes.push(el('p', { class: 'muted' }, t(state.left ? 'md.eval_cancelled_kept' : 'md.eval_cancelled')));
  if (!r) return notes.length ? el('div', { class: 'md-eval' }, ...notes) : null;
  const worst = r.worst || [];
  return el('div', { class: 'md-eval', 'aria-label': t('md.eval_title', { n: m.number }) },
    ...notes,
    el('h4', null, t('md.eval_title', { n: m.number })),
    el('p', { class: 'muted' }, [whereText(r), tn('md.eval_images_n', r.images), r.tta ? t('md.eval_with_tta') : '', r.tiles ? t('md.eval_with_tiles', { n: r.tiles }) : '', confidenceText(r), fmtDateTime(r.evaluated)].filter(Boolean).join(' · '),
      (r.unreadable || []).length ? ` · ${tn('md.eval_unreadable_n', r.unreadable.length)}` : ''),
    metricCards(r),
    fewImagesNote(r),
    ...leakNotes(r),
    r.kind === 'detection' && r.metrics ? el('p', { class: 'muted tr-note' }, t('md.eval_counts', { tp: num(r.metrics.tp), fp: num(r.metrics.fp), fn: num(r.metrics.fn) }), thresholdText(r) ? ` ${thresholdText(r)}` : '') : null,
    r.kind === 'keypoints' && r.metrics ? el('p', { class: 'muted tr-note' }, tn('md.eval_poses', r.metrics.poses || 0, { n: num(r.metrics.poses || 0) })) : null,
    r.kind === 'semantic' ? el('p', { class: 'muted tr-note' }, t('md.eval_pixels', { n: num(r.metrics.pixels || 0) })) : null,
    r.kind === 'keypoints' ? null : r.kind === 'regression'
      ? el('div', { class: 'md-eval-grid' }, targetTable(r.targets))
      : el('div', { class: 'md-eval-grid' }, r.kind === 'semantic' ? pixelTable(r.classes) : classTable(r.classes || [], r.kind, m.trained_classes || m.classes || [], r.class_errors && ways.errors ? { byClass: r.class_errors, open: (ids, cls) => ways.errors(ids, m.number, cls) } : null), confusionTable(r.confusion || {}, r.kind, m.trained_classes || m.classes || [])),
    ways.thumb ? worstTable(r, ways.thumb) : null,
    el('div', { class: 'tr-actions md-eval-actions' },
      worst.length
        ? el('button', { type: 'button', class: 'btn small', 'data-act': 'eval-worst', onclick: () => ways.worst(worst, m.number) }, t('md.eval_worst', { n: worst.length }))
        : el('span', { class: 'muted' }, t('md.eval_no_worst')),
      fiftyoneButton(el('button', { type: 'button', class: 'btn small', 'data-act': 'eval-open', onclick: () => ways.openApp(r, m.number) }, t('md.eval_open_fo')))),
    ['regression', 'keypoints', 'semantic'].includes(r.kind) ? el('p', { class: 'muted tr-note' }, t(`md.eval_worst_${r.kind}`)) : null,
    el('p', { class: 'hint' }, t(['regression', 'keypoints', 'semantic'].includes(r.kind) ? `md.eval_fo_hint_${r.kind}` : 'md.eval_fo_hint', { key: `eval_m${m.number}` })));
}

/**
 * Opens the App on the images a model was evaluated on (the saved view the job made). `page` gives {ctx, projectId, jobStarted}.
 * @param {{ctx: Record<string, any>, projectId: number|string, jobStarted?: (job: any) => Promise<void>|void}} page What the page gives.
 * @param {{view?: string}} result The result of the evaluation (`view`: the saved view).
 * @returns {Promise<void>} Settles when the job was asked for.
 */
export async function openApp(page, result) {
  const { ctx, projectId, jobStarted } = page;
  if (sayFiftyoneMissing()) return;
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const job = await api('POST', `/projects/${projectId}/fiftyone`, { json: { view: result.view } });
    if (job && job.id) ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('md.eval_fo_starting'), 'info', 6000);
    if (jobStarted) await jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
