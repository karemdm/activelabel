// @ts-check
/* The label check in the Curation step (#881, #900): a saved model (or, without one, an initial estimate) predicts on the labeled images and the
 * predictions are compared with the labels, which marks the images whose labels may be wrong (the "Suspicious
 * annotations" tile counts them). The block starts the check (a job of the global queue), offers the
 * out-of-fold mode (cross-validation, on by default, #3991) when the model's data split has a model for every fold,
 * names the model it uses (the selector stays under "More options") and says how many images were checked,
 * how many look wrong and how many the model had learnt from (their numbers are too good). The images under suspicion
 * are listed below it (label_suspects.js), to accept the suggested class or keep the label (#1742). */
import { modelFullName } from '../models/model_picker.js';
import { scopeBody } from '../map/map_actions.js';
import { suspectsList } from './label_suspects.js';
import { api, publishFailure } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';

/** The line that says where the check is.
 *  @param {object} state The state of the check, as the server gives it (`status`, `phase`, `error`).
 *  @returns {string} The text (empty when the check is not waiting, running or stopped). */
export function statusText(state) {
  if (state.status === 'queued') return queuedText(state);
  if (state.status === 'running') return tr(`lc.phase.${state.phase || 'predicting'}`, t('lc.phase.predicting'));
  if (state.status === 'failed') return t('lc.failed', { error: state.error === 'interrupted' ? t('lc.interrupted') : state.error || '' });
  if (state.status === 'cancelled') return t('lc.cancelled');
  return '';
}

/** Whether the numbers come from the initial estimate (no trained model) and not from a model's predictions. */
export const isEstimate = (state) => !!state && state.source === 'estimate';

/** The name of a saved model in the list, as every screen writes it: its number and its architecture (#2770); a model
 *  that cannot predict here says so (#2250).
 *  @param {{number: number, model?: string, label?: string}} m The saved model.
 *  @param {Object<string, string>} [names] The catalogue's name of each architecture, by id (empty until read).
 *  @returns {string} "m2 · YOLO26 n". */
export const modelLabel = (m, names = {}) => {
  const name = [`m${m.number}`, names[m.model] || m.label || m.model].filter(Boolean).join(' · ');
  return canCheck(m) ? name : t('lc.model_cannot', { model: name });
};

/** Whether a saved model can check the labels: an own model must be ready (#2250). */
const canCheck = (m) => !m.blocker;

/** @typedef {object} CheckBlock What the block keeps: the page's `projectId` and `onChange`, its nodes, the server's
 *  `state`, the saved `models` and the number chosen (`model`, null: automatic, no model chosen), the out-of-fold `offer` (with the
 *  `model` the check uses), whether it is `outOfFold` and whether the person ticked or unticked it (`foldChosen`, null: never),
 *  whether "More options" is open (`moreOpen`), and the `list` of the images under suspicion. */

/** Whether the check would use the initial estimate (no saved model) before the similarity map's embeddings exist:
 *  then it cannot run and the block offers to compute them. */
export const needsEmbeddings = (models, mapReady, classification = true) => classification && !models.length && mapReady === false;

/** Whether the check has nothing to run on: no saved model and a task the initial estimate does not cover (it is only
 *  for classification), so the person has to save a model; computing the map would not help (#1364). */
const needsModel = (models, classification = true) => !classification && !models.length;

/** Whether the block still has to read what it shows: its models, or (without a model, for a classification) whether
 *  the similarity map exists; until then it says it is loading and not that the map is missing (#1358). */
export const isLoading = (loaded, models, mapReady, classification = true) => !loaded || (classification && !models.length && mapReady == null);

/** Asks which model the check uses (the one chosen, or the best available one in the automatic mode) and whether
 *  cross-validation is possible with it; until the person unticks it, cross-validation is on whenever it is (#3991).
 *  @param {*} lc The block. */
