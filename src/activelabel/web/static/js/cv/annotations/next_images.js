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
import { fiftyoneError, fiftyoneMissing, sayFiftyoneMissing } from '../../shell/features.js';
import { fmtMetric, nf2, num, t, tn, tr } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { toast, toastError } from '../../shell/toast.js';

/** The text of a run in the list: its number, model and task.
 *  @param {{number: number, model: number, model_label: string, task_name: string}} r A run with confidences.
 *  @returns {string} For example "#3 · m2 Faster R-CNN · Task 1". */
export function runText(r) {
  return [`#${r.number}`, [`m${r.model}`, r.model_label].filter(Boolean).join(' '), r.task_name].filter(Boolean).join(' · ');
}

/** The count typed: a whole number from 1 to `most`, or null. */
export function parseCount(text, most) {
  const n = Number(String(text).trim());
  return Number.isInteger(n) && n >= 1 && n <= most ? n : null;
}

/** The change of the metric from a round's model to the one saved after it, signed so that + is better.
 *  @returns {number|null} null when either value is missing. */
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

/** How a round chose its images, in words: "Entropy · k-center" or "Diversity only · clusters"
 *  (plus "10 % without detections" when a share was reserved for them). */
export function choiceText(entry) {
  const how = entry.run != null ? tr(`al.strategy.${entry.strategy}`, entry.strategy) : t('al.diversity_only');
  const parts = [how, tr(`al.method.${entry.diversity}`, entry.diversity)];
  if (entry.empty_share > 0) parts.push(t('al.empty_share_text', { pct: num(Math.round(entry.empty_share * 100)) }));
  return parts.join(' · ');
}

/** The block. `page` is the project page; `ways` = {openImages(ids, text), preannotate(), computeMap(button)}. Returns {node, load}. */
export function nextImagesBlock(page, ways) {
  const fm = { page, ways, roundSort: null };
  fm.suggestFn = () => suggest(fm);
  fm.openInImagesFn = () => openInImages(fm);
  fm.sendToFiftyoneFn = () => sendToFiftyone(fm);
  fm.annotateInAppFn = () => annotateInApp(fm);
  fm.reviewFn = () => review(fm);
  fm.loadFn = () => load(fm);

  nextImagesBlockStage1(fm);
  return { node: fm.node, load: fm.loadFn };
}

function nextImagesBlockStage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.projectId = fm.page.projectId;
  fm.jobStarted = fm.page.jobStarted;
  fm.node = el('div', { class: 'al' });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.data = null;
  fm.result = null;
  fm.busy = false;
  fm.form = { run: null, strategy: '', diversity: 'none', count: '', emptyShare: 0 };
  draw(fm);
}

function runOf(fm) {
  return (fm.data.runs || []).find((r) => r.number === fm.form.run) || null;
}
function hasObjects(fm) {
  return OBJECT_KINDS.includes((runOf(fm) || {}).kind);
}
function canFiftyone(fm) {
  return !fiftyoneMissing() && !!fm.ctx.project && !['keypoints', 'regression'].includes(fm.ctx.project.task);
}
async function load(fm) {
  try {
    fm.data = await api('GET', `/projects/${fm.projectId}/active-learning`);
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return;
  }
  if (fm.form.run != null && !runOf(fm)) fm.form.run = null;
  if (fm.form.run == null && fm.data.runs.length && !fm.form.touched) fm.form.run = fm.data.runs[0].number;
  const run = runOf(fm);
  if (run && !run.strategies.includes(fm.form.strategy)) fm.form.strategy = run.strategies[0] || '';
  fm.form.diversity = pickDiversity(fm);
  if (!fm.form.count) fm.form.count = String(fm.data.default_count);
  draw(fm);
}
/** Whether a diversity method can be used with the similarity map the project has: `typical` needs its clusters,
 *  the others its embeddings, and `none` a run to rank by. */
function usable(fm, method) {
  if (method === 'none') return fm.form.run != null;
  return method === 'typical' ? !!fm.data.clusters : !!fm.data.embeddings;
}
/** The diversity to show: the one chosen if it can be used, else the best the map allows (typical per cluster, then
 *  k-center, then none). */
