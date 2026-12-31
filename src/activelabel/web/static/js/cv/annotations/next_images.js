// @ts-check
/* Next images, a tab of the Annotations step (#149): the active-learning cycle in one place. It suggests the next
 * images to annotate (the most uncertain for a model, from a pre-annotation run, spread over the similarity map),
 * opens them in Images or in FiftyOne as a new round, orders the review of pre-annotations by confidence, and shows
 * the rounds with the model saved after each (docs/ACTIVE_LEARNING.md). */
import { annotatorPath } from '../annotator/annotator_queue.js';
import { openLightbox } from '../images/lightbox.js';
import { api } from '../../shell/api.js';
import { dataTable, dateCell } from '../../shell/data_table.js';
import { el, fill, icon } from '../../shell/dom.js';
import { explained, fullName } from '../../shell/explained.js';
import { fiftyoneError, fiftyoneMissing, sayFiftyoneMissing } from '../../shell/features.js';
import { fmtMetric, nf2, num, t, tn, tr } from '../../shell/i18n.js';
import { menuButton } from '../../shell/dialogs.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { pager } from '../../shell/pager.js';
import { toast, toastError } from '../../shell/toast.js';
import { emptyState } from '../../shell/widgets.js';
import { can } from '../../shell/capabilities.js';

/** The rounds a page of the table shows (the server's default, #3688). */
const ROUNDS_PAGE = 50;

/** The text of a run in the list: its number, model and task.
 *  @param {{number: number, model: number, model_label: string, task_name: string}} r A run with confidences.
 *  @returns {string} For example "#3 · m2 Faster R-CNN · Task 1". */
export function runText(r) {
  return [`#${r.number}`, [`m${r.model}`, r.model_label].filter(Boolean).join(' '), r.task_name].filter(Boolean).join(' · ');
}

/** The short text of a run in the picker (#2281): the number and the model, so a narrow select does not cut it; the
 *  whole `runText` is its tooltip.
 *  @param {{number: number, model: number, model_label: string}} r A run with confidences.
 *  @returns {string} For example "#3 · Faster R-CNN". */
export function runShortText(r) {
  return [`#${r.number}`, r.model_label || `m${r.model}`].join(' · ');
}

/**
 * The count typed: a whole number from 1 to `most`, or null.
 * @param {string|number} text What was typed.
 * @param {number} most The largest count allowed.
 * @returns {number|null} The count, or null when the text is not valid.
 */
export function parseCount(text, most) {
  const n = Number(String(text).trim());
  return Number.isInteger(n) && n >= 1 && n <= most ? n : null;
}

/**
 * The change of the metric from a round's model to the one saved after it, signed so that + is better.
 * @param {{value: *, after?: {value: *}|null, lower_is_better?: boolean}} entry A round of the table.
 * @returns {number|null} null when either value is missing.
 */
export function gain(entry) {
  const before = entry.value;
  const after = entry.after ? entry.after.value : null;
  if (typeof before !== 'number' || typeof after !== 'number') return null;
  return entry.lower_is_better ? before - after : after - before;
}

/** Kinds of model whose runs list candidate objects: an image can have none. */
const OBJECT_KINDS = ['detection', 'keypoints', 'instance'];
/** Shares of the batch that can be reserved for images without detections. */
const EMPTY_SHARES = [0, 0.1, 0.2, 0.3];

/**
 * How a round chose its images, in words: "Entropy · k-center" or "Diversity only · clusters"
 *  (plus "10 % without detections" when a share was reserved for them).
 * @param {*} entry A round (or the form of a suggestion): run, strategy, diversity and empty_share.
 * @returns {string} The sentence.
 */
export function choiceText(entry) {
  const how = entry.run != null ? tr(`al.strategy.${entry.strategy}`, entry.strategy) : t('al.diversity_only');
  const parts = [how, tr(`al.method.${entry.diversity}`, entry.diversity)];
  if (entry.empty_share > 0) parts.push(t('al.empty_share_text', { pct: num(Math.round(entry.empty_share * 100)) }));
  return parts.join(' · ');
}