async function readOffer(lc) {
  lc.offer = { model: null, available: false, folds: 0 };
  const query = lc.model == null ? '' : `?model=${lc.model}`;
  try { lc.offer = await api('GET', `/projects/${lc.projectId}/curation/mistakenness/out-of-fold${query}`); } catch (err) { /* the mode is just not offered */ }
  lc.outOfFold = !!lc.offer.available && (lc.foldChosen == null ? true : lc.foldChosen);
}

/** The model the check uses, as text: "m2 · YOLO26 n", or the initial estimate when there is no model (#3991).
 *  @param {{offer: {model?: number|null}, models: Array<{number: number}>, names: Object<string, string>}} lc The block.
 *  @returns {string} The text. */
export function usedText(lc) {
  const number = lc.offer ? lc.offer.model : null;
  if (number == null) return t('lc.model_used_estimate');
  const used = lc.models.find((m) => m.number === number);
  return t('lc.model_used', { model: used ? modelLabel(used, lc.names) : `m${number}` });
}

/** A label was accepted, kept or put back: the summary of the check counts again, and so do the step's counts.
 *  @param {CheckBlock} lc The block. */
function listChanged(lc) {
  read(lc);
  if (lc.onChange) lc.onChange();
}

/** Reads the state of the check once; returns whether to keep polling. */
async function read(lc) {
  const was = lc.state.status;
  try {
    lc.state = (await api('GET', `/projects/${lc.projectId}/curation/mistakenness`)) || {};
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return false;
  }
  draw(lc);
  if (was !== lc.state.status && lc.state.status === 'done') {
    lc.list.load();
    if (lc.onChange) lc.onChange();
  }
  return isActiveJob(lc.state);
}

/** Reads the catalog's names of the architectures once, so the models are named as in the other screens (#2770).
 *  @param {*} lc The block's state. */
async function readNames(lc) {
  const task = lc.page.task ? lc.page.task() : '';
  if (!task || lc.namesTask === task) return;
  try {
    const cat = await api('GET', `/training/catalog?type=${encodeURIComponent(task)}&brief=true`);
    lc.names = Object.fromEntries((cat.models || []).map((x) => [x.id, modelFullName(x)]));
    lc.namesTask = task;
  } catch (err) { /* the architecture ids are shown instead */ }
}

/** Reads the saved models (the automatic mode stays chosen until one is picked), the offer and the state. */
async function load(lc) {
  try { lc.models = (await api('GET', `/projects/${lc.projectId}/models`)).models || []; } catch (err) { lc.models = []; }
  await readNames(lc);
  if (!lc.models.some((m) => m.number === lc.model && canCheck(m))) lc.model = null;
  await readOffer(lc);
  lc.loaded = true;
  draw(lc);
  lc.list.load();
  return lc.poller.start();
}

/**
 * The body that queues the check: the model chosen, or in the automatic mode only whether to cross-validate (the
 * server uses the trained model if there is one, else the initial estimate); with a scope of the map, only its images are checked (#1339).
 * @param {{model: number|null, outOfFold: boolean}} lc The model chosen and the out-of-fold mode.
 * @param {{scope: string, name: string, task?: number|null}|null} [scope] The cluster or drawn group, its name and
 *   the task whose images count (#1293); none: the project.
 * @returns {object} The body of the request.
 */
export function startBody(lc, scope = null) {
  const auto = lc.outOfFold ? { out_of_fold: true } : {};   // the best model available, by cross-validation when it can (#3991)
  const model = lc.model == null ? auto : { model: lc.model, device: 'auto', out_of_fold: lc.outOfFold };
  return scope ? { ...model, ...scopeBody(scope.scope, scope.task), scope_name: scope.name } : model;
}

/** Queues the check, on the whole project or on a scope of the map. */
async function start(lc, button, scope = null) {
  if (button) button.disabled = true;
  try {
    lc.state = await api('POST', `/projects/${lc.projectId}/curation/mistakenness`, { json: startBody(lc, scope) });
    toast(t('lc.started'), 'info', 4000);
    draw(lc);
    lc.poller.start(1000);
  } catch (err) {
    toastError(err);
    if (button) button.disabled = false;
  }
}

