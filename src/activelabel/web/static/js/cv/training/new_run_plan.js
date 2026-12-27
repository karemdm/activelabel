// @ts-check
/* The Training step, the new-run dialog: the request the form makes, the server's plan of it, the review before the run
 * starts and the notes that depend on the values (the learning rate, the size suggestions, the line of changed settings). */
import { doubleCompensationText, estimateRange, estimateText } from './grid_plan.js';
import { staleCount } from '../datasets/split_math.js';
import { modelName } from '../models/model_picker.js';
import { foldCount, paramName } from './run_format.js';
import { api, errorMessage } from '../../shell/api.js';
import { fill, icon } from '../../shell/dom.js';
import { listSeparator, num, t, tn } from '../../shell/i18n.js';
import { PLAN_DELAY_MS, singleClassRisk } from './new_run_rules.js';
import { reviewModelName, reviewNodes, setupFacts } from './review_step.js';
import { augEntries, valueText } from './new_run_params.js';
import { drawDrawn, readSearch, searchSpace } from './new_run_search.js';
import { readReplicas } from './new_run_replicas.js';
import { sizeHintNodes, sizeHints } from './new_run_size.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/**
 * Shows the review of the run (#957): the server's plan of the same body, in place of the form.
 *
 * @param {NewRunState} state The dialog's state.
 * @returns {Promise<void>} Resolves when the review is shown (or its failure is written in the form).
 */
export async function showReview(state) {
  try {
    const plan = await api('POST', `/projects/${state.env.projectId}/training/plan`, { json: requestBody(state) });
    if (plan.error || !plan.review) throw new Error(plan.error ? errorMessage({ detail: plan.error }) : t('tr.review_failed'));
    state.review = plan.review;
    state.reviewDownloadMb = plan.download_mb;
    state.reviewPlan = plan;
    fill(state.reviewBox, ...reviewNodes(plan.review, reviewModelName(state.cat.models), reviewFacts(state), reviewNotes(state)));
    state.reviewing = true;
    state.formMain.hidden = true;
    state.reviewBox.hidden = false;
    state.back.hidden = false;
    state.create.textContent = t('tr.start_run');
    state.reviewBox.querySelector('h3').setAttribute('tabindex', '-1');
    state.reviewBox.querySelector('h3').focus();
  } catch (err) {
    state.formError.textContent = err.message || String(err);
    state.formError.hidden = false;
  }
  state.create.disabled = false;
}

/**
 * What the form chose that changes the result and the table of the review does not show: the version, how it starts,
 * the metric of the best epoch, the device, the estimated time, the weights it downloads and, while the training
 * environment is missing, that it installs it first.
 *
 * @param {NewRunState} state The dialog's state.
 * @returns {Array<[string, string]>} `[name, value]` pairs, as the form shows them.
 */
export function reviewFacts(state) {
  const chosen = (/** @type {HTMLSelectElement|undefined} */ select) => (select && select.selectedOptions[0] ? select.selectedOptions[0].textContent || '' : '');
  const input = state.startInputs && state.startInputs[state.st.start];
  const start = input && input.closest('label') ? (input.closest('label')?.textContent || '').trim() : '';
  return /** @type {Array<[string, string]>} */ ([
    [t('tr.dataset'), chosen(state.datasetSel)],
    [t('tr.start'), start],
    [t('tr.select_metric'), chosen(state.metricSel)],
    [t('tr.device_label'), chosen(state.deviceSel)],
  ].filter(([, value]) => value).concat(setupFacts(state.st.env, state.reviewDownloadMb, estimateRange(state.reviewPlan || null))));
}

/**
 * The warnings of the form the review repeats (#2304): a version whose labels changed after it was made.
 *
 * @param {NewRunState} state The dialog's state.
 * @returns {string[]} Their texts.
 */
export function reviewNotes(state) {
  const v = state.versionOf();
  const n = v ? staleCount(v) : 0;
  return n ? [tn('ds.stale_train', n, { n: num(n), version: state.st.dataset })] : [];
}

/**
 * Goes back from the review to the form, as it was filled.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function leaveReview(state) {
  state.reviewing = false;
  state.reviewBox.hidden = true;
  state.formMain.hidden = false;
  state.back.hidden = true;
  state.formError.hidden = true;
  state.create.textContent = t('tr.review_next');
  state.onChange();
  state.datasetSel.focus();
}

/**
 * Forgets the plan asked for and hides what it showed.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function dropPlan(state) {
  clearTimeout(state.planTimer);
  state.planSeq += 1;
  state.estimate.hidden = true;
  state.planError.hidden = true;
  state.planNote.hidden = true;
  drawDrawn(state.drawnBox, null, drawnValue.bind(null, state));
}

/**
 * A value drawn by a random search, as the notes of the form show it.
 *
 * @param {NewRunState} state The dialog's state.
 * @param {string} name The setting.
 * @param {any} v The value drawn.
 * @returns {string} The text of the value.
 */
function drawnValue(state, name, v) {
  const spec = state.active.find((p) => p.name === name);
  return spec ? valueText(spec, v) : String(v);
}

/**
 * Asks the server for the dry run of the selection a moment after the last change: time and download of the grid, and the problem a model would raise at "Start" (#730).
 *
 * @param {NewRunState} state The dialog's state.
 */
export function askPlan(state) {
  clearTimeout(state.planTimer);
  state.planSeq += 1;
  const mine = state.planSeq;
  state.planTimer = setTimeout(async () => {
    let plan;
    try { plan = await api('POST', `/projects/${state.env.projectId}/training/plan`, { json: requestBody(state) }); } catch (e) { return; }   // the estimate is a help: without it the count stands
    if (mine !== state.planSeq) return;
    state.planBlocked = !!plan.error;
    state.create.disabled = state.create.disabled || state.planBlocked;
    state.planError.hidden = !plan.error;
    state.planError.textContent = plan.error ? errorMessage({ detail: plan.error }) : '';
    const line = estimateText(plan);
    state.estimate.hidden = !line;
    state.estimate.textContent = line;
    state.planNote.textContent = doubleCompensationText(plan);
    state.planNote.hidden = !state.planNote.textContent;
    drawDrawn(state.drawnBox, plan.drawn, drawnValue.bind(null, state));   // the plan of a random search lists what it draws
  }, PLAN_DELAY_MS);
}

/**
 * The body of the request that queues the run, from what the form holds.
 *
 * @param {NewRunState} state The dialog's state.
 * @returns {any} The body.
 */
export function requestBody(state) {
  const params = {};
  const grid = {};
  const space = state.st.mode === 'random' ? searchSpace(state.reads, state.ranges) : {};
  for (const spec of state.active) {
    const list = state.reads[spec.name];
    if (spec.name in space) continue;
    if (state.st.mode === 'grid' && list.length > 1) grid[spec.name] = list; else params[spec.name] = list[0];
  }
  const folds = foldCount(state.versionOf());
  const body = { dataset: state.st.dataset, fold: folds ? (state.st.fold === 'all' ? 'all' : Number(state.st.fold)) : null, model: state.st.model, start: state.st.start, mode: state.st.mode, metric: state.st.metric, params, grid, device: state.deviceSel.value };
  if (params.augmentation === 'custom') body.augmentations = augEntries(state);
  if (state.st.mode === 'random') body.search = { ...readSearch(state), space };
  if (state.st.mode === 'replicas') {   // the seed field gives the first seed of the list (#965)
    delete params.seed;
    body.grid = { seed: readReplicas(state.st.replicas, (state.reads.seed || [])[0]).seeds };
  }
  const ids = state.st.mode === 'grid' || state.st.mode === 'random' ? state.compare.ids() : [];
  if (ids.length > 1) {
    body.models = ids;
    /* a setting left at the default of the chosen model stays out, so every other model keeps its own default */
    for (const spec of state.active) if (spec.name in params && params[spec.name] === spec.default && spec.name !== 'augmentation') delete params[spec.name];
  }
  return body;
}

/**
 * Warns of the networks without batch normalization that the chosen optimizer and learning rate tend to make predict one class.
 *
 * @param {NewRunState} state The dialog's state.
 * @param {number|boolean} bad How many values of the form are invalid, or whether any is (nothing is said then).
 */
export function drawLrNote(state, bad) {
  const risky = bad ? [] : singleClassRisk(requestBody(state), state.models);
  state.lrNote.hidden = !risky.length;
  fill(state.lrNote, ...(risky.length ? [icon('warning', 14), t('tr.single_class_lr', { models: risky.map(modelName).join(listSeparator()) })] : []));
}

/**
 * Asks for the sizes of the chosen version, once per version; without them (an older server, an error) there is no suggestion.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function loadSizes(state) {
  const n = state.st.dataset;
  if (n == null || n in state.sizes) return;
  state.sizes[n] = null;
  api('GET', `/projects/${state.env.projectId}/datasets/${n}/sizes`).then((stats) => { state.sizes[n] = stats; drawSizeNote(state); }).catch(() => {});
}

/**
 * Suggests a smaller input size or tiles from the sizes of the version (#977); "Apply" fills the field.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function drawSizeNote(state) {
  const m = state.modelNow();
  const hints = m && state.st.mode !== 'grid' && state.st.mode !== 'random' ? sizeHints(state.sizes[state.st.dataset], m.params, state.st.vals) : [];
  fill(state.sizeNote, ...sizeHintNodes(hints, (h) => {
    state.st.vals[h.name] = String(h.value);
    const field = /** @type {HTMLInputElement|null} */ (document.getElementById(`tr-p-${h.name}`));
    if (field) field.value = String(h.value);
    state.onChange();
  }));
}

/**
 * The line on the settings bar, such as "epochs 20 · batch size 8": only what is not the default; the grid lists show as they are.
 *
 * @param {NewRunState} state The dialog's state.
 * @param {boolean} [withErrors] Whether a value is invalid (the line then says the settings changed).
 * @returns {string} The line.
 */
export function changedLine(state, withErrors = false) {
  const diffs = state.active.filter((spec) => state.reads[spec.name] && state.reads[spec.name].join() !== String([spec.default]))
    .map((spec) => `${paramName(spec.name)} ${state.reads[spec.name].map((v) => valueText(spec, v)).join(state.ranges[spec.name] ? '–' : listSeparator())}`);
  if (!diffs.length) return withErrors ? t('tr.params_changed') : t('tr.params_default');
  return diffs.length > 3 ? `${diffs.slice(0, 3).join(' · ')} · ${t('tr.params_more', { n: diffs.length - 3 })}` : diffs.join(' · ');
}