/**
 * The state of the Next images block.
 * @typedef {object} NextImagesState
 * @property {{ctx: object, projectId: number, jobStarted: (job: object) => Promise<void>}} page The project page.
 * @property {{openImages: (ids: string[], text: string) => void, preannotate: () => void, train: () => void,
 *   computeMap: (button: HTMLButtonElement) => void, showOnMap?: (ids: string[]) => void}} ways What the block opens.
 * @property {*} ctx The context of the project page (`project`, `openWhenDone`, ...).
 * @property {number} projectId The project.
 * @property {(job: object) => Promise<void>} jobStarted Follows a job the block started.
 * @property {HTMLElement} node The block.
 * @property {HTMLElement} live The polite live region that says what a round found.
 * @property {*} data The last answer of the server (runs, rounds, pool, ...); null before the first read.
 * @property {*} result The images of the last suggestion; null when there is none to show.
 * @property {boolean} busy Whether a suggestion is being computed.
 * @property {{run: number|null, strategy: string, diversity: string, count: string, emptyShare: number,
 *   touched?: boolean, diversityTouched?: boolean}} form The choices of the form.
 * @property {*} roundSort How the table of rounds is sorted; null for the default.
 * @property {number} roundPage The page of the rounds shown (0-based, #3688).
 */

/**
 * The block.
 * @param {NextImagesState['page']} page The project page.
 * @param {NextImagesState['ways']} ways What the block opens: `openImages(ids, text)`, `preannotate()`, `train()`, `computeMap(button)`.
 * @returns {{node: HTMLElement, load: () => Promise<void>}} The block and the function that reads its state.
 */
export function nextImagesBlock(page, ways) {
  /** @type {NextImagesState} */
  const block = {
    page, ways, roundSort: null, roundPage: 0,
    ctx: page.ctx,
    projectId: page.projectId,
    jobStarted: page.jobStarted,
    node: el('div', { class: 'al' }),
    live: el('p', { class: 'sr-only', 'aria-live': 'polite' }),
    data: null,
    result: null,
    busy: false,
    form: { run: null, strategy: '', diversity: 'none', count: '', emptyShare: 0 },
  };
  draw(block);
  return { node: block.node, load: () => load(block) };
}

/** @param {NextImagesState} block */
function runOf(block) {
  return (block.data.runs || []).find((r) => r.number === block.form.run) || null;
}
/** @param {NextImagesState} block */
function hasObjects(block) {
  return OBJECT_KINDS.includes((runOf(block) || {}).kind);
}
/** @param {NextImagesState} block */
function canFiftyone(block) {
  return !fiftyoneMissing() && can(block.ctx.project, 'fiftyone_edit');
}
/** @param {NextImagesState} block */
async function load(block) {
  try {
    block.data = await api('GET', `/projects/${block.projectId}/active-learning${block.roundPage ? `?offset=${block.roundPage * ROUNDS_PAGE}` : ''}`);
    const last = Math.max(0, Math.ceil((block.data.rounds_total || 0) / ROUNDS_PAGE) - 1);
    if (block.roundPage > last) { block.roundPage = last; await load(block); return; }   // the rounds of the page are gone
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return;
  }
  if (block.form.run != null && !runOf(block)) block.form.run = null;
  if (block.form.run == null && block.data.runs.length && !block.form.touched) block.form.run = block.data.runs[0].number;
  const run = runOf(block);
  if (run && !run.strategies.includes(block.form.strategy)) block.form.strategy = run.strategies[0] || '';
  block.form.diversity = pickDiversity(block);
  if (!block.form.count) block.form.count = String(block.data.default_count);
  draw(block);
}
/** Whether a diversity method can be used with the similarity map the project has: `typical` needs its clusters,
 *  the others its embeddings, and `none` a run to rank by.
 *  @param {NextImagesState} block
 *  @param {string} method The diversity method: `typical`, `kcenter`, `none`, ...
 *  @returns {boolean} True when it can be used. */
function usable(block, method) {
  if (method === 'none') return block.form.run != null;
  return method === 'typical' ? !!block.data.clusters : !!block.data.embeddings;
}
/** The diversity to show: the one chosen if it can be used, else the best the map allows (typical per cluster, then
 *  k-center, then none).
 *  @param {NextImagesState} block
 *  @returns {string} The method to show. */