/** Cancels a queued or running check. */
async function cancel(lc) {
  try {
    await cancelById(lc.state && lc.state.job);
    lc.poller.start();
  } catch (err) { toastError(err); }
}

/** Another model was chosen: the offer depends on it. */
async function choose(lc, value) {
  lc.model = value === '' ? null : Number(value);
  await readOffer(lc);
  draw(lc);
}

/** The model in use as text and, under "More options", the model list and the cross-validation box (#3991): nothing
 *  of the check is gone, the choices are only out of the way. */
function controls(lc, active, noModel) {
  const select = el('select', { id: 'lc-model', class: 'tr-select', disabled: active, onchange: (e) => choose(lc, e.target.value) },
    el('option', { value: '', selected: lc.model == null }, t('lc.model_auto')),
    ...lc.models.map((m) => el('option', { value: String(m.number), selected: m.number === lc.model, disabled: !canCheck(m) }, modelLabel(m, lc.names))));
  const fold = el('input', {
    id: 'lc-fold', type: 'checkbox', checked: lc.outOfFold, disabled: active || !lc.offer.available, 'aria-describedby': 'lc-fold-help',
    onchange: (e) => { lc.outOfFold = e.target.checked; lc.foldChosen = e.target.checked; draw(lc); },
  });
  const cross = lc.outOfFold ? t('lc.cross_on') : lc.offer.available ? t('lc.cross_unticked') : '';
  return [
    noModel ? null : el('p', { id: 'lc-model-used' }, usedText(lc), cross ? el('span', { class: 'muted' }, ` · ${cross}`) : null),
    el('details', { class: 'lc-more', open: lc.moreOpen, ontoggle: (e) => { lc.moreOpen = e.currentTarget.open; } },
      el('summary', null, t('lc.more')),
      el('div', { class: 'uniq-row' },
        el('label', { class: 'uniq-sort', for: 'lc-model' }, t('lc.model'), ' ', select),
        el('label', { class: 'uniq-sort', for: 'lc-fold' }, fold, ' ', t('lc.out_of_fold'))),
      el('p', { class: 'hint', id: 'lc-fold-help' }, lc.offer.available ? t('lc.out_of_fold_help') : t('lc.out_of_fold_off'))),
  ];
}

/** What a finished check found, with the warning for images the model had learnt from. */
function summary(lc) {
  const { state } = lc;
  if (state.status !== 'done') return [];
  const rows = [el('p', null, tn('lc.summary', state.checked || 0, { found: num(state.suspects || 0) }))];
  if (state.scope) rows.push(el('p', { class: 'sim-note', id: 'lc-scope' }, icon('info'), t('lc.scope', { name: state.scope.name || '' })));
  if (isEstimate(state)) {   // once a model can check, the estimate says to check again (#2305: it said the notice would go away)
    const stale = lc.models.some(canCheck);
    rows.push(el('p', { class: 'sim-note', id: 'lc-estimate' }, icon('info'), t(stale ? 'lc.estimate_stale' : 'lc.estimate')));
  }
  else if (state.out_of_fold) rows.push(el('p', { class: 'sim-note' }, icon('info'), t('lc.is_out_of_fold')));
  else if (state.seen_in_training) rows.push(el('p', { class: 'sim-note' }, icon('info'), tn('lc.seen', state.seen_in_training)));
  if (state.fiftyone_error) rows.push(el('p', { class: 'sim-note' }, icon('info'), publishFailure('lc', state.fiftyone_error)));
  return rows;
}