function pickDiversity(fm) {
  if (fm.form.diversityTouched && usable(fm, fm.form.diversity)) return fm.form.diversity;
  return ['typical', 'kcenter'].find((m) => usable(fm, m)) || 'none';
}
/** The help under the diversity: of the method chosen, and why `typical` or the whole group is off, with the link to the map. */
function diversityHint(fm) {
  const reason = !fm.data.embeddings ? t('al.needs_map') : !fm.data.clusters ? t('al.needs_clusters') : '';
  return el('span', null, fm.data.embeddings ? tr(`al.method_help.${fm.form.diversity}`, '') : '', reason ? ` ${reason} ` : '',
    reason ? el('a', { href: '#explore/map', id: 'al-go-map' }, t('al.go_map')) : null);
}
/** What keeps the suggestion from running, or null. */
function blocker(fm) {
  if (!fm.data.pool) return t('al.all_done');
  if (fm.form.run == null && !fm.data.embeddings) return t('al.needs_something');
  if (fm.form.run == null && fm.form.diversity === 'none') return t('al.needs_diversity');
  if (parseCount(fm.form.count, fm.data.max_count) == null) return t('al.count_invalid', { most: num(fm.data.max_count) });
  return null;
}
async function suggest(fm) {
  fm.busy = true;
  draw(fm);
  try {
    const share = hasObjects(fm) ? { empty_share: fm.form.emptyShare } : {};
    fm.result = await api('POST', `/projects/${fm.projectId}/active-learning/suggest`, { json: {
      run: fm.form.run, strategy: fm.form.strategy, diversity: fm.form.diversity, count: parseCount(fm.form.count, fm.data.max_count), ...share,
    } });
    fm.result.choice = { run: fm.form.run, strategy: fm.result.strategy, diversity: fm.form.diversity, ...(fm.result.empty_share > 0 ? { empty_share: fm.result.empty_share } : {}) };
    fm.live.textContent = tn('al.result', fm.result.items.length, { pool: num(fm.result.pool) });
  } catch (err) {
    if (err.code === 'similarity_map_needed') { toast(t('al.needs_clusters_error'), 'error', 8000); load(fm); } else toastError(err);
  }
  fm.busy = false;
  draw(fm);
}
/** Keeps the batch as a round (the same batch twice is one round) and gives it back. */
async function startRound(fm) {
  const answer = await api('POST', `/projects/${fm.projectId}/active-learning/rounds`, { json: {
    images: fm.result.items.map((x) => x.id), ...fm.result.choice,
  } });
  if (answer.new) toast(t('al.round_started', { n: answer.round.number }), 'success', 4000);
  load(fm);
  return answer.round;
}
async function openInImages(fm) {
  try {
    const round = await startRound(fm);
    fm.ways.openImages(round.images, tn('al.chip_round', round.images.length, { round: round.number }));
  } catch (err) { toastError(err); }
}
async function sendToFiftyone(fm) {
  if (sayFiftyoneMissing()) return;
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const round = await startRound(fm);
    const started = await api('POST', `/projects/${fm.projectId}/annotate`, { json: { tool: 'fiftyone', scope: 'selected', ids: round.images } });
    if (started && started.id) fm.ctx.openWhenDone.set(started.id, tab); else dropTab(tab);
    toast(t('al.fo_started'), 'info', 4000);
    await fm.jobStarted(started);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/** Opens the annotator on the queue of one round (only its images, in the order they were chosen). */
function annotateAt(fm, number) {
  window.location.assign(annotatorPath(fm.projectId, { round: number }));
}
async function annotateInApp(fm) {
  try {
    annotateAt(fm, (await startRound(fm)).number);
  } catch (err) { toastError(err); }
}
async function openRound(fm, entry) {
  try {
    const round = await api('GET', `/projects/${fm.projectId}/active-learning/rounds/${entry.number}`);
    fm.ways.openImages(round.images, tn('al.chip_round', round.images.length, { round: round.number }));
  } catch (err) { toastError(err); }
}
/** Opens the Explore map with the images of a batch (a suggestion not yet kept, or a round) as the selection. */
function showOnMap(fm, ids) {
  fm.ways.showOnMap(ids);
}
async function openRoundOnMap(fm, entry) {
  try {
    showOnMap(fm, (await api('GET', `/projects/${fm.projectId}/active-learning/rounds/${entry.number}`)).images);
  } catch (err) { toastError(err); }
}
async function review(fm) {
  try {
    /* the least confident ones first, as many as a batch (their ids go in the address of the gallery) */
    const items = ((await api('GET', `/projects/${fm.projectId}/active-learning/review`)).items || []).slice(0, fm.data.max_count);
    if (!items.length) { toast(t('al.review_none'), 'info', 3000); load(fm); return; }
    fm.ways.openImages(items.map((x) => x.id), tn('al.chip_review', items.length));
  } catch (err) { toastError(err); }
}
function field(id, label, control, hint) {
  return el('div', { class: 'field' }, el('label', { for: id }, label), control, hint ? el('p', { class: 'hint', id: `${id}-hint` }, hint) : null);
}
/** Whether nothing yet ranks the images: no similarity map and no pre-annotation with confidences. */
function missingPrerequisite(fm) {
  return !fm.data.embeddings && !fm.data.runs.length;
}
/** The single panel shown instead of the form while nothing ranks the images: what is missing and the two ways to fix it. */
function prerequisiteNode(fm) {
  return el('div', { class: 'al-missing', id: 'al-missing' },
    el('p', null, t('al.missing')),
    el('div', { class: 'pre-actions' },
      el('button', { type: 'button', class: 'btn primary', id: 'al-compute-map', onclick: (e) => fm.ways.computeMap(e.currentTarget) }, t('al.compute_map')),
      el('button', { type: 'button', class: 'btn', id: 'al-go-preannotate', onclick: fm.ways.preannotate }, t('al.preannotate'))));
}
function formNode(fm) {
  const run = runOf(fm);
  const runSel = el('select', { id: 'al-run', class: 'tr-select', onchange: (e) => {
    fm.form.touched = true;
    fm.form.run = e.target.value === '' ? null : Number(e.target.value);
    const r = runOf(fm);
    fm.form.strategy = r ? r.strategies[0] || '' : '';
    fm.result = null;
    draw(fm);
  } },
  ...fm.data.runs.map((r) => el('option', { value: String(r.number), selected: r.number === fm.form.run }, runText(r))),
  el('option', { value: '', selected: fm.form.run == null }, t('al.run_none')));
  const runHint = !fm.data.runs.length ? t('al.no_runs') : run ? tn('al.run_scored', fm.data.pool, { scored: num(run.scored) }) : t('al.run_none_help');
  const strategySel = run && run.strategies.length
    ? el('select', { id: 'al-strategy', class: 'tr-select', 'aria-describedby': 'al-strategy-hint', onchange: (e) => { fm.form.strategy = e.target.value; fm.result = null; draw(fm); } },
      ...run.strategies.map((s) => el('option', { value: s, selected: s === fm.form.strategy }, tr(`al.strategy.${s}`, s))))
    : null;
  const methodSel = el('select', { id: 'al-diversity', class: 'tr-select', 'aria-describedby': 'al-diversity-hint', onchange: (e) => { fm.form.diversityTouched = true; fm.form.diversity = e.target.value; fm.result = null; draw(fm); } },
    ...fm.data.methods.map((m) => el('option', { value: m, selected: m === fm.form.diversity, disabled: !usable(fm, m) }, tr(`al.method.${m}`, m))));
  const emptySel = hasObjects(fm)
    ? el('select', { id: 'al-empty', class: 'tr-select', 'aria-describedby': 'al-empty-hint', onchange: (e) => { fm.form.emptyShare = Number(e.target.value); fm.result = null; draw(fm); } },
      ...EMPTY_SHARES.map((s) => el('option', { value: String(s), selected: s === fm.form.emptyShare },
        s ? t('al.empty_share_pct', { pct: num(Math.round(s * 100)) }) : t('al.empty_share_none'))))
    : null;
  const countInput = el('input', { id: 'al-count', type: 'number', min: '1', max: String(fm.data.max_count), step: '1', value: fm.form.count,
    'aria-invalid': parseCount(fm.form.count, fm.data.max_count) == null ? 'true' : null,
    onchange: (e) => { fm.form.count = e.target.value; draw(fm); } });
  const stop = blocker(fm);
  return el('div', null,
    el('div', { class: 'pre-form al-form' },
      field('al-run', t('al.run'), runSel, runHint),
      strategySel ? field('al-strategy', t('al.strategy'), strategySel, tr(`al.strategy_help.${fm.form.strategy}`, '')) : null,
      field('al-diversity', t('al.diversity'), methodSel, diversityHint(fm)),
      emptySel ? field('al-empty', t('al.empty_share'), emptySel, t('al.empty_share_help')) : null,
      field('al-count', t('al.count'), countInput, null)),
    !fm.data.runs.length ? el('p', { class: 'hint' }, el('button', { type: 'button', class: 'pre-reset', onclick: fm.ways.preannotate }, t('al.go_preannotate'))) : null,
    el('div', { class: 'pre-actions' },
      el('button', { type: 'button', class: 'btn primary', id: 'al-suggest', disabled: fm.busy || !!stop, 'aria-describedby': stop ? 'al-stop' : null, onclick: fm.suggestFn }, icon('star', 16), t('al.suggest')),
      stop ? el('span', { class: 'hint', id: 'al-stop' }, stop) : null));
}
function resultNode(fm) {
  if (!fm.result) return null;
  const items = fm.result.items.map((x) => ({ id: x.id, name: x.name }));
  return el('div', { class: 'al-result' },
    el('p', { class: 'report-line ok' }, icon('check'), tn(fm.result.kind ? 'al.result' : 'al.result_diversity', fm.result.items.length, { pool: num(fm.result.pool) })),
    fm.result.empty_share > 0 ? el('p', { class: 'hint', id: 'al-empty-count' }, t('al.empty_count', { n: num(fm.result.empty || 0) })) : null,
    el('div', { class: 'cur-actions' },
      el('button', { type: 'button', class: 'btn primary', id: 'al-annotate', onclick: fm.annotateInAppFn }, t('al.annotate_app')),
      el('button', { type: 'button', class: 'btn', id: 'al-open', onclick: fm.openInImagesFn }, t('al.open_images')),
      fm.data.embeddings ? el('button', { type: 'button', class: 'btn', id: 'al-on-map', onclick: () => showOnMap(fm, items.map((x) => x.id)) }, t('al.on_map')) : null,
      canFiftyone(fm) ? el('button', { type: 'button', class: 'btn', id: 'al-fiftyone', onclick: fm.sendToFiftyoneFn }, t('al.open_fiftyone')) : null),
    el('p', { class: 'hint' }, t('al.round_hint')),
    el('ul', { class: 'thumb-grid al-grid', 'aria-label': t('al.result_list') }, ...fm.result.items.map((x, i) => el('li', { class: 'thumb', 'data-id': x.id },
      el('button', { type: 'button', class: 'thumb-btn', title: x.name, onclick: () => openLightbox(fm.projectId, items, i) },
        el('img', { src: `/api/projects/${fm.projectId}/images/${x.id}/thumb`, alt: '', loading: 'lazy', width: '160', height: '160' })),
      el('div', { class: 'thumb-meta' },
        el('span', { class: 'thumb-name', title: x.name }, `${i + 1}. ${x.name}`),
        typeof x.uncertainty === 'number' ? el('span', { class: 'al-score', title: t('al.uncertainty_help') }, t('al.uncertainty', { v: nf2.format(x.uncertainty) })) : null)))));
}
function reviewNode(fm) {
  return el('section', { class: 'pre-section', 'aria-labelledby': 'al-review-h' },
    el('h3', { id: 'al-review-h' }, t('al.review_title')),
    fm.data.review
      ? el('div', { class: 'cur-actions' },
        el('span', null, tn('al.review_text', fm.data.review)),
        el('button', { type: 'button', class: 'btn', id: 'al-review', onclick: fm.reviewFn }, t('al.review_open')))
      : el('p', { class: 'muted' }, t('al.review_none')));
}
function metricText(metric, value) {
  return typeof value === 'number' ? `${tr(`tr.metric.${metric}`, String(metric || '').replace(/_/g, ' '))} ${fmtMetric(value)}` : '—';
}
/** The model after a round and the gain of its metric (+ is better). */
function afterCell(r) {
  if (!r.after) return el('span', { class: 'muted' }, t('al.after_none'));
  const delta = gain(r);
  return el('span', null, `m${r.after.number} · ${metricText(r.after.metric, r.after.value)}`,
    delta != null ? el('span', { class: `al-delta ${delta > 0 ? 'up' : delta < 0 ? 'down' : ''}` }, ` (${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${fmtMetric(Math.abs(delta))})`) : null);
}
/** The rounds as the table of the collections (#1433): sorted by a head, the images of a round open from its row. */
function roundsTable(fm, list) {
  /** @type {import('../../shell/data_table.js').Column[]} */
  const columns = [
    { key: 'number', label: '#', numeric: true, value: (r) => r.number },
    { key: 'when', label: t('al.col_when'), value: (r) => String(r.created || ''), cell: (r) => dateCell(r.created) },
    { key: 'choice', label: t('al.col_choice'), secondary: true, cell: choiceText },
    { key: 'model', label: t('al.col_model'), secondary: true, cell: (r) => (r.model != null ? `m${r.model} · ${metricText(r.metric, r.value)}` : '—') },
    { key: 'annotated', label: t('al.col_annotated'), numeric: true, value: (r) => r.annotated, cell: (r) => `${num(r.annotated)} / ${num(r.size)}` },
    { key: 'after', label: t('al.col_after'), secondary: true, cell: afterCell },
    { key: 'open', menu: true, label: el('span', { class: 'sr-only' }, t('al.round_open')),
      cell: (r) => el('span', { class: 'row-actions' },
        el('button', { type: 'button', class: 'btn small primary', 'aria-label': t('al.annotate_round_aria', { n: r.number }), onclick: () => annotateAt(fm, r.number) }, t('al.annotate_app')),
        el('button', { type: 'button', class: 'btn small', 'aria-label': t('al.round_open_aria', { n: r.number }), onclick: () => openRound(fm, r) }, t('al.round_open')),
        fm.data.embeddings ? el('button', { type: 'button', class: 'btn small', 'aria-label': t('al.on_map_aria', { n: r.number }), onclick: () => openRoundOnMap(fm, r) }, t('al.on_map')) : null) },
  ];
  return dataTable({ columns, rows: list, sort: fm.roundSort, onSort: (sort) => { fm.roundSort = sort; draw(fm); },
    rowKey: (r) => String(r.number), caption: t('al.rounds_title'), className: 'al-table' });
}
function roundsNode(fm) {
  const list = fm.data.rounds || [];
  if (!list.length) return el('section', { class: 'pre-section' }, el('h3', null, t('al.rounds_title')), el('p', { class: 'muted' }, t('al.rounds_none')));
  return el('section', { class: 'pre-section', 'aria-labelledby': 'al-rounds-h' },
    el('h3', { id: 'al-rounds-h' }, t('al.rounds_title')),
    el('p', { class: 'muted' }, t('al.rounds_intro')),
    roundsTable(fm, list));
}
function draw(fm) {
  if (!fm.data) { fill(fm.node, el('p', { class: 'muted' }, t('common.loading'))); return; }
  fill(fm.node,
    el('section', { class: 'pre-section', 'aria-labelledby': 'al-h' },
      el('h3', { id: 'al-h' }, t('al.title')),
      missingPrerequisite(fm) ? null : el('p', { class: 'muted' }, tn('al.intro', fm.data.pool, { done: num(fm.data.annotated) })),
      missingPrerequisite(fm) ? prerequisiteNode(fm) : formNode(fm),
      resultNode(fm)),
    reviewNode(fm),
    roundsNode(fm),
    fm.live);
}