function pickDiversity(block) {
  if (block.form.diversityTouched && usable(block, block.form.diversity)) return block.form.diversity;
  return ['typical', 'kcenter'].find((m) => usable(block, m)) || 'none';
}
/** The help under the diversity: of the method chosen, and why `typical` or the whole group is off, with the link to the map.
 *  @param {NextImagesState} block */
function diversityHint(block) {
  const reason = !block.data.embeddings ? t('al.needs_map') : !block.data.clusters ? t('al.needs_clusters') : '';
  return el('span', null, block.data.embeddings ? tr(`al.method_help.${block.form.diversity}`, '') : '', reason ? ` ${reason} ` : '',
    reason ? el('a', { href: '#curation', id: 'al-go-map' }, t('al.go_map')) : null);
}
/** What keeps the suggestion from running, or null.
 *  @param {NextImagesState} block */
function blocker(block) {
  if (!block.data.pool) return t('al.all_done');
  if (block.form.run == null && !block.data.embeddings) return t('al.needs_something');
  if (block.form.run == null && block.form.diversity === 'none') return t('al.needs_diversity');
  if (parseCount(block.form.count, block.data.max_count) == null) return t('error.al_count_invalid', { most: num(block.data.max_count) });
  return null;
}
/** @param {NextImagesState} block */
async function suggest(block) {
  block.busy = true;
  draw(block);
  try {
    const share = hasObjects(block) ? { empty_share: block.form.emptyShare } : {};
    block.result = await api('POST', `/projects/${block.projectId}/active-learning/suggest`, { json: {
      run: block.form.run, strategy: block.form.strategy, diversity: block.form.diversity, count: parseCount(block.form.count, block.data.max_count), ...share,
    } });
    block.result.choice = { run: block.form.run, strategy: block.result.strategy, diversity: block.form.diversity, ...(block.result.empty_share > 0 ? { empty_share: block.result.empty_share } : {}) };
    block.live.textContent = tn('al.result', block.result.items.length, { pool: num(block.result.pool) });
  } catch (err) {
    if (err.code === 'similarity_map_needed') { toast(t('al.needs_clusters_error'), 'error', 8000); load(block); } else toastError(err);
  }
  block.busy = false;
  draw(block);
}
/** Keeps the batch as a round (the same batch twice is one round) and gives it back.
 *  @param {NextImagesState} block */