/** Draws the block. */
function draw(lc) {
  const active = isActiveJob(lc.state);
  const classification = lc.page.classification ? lc.page.classification() : true;
  const models = lc.models.filter(canCheck);   // a model that cannot predict here does not count (#2250)
  const noModel = needsModel(models, classification);
  const mapReady = lc.page.mapReady ? lc.page.mapReady() : true;   // without the page's answer, nothing is waited for
  const startBtn = el('button', {
    type: 'button', class: 'btn', id: 'lc-start', disabled: active || noModel, onclick: (e) => start(lc, e.currentTarget),
  }, lc.state.status === 'done' ? t('lc.recheck') : t('lc.check'));
  if (!active && isLoading(lc.loaded, models, mapReady, classification)) {
    fill(lc.node, el('h3', { id: 'h-lc' }, t('lc.title')), el('p', { class: 'muted' }, t('lc.intro')), el('p', { class: 'hint', id: 'lc-loading', role: 'status' }, t('common.loading')), lc.live);
    return;
  }
  const status = statusText(lc.state);
  const waiting = needsEmbeddings(models, mapReady, classification) && !active;
  const building = waiting && lc.page.mapStatus ? lc.page.mapStatus() : '';   // the map it waits for is being computed: say where it is, no second Compute
  lc.live.textContent = status;   // the one line that says where the check is, also the live region (#1742: it was said twice)
  lc.live.className = !status ? 'sr-only' : active ? 'muted' : 'sim-note';
  fill(lc.node,
    el('h3', { id: 'h-lc' }, t('lc.title')),
    el('p', { class: 'muted' }, t('lc.intro')),
    el('div', { class: 'uniq-controls' }, ...controls(lc, active, noModel)),
    models.length || waiting ? null : el('p', { class: 'hint', id: 'lc-no-models' }, noModel ? t(lc.models.length ? 'lc.cannot_predict' : 'lc.needs_model') : t('lc.no_models')),
    building ? el('p', { class: 'hint', id: 'lc-map-building', role: 'status' }, building) : null,
    waiting && !building ? el('p', { class: 'hint', id: 'lc-not-computed' }, el('strong', null, t('sim.not_computed')), ' ', t('lc.needs_embeddings')) : null,
    el('div', { class: 'cur-actions' }, building ? null : waiting ? el('button', { type: 'button', class: 'btn', id: 'lc-compute', onclick: (e) => lc.page.compute(e.currentTarget) }, t('sim.compute')) : startBtn, active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel(lc) }, t('lc.cancel')) : null),
    lc.live,
    ...summary(lc),
    lc.list.node);
}

/** The label check block. `page` gives {projectId, onChange, mapReady(), mapStatus(), compute(button), classification(), task()} (
 *  `classification()` says whether the project is a classification, the only task the estimate without a model covers;
 *  `task()` is the type of the project, for the actions of the list of suspects); `onChange()` is called when a
 *  check finishes, so the counts of the step are read again; `mapReady()` says whether the similarity map has its
 *  embeddings (the estimate without a model needs them), `mapStatus()` says where the map is while it is computed
 *  (empty otherwise) and `compute(button)` starts it. Returns {node, load, refresh, checkScope}: `refresh()` draws the block again when the map changes; `checkScope(scope, name, task)` checks
 *  only the images of a cluster or drawn group of the map (of the task, when one is given).
 *  @param {object} page What the step gives the block (described above).
 *  @returns {{node: HTMLElement, load: function(): *, refresh: function(): void, checkScope: function(string, string, number=): *}} The block. */
export function labelCheckBlock(page) {
  /** @type {CheckBlock} */
  const lc = {
    page, projectId: page.projectId, onChange: page.onChange, state: {}, loaded: false, models: [], names: {}, namesTask: '', model: null, offer: { model: null, available: false, folds: 0 }, outOfFold: false, foldChosen: null, moreOpen: false,
    node: el('section', { class: 'lc', 'aria-labelledby': 'h-lc' }), live: el('p', { class: 'sr-only', 'aria-live': 'polite' }), poller: null, list: null,
  };
  lc.poller = poll(() => read(lc), { every: 2000, node: lc.node });
  lc.list = suspectsList({ projectId: page.projectId, task: page.task, classification: page.classification, onChange: () => listChanged(lc) });
  draw(lc);
  return { node: lc.node, load: () => load(lc), refresh: () => draw(lc), checkScope: (scope, name, task = null) => start(lc, null, { scope, name, task }) };
}