async function startRound(block) {
  const answer = await api('POST', `/projects/${block.projectId}/active-learning/rounds`, { json: {
    images: block.result.items.map((x) => x.id), reasons: block.result.items.map((x) => x.reason ?? null), ...block.result.choice,
  } });   // the reasons mark the tiles of "Most useful first" in the annotator (#4075)
  if (answer.new) toast(t('al.round_started', { n: answer.round.number }), 'success', 4000);
  load(block);
  return answer.round;
}
/** @param {NextImagesState} block */
async function openInImages(block) {
  try {
    const round = await startRound(block);
    block.ways.openImages(round.images, tn('al.chip_round', round.images.length, { round: round.number }));
  } catch (err) { toastError(err); }
}
/** @param {NextImagesState} block */
async function sendToFiftyone(block) {
  if (sayFiftyoneMissing()) return;
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const round = await startRound(block);
    const started = await api('POST', `/projects/${block.projectId}/annotate`, { json: { tool: 'fiftyone', scope: 'selected', ids: round.images } });
    if (started && started.id) block.ctx.openWhenDone.set(started.id, tab); else dropTab(tab);
    toast(t('al.fo_started'), 'info', 4000);
    await block.jobStarted(started);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/** Opens the annotator on the queue of one round (only its images, in the order they were chosen); its Back returns to Rounds.
 *  @param {NextImagesState} block
 *  @param {number} number The number of the round.
 *  @returns {void} */
function annotateAt(block, number) {
  window.location.assign(annotatorPath(block.projectId, { round: number }, false, 'annotations/rounds'));
}
/** @param {NextImagesState} block */
async function annotateInApp(block) {
  try {
    annotateAt(block, (await startRound(block)).number);
  } catch (err) { toastError(err); }
}
/**
 * Opens the images of a round in the gallery.
 * @param {NextImagesState} block
 * @param {{number: number}} entry The round.
 * @returns {Promise<void>}
 */
async function openRound(block, entry) {
  try {
    const round = await api('GET', `/projects/${block.projectId}/active-learning/rounds/${entry.number}`);
    block.ways.openImages(round.images, tn('al.chip_round', round.images.length, { round: round.number }));
  } catch (err) { toastError(err); }
}
/** Opens the Explore map with the images of a batch (a suggestion not yet kept, or a round) as the selection.
 *  @param {NextImagesState} block
 *  @param {string[]} ids The ids of the images.
 *  @returns {void} */
function showOnMap(block, ids) {
  block.ways.showOnMap(ids);
}
/**
 * Opens the Explore map with the images of a round as the selection.
 * @param {NextImagesState} block
 * @param {{number: number}} entry The round.
 * @returns {Promise<void>}
 */
async function openRoundOnMap(block, entry) {
  try {
    showOnMap(block, (await api('GET', `/projects/${block.projectId}/active-learning/rounds/${entry.number}`)).images);
  } catch (err) { toastError(err); }
}
/**
 * A form field: label, control and optional hint tied to it.
 * @param {string} id The id of the control.
 * @param {string} label The label.
 * @param {HTMLElement} control The control.
 * @param {string|null} hint The hint.
 * @returns {HTMLElement} The field.
 */
function field(id, label, control, hint) {
  return el('div', { class: 'field' }, el('label', { for: id }, label), control, hint ? el('p', { class: 'hint', id: `${id}-hint` }, hint) : null);
}
/** Whether nothing yet ranks the images: no similarity map and no pre-annotation with confidences.
 *  @param {NextImagesState} block */
function missingPrerequisite(block) {
  return !block.data.embeddings && !block.data.runs.length;
}
/** The single panel shown instead of the form while nothing ranks the images: what is missing and the two ways to fix it.
 *  @param {NextImagesState} block */
function prerequisiteNode(block) {
  return el('div', { class: 'al-missing', id: 'al-missing' },
    el('p', null, missingText(block)),
    el('div', { class: 'pre-actions' }, ...prerequisiteButtons(block)));
}
/** What is missing, as a sentence: the way to rank the images; "to begin, annotate some yourself" only while none is annotated (#3041).
 *  @param {NextImagesState} block */
function missingText(block) {
  if (needsTraining(block)) return t('al.missing_train');
  return t(block.data.annotated > 0 ? 'al.missing_annotated' : 'al.missing');
}
/** A regression project that has no trained model yet: there is no public model to pre-annotate with, so the way
 *  to rank by uncertainty is to train one first (#2358).
 *  @param {NextImagesState} block */
function needsTraining(block) {
  return can(block.ctx.project, 'numeric_targets') && block.ctx.modelCount === 0;
}
/** The one control that opens Training, for a regression project with no model (#2358); the empty state and the form
 *  use this same button, never two of them (#3958).
 *  @param {NextImagesState} block
 *  @returns {HTMLElement} The button. */
function trainButton(block) {
  return el('button', { type: 'button', class: 'btn', id: 'al-go-train', onclick: block.ways.train }, t('al.train'));
}
/** The button that fixes it: compute the map (the primary one) and, when a regression project has no model, train one.
 *  Pre-annotating and annotating in the app are tabs just above: the text names them, no button repeats them (#3542).
 *  @param {NextImagesState} block */
function prerequisiteButtons(block) {
  return [
    el('button', { type: 'button', class: 'btn primary', id: 'al-compute-map', onclick: (e) => block.ways.computeMap(e.currentTarget) }, t('al.compute_map')),
    needsTraining(block) ? trainButton(block) : null,
  ].filter(Boolean);
}
/**
 * The count was edited. The block is drawn again only when the count became valid or invalid (the button and the
 * hint depend on it): the change fires on the mousedown that leaves the field, and drawing the button again then
 * made the first click on "Suggest images" go nowhere (#3638).
 * @param {NextImagesState} block
 * @param {string} value The text of the field.
 * @returns {void}
 */
function countChanged(block, value) {
  const was = parseCount(block.form.count, block.data.max_count) == null;
  block.form.count = value;
  if (was !== (parseCount(value, block.data.max_count) == null)) draw(block);
}
/** @param {NextImagesState} block */
function formNode(block) {
  const run = runOf(block);
  const runSel = el('select', { id: 'al-run', class: 'tr-select', title: run ? runText(run) : null, onchange: (e) => {
    block.form.touched = true;
    block.form.run = e.target.value === '' ? null : Number(e.target.value);
    const r = runOf(block);
    block.form.strategy = r ? r.strategies[0] || '' : '';
    block.result = null;
    draw(block);
  } },
  ...block.data.runs.map((r) => el('option', { value: String(r.number), selected: r.number === block.form.run, title: runText(r) }, runShortText(r))),
  el('option', { value: '', selected: block.form.run == null }, t('al.run_none')));
  const runHint = !block.data.runs.length ? t('al.no_runs') : run ? tn('al.run_scored', block.data.pool, { scored: num(run.scored) }) : t('al.run_none_help');
  const strategySel = run && run.strategies.length
    ? el('select', { id: 'al-strategy', class: 'tr-select', 'aria-describedby': 'al-strategy-hint', onchange: (e) => { block.form.strategy = e.target.value; block.result = null; draw(block); } },
      ...run.strategies.map((s) => el('option', { value: s, selected: s === block.form.strategy }, tr(`al.strategy.${s}`, s))))
    : null;
  const methodSel = el('select', { id: 'al-diversity', class: 'tr-select', 'aria-describedby': 'al-diversity-hint', onchange: (e) => { block.form.diversityTouched = true; block.form.diversity = e.target.value; block.result = null; draw(block); } },
    ...block.data.methods.map((m) => el('option', { value: m, selected: m === block.form.diversity, disabled: !usable(block, m) }, tr(`al.method.${m}`, m))));
  const emptySel = hasObjects(block)
    ? el('select', { id: 'al-empty', class: 'tr-select', 'aria-describedby': 'al-empty-hint', onchange: (e) => { block.form.emptyShare = Number(e.target.value); block.result = null; draw(block); } },
      ...EMPTY_SHARES.map((s) => el('option', { value: String(s), selected: s === block.form.emptyShare },
        s ? t('al.empty_share_pct', { pct: num(Math.round(s * 100)) }) : t('al.empty_share_none'))))
    : null;
  const countInput = el('input', { id: 'al-count', type: 'number', min: '1', max: String(block.data.max_count), step: '1', value: block.form.count,
    'aria-invalid': parseCount(block.form.count, block.data.max_count) == null ? 'true' : null,
    onchange: (e) => countChanged(block, e.target.value) });
  const stop = blocker(block);
  return el('div', null,
    el('div', { class: 'pre-form al-form' },
      field('al-run', t('al.run'), runSel, runHint),
      strategySel ? field('al-strategy', t('al.strategy'), strategySel, tr(`al.strategy_help.${block.form.strategy}`, '')) : null,
      field('al-diversity', t('al.diversity'), methodSel, diversityHint(block)),
      emptySel ? field('al-empty', t('al.empty_share'), emptySel, t('al.empty_share_help')) : null,
      field('al-count', t('al.count'), countInput, null)),
    !block.data.runs.length ? el('p', { class: 'hint' }, needsTraining(block)
      ? trainButton(block)
      : el('button', { type: 'button', class: 'pre-reset', onclick: block.ways.preannotate }, t('al.go_preannotate'))) : null,
    el('div', { class: 'pre-actions' },
      el('button', { type: 'button', class: 'btn primary', id: 'al-suggest', disabled: block.busy || !!stop, 'aria-describedby': stop ? 'al-stop' : null, onclick: () => suggest(block) }, icon('target', 16), t('al.suggest')),
      stop ? el('span', { class: 'hint', id: 'al-stop' }, stop) : null));
}
/**
 * The card of one image of the result.
 * @param {NextImagesState} block The block.
 * @param {{id: string, name: string}[]} items The images of the result, for the viewer.
 * @param {*} x The image (`uncertainty`: how unsure the model is).
 * @param {number} i Its place in the result.
 * @returns {HTMLElement} The card.
 */
function resultCard(block, items, x, i) {
  return el('li', { class: 'thumb tip-row', 'data-id': x.id },
    el('button', { type: 'button', class: 'thumb-btn', title: x.name, onclick: () => openLightbox(block.projectId, items, i) },
      el('img', { src: `/api/projects/${block.projectId}/images/${x.id}/thumb`, alt: '', loading: 'lazy', width: '160', height: '160' })),
    el('div', { class: 'thumb-meta' },
      fullName(el('span', { class: 'thumb-name' }, `${i + 1}. ${x.name}`), `${i + 1}. ${x.name}`, null),   // the image button has the stop
      typeof x.uncertainty === 'number' ? explained(el('span', { class: 'al-score' }, t('al.uncertainty', { v: nf2.format(x.uncertainty) })), t('al.uncertainty_help')) : null));
}
/** @param {NextImagesState} block */
function resultNode(block) {
  if (!block.result) return null;
  const items = block.result.items.map((x) => ({ id: x.id, name: x.name }));
  return el('div', { class: 'al-result' },
    el('p', { class: 'report-line ok' }, icon('check'), tn(block.result.kind ? 'al.result' : 'al.result_diversity', block.result.items.length, { pool: num(block.result.pool) })),
    block.result.empty_share > 0 ? el('p', { class: 'hint', id: 'al-empty-count' }, t('al.empty_count', { n: num(block.result.empty || 0) })) : null,
    block.result.off_map > 0 ? el('p', { class: 'hint', id: 'al-off-map' }, tn('al.off_map', block.result.off_map)) : null,
    el('div', { class: 'cur-actions' },
      el('button', { type: 'button', class: 'btn primary', id: 'al-annotate', onclick: () => annotateInApp(block) }, t('al.annotate_app')),
      el('button', { type: 'button', class: 'btn', id: 'al-open', onclick: () => openInImages(block) }, t('al.open_images')),
      block.data.embeddings ? el('button', { type: 'button', class: 'btn', id: 'al-on-map', onclick: () => showOnMap(block, items.map((x) => x.id)) }, t('al.on_map')) : null,
      canFiftyone(block) ? el('button', { type: 'button', class: 'btn', id: 'al-fiftyone', onclick: () => sendToFiftyone(block) }, t('al.open_fiftyone')) : null),
    el('p', { class: 'hint' }, t('al.round_hint')),
    el('ul', { class: 'thumb-grid al-grid', 'aria-label': t('al.result_list') }, ...block.result.items.map((x, i) => resultCard(block, items, x, i))));
}
/** @param {NextImagesState} block */
function reviewNode(block) {
  if (!block.data.review) return null;   // nothing waits: no section with only "none" (#2084)
  return el('section', { class: 'pre-section card', 'aria-labelledby': 'al-review-h' },
    el('h3', { id: 'al-review-h' }, t('al.review_title')),
    /* the same way and the same name as the review of Pre-annotate (#3269) */
    el('div', { class: 'cur-actions' },
      el('span', null, tn('al.review_text', block.data.review)),
      el('button', { type: 'button', class: 'btn', id: 'al-review', onclick: block.ways.preannotate }, t('al.review_go'))));   /* the review is on Pre-annotate (#3958) */
}
/**
 * A metric as its name and value, a dash when it has no value.
 * @param {string} metric The metric.
 * @param {any} value The value.
 * @returns {string} The text.
 */
function metricText(metric, value) {
  return typeof value === 'number' ? `${tr(`tr.metric.${metric}`, String(metric || '').replace(/_/g, ' '))} ${fmtMetric(value)}` : '—';
}
/**
 * The model after a round and the gain of its metric (+ is better).
 * @param {*} r A round of the table.
 * @returns {HTMLElement} The cell.
 */
function afterCell(r) {
  if (!r.after) return el('span', { class: 'muted' }, t('al.after_none'));
  const delta = gain(r);
  return el('span', null, `m${r.after.number} · ${metricText(r.after.metric, r.after.value)}`,
    delta != null ? el('span', { class: `al-delta ${delta > 0 ? 'up' : delta < 0 ? 'down' : ''}` }, ` (${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${fmtMetric(Math.abs(delta))})`) : null);
}
/**
 * The actions of a round row: Annotate in the app (the main one) and, when there is another way to see its images, a
 * menu with them (Images and the map); with only Images, a plain button, as a menu of one item says nothing.
 * @param {NextImagesState} block
 * @param {{number: number}} r The round, as the server lists it.
 * @returns {HTMLElement} The cell content.
 */
function roundActions(block, r) {
  const annotate = el('button', { type: 'button', class: 'btn small primary', 'aria-label': t('al.annotate_round_aria', { n: r.number }), onclick: () => annotateAt(block, r.number) }, t('al.annotate_app'));
  const others = block.data.embeddings
    ? menuButton('more', t('al.round_actions', { n: r.number }), () => [
      { label: t('al.round_open_images'), onclick: () => openRound(block, r) },
      { label: t('al.on_map'), onclick: () => openRoundOnMap(block, r) },
    ])
    : el('button', { type: 'button', class: 'btn small', 'aria-label': t('al.round_open_aria', { n: r.number }), onclick: () => openRound(block, r) }, t('al.round_open_images'));
  return el('span', { class: 'row-actions' }, annotate, others);
}
/** The rounds as the table of the collections (#1433): sorted by a head, the images of a round open from its row.
 *  @param {NextImagesState} block
 *  @param {object[]} list The rounds, as the server lists them.
 *  @returns {HTMLElement} The table. */
function roundsTable(block, list) {
  /** @type {import('../../shell/data_table.js').Column[]} */
  const columns = [
    { key: 'number', label: '#', numeric: true, value: (r) => r.number },
    { key: 'when', label: t('al.col_when'), value: (r) => String(r.created || ''), cell: (r) => dateCell(r.created) },
    { key: 'choice', label: t('al.col_choice'), secondary: true, cell: choiceText },
    { key: 'model', label: t('al.col_model'), secondary: true, cell: (r) => (r.model != null ? `m${r.model} · ${metricText(r.metric, r.value)}` : '—') },
    { key: 'annotated', label: t('al.col_annotated'), numeric: true, value: (r) => r.annotated, cell: (r) => `${num(r.annotated)} / ${num(r.size)}` },
    { key: 'after', label: t('al.col_after'), secondary: true, cell: afterCell },
    { key: 'open', menu: true, label: el('span', { class: 'sr-only' }, t('tasks.col_actions')), cell: (r) => roundActions(block, r) },
  ];
  return dataTable({ columns, rows: list, sort: block.roundSort, onSort: (sort) => { block.roundSort = sort; draw(block); },
    rowKey: (r) => String(r.number), caption: t('al.rounds_title'), className: 'al-table' });
}
/** @param {NextImagesState} block */
function roundsNode(block) {
  const list = block.data.rounds || [];
  if (!list.length) return null;   // no round yet: the Next round form above says how to start one (#2084)
  return el('section', { class: 'pre-section card', 'aria-labelledby': 'al-rounds-h' },
    el('h3', { id: 'al-rounds-h' }, t('al.rounds_title')),
    el('p', { class: 'muted' }, t('al.rounds_intro')),
    roundsTable(block, list),
    pager({ page: block.roundPage, size: ROUNDS_PAGE, total: block.data.rounds_total ?? list.length, onGo: (p) => { block.roundPage = p; load(block); } }));
}
/** @param {NextImagesState} block */
function draw(block) {
  if (!block.data) { fill(block.node, el('p', { class: 'muted' }, t('common.loading'))); return; }
  if (missingPrerequisite(block) && !block.data.review && !(block.data.rounds || []).length) {
    /* the one empty state of the tab: what is missing and the way there, the primary button in view (#2084) */
    fill(block.node, emptyState('target', { title: t('al.title'), text: missingText(block), level: 3 }, ...prerequisiteButtons(block)), block.live);
    return;
  }
  /* each part of the tab is a card, as the steps' other blocks: the texts and buttons do not float on the page (#2636) */
  fill(block.node,
    el('section', { class: 'pre-section card', 'aria-labelledby': 'al-h' },
      el('h3', { id: 'al-h' }, t('al.title')),
      missingPrerequisite(block) ? null : el('p', { class: 'muted' }, tn('al.intro', block.data.pool, { done: num(block.data.annotated) })),
      missingPrerequisite(block) ? prerequisiteNode(block) : formNode(block),
      resultNode(block)),
    reviewNode(block),
    roundsNode(block),
    block.live);
}
