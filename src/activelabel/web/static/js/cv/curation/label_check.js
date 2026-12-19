// @ts-check
/* The label check in the Curation step (#881, #900): a saved model (or, without one, an initial estimate) predicts on the labelled images and the
 * predictions are compared with the labels, which marks the images whose labels may be wrong (the "Suspicious
 * annotations" tile counts them). The block starts the check (a job of the global queue), offers the
 * out-of-fold mode when the model's data split has a model for every fold, and says how many images were checked,
 * how many look wrong and how many the model had learnt from (their numbers are too good). The images under suspicion
 * are listed below it (label_suspects.js), to accept the suggested class or keep the label (#1742). */
import { scopeBody } from '../map/map_actions.js';
import { suspectsList } from './label_suspects.js';
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';

/** Mistakenness from which the label of an image looks wrong (the server's `SUSPICIOUS_MISTAKENNESS`). */
export const SUSPICIOUS = 0.5;

/** The line that says where the check is. */
export function statusText(state) {
  if (state.status === 'queued') return t('lc.queued');
  if (state.status === 'running') return tr(`lc.phase.${state.phase || 'predicting'}`, t('lc.phase.predicting'));
  if (state.status === 'failed') return t('lc.failed', { error: state.error === 'interrupted' ? t('lc.interrupted') : state.error || '' });
  if (state.status === 'cancelled') return t('lc.cancelled');
  return '';
}

/** Whether the check puts an image under suspicion: a label that is probably wrong, or an object missing or
 *  without a counterpart. Rows of earlier checks have only `mistakenness`, `missing` and `spurious`. */
export const isSuspect = (row) => !!row && ((row.mistakenness || 0) >= SUSPICIOUS || !!row.issue || (row.missing || 0) > 0 || (row.spurious || 0) > 0);

/** How many of the checked images are under suspicion. */
export const suspects = (scores) => Object.values(scores || {}).filter(isSuspect).length;

/** Whether the numbers come from the initial estimate (no trained model) and not from a model's predictions. */
export const isEstimate = (state) => !!state && state.source === 'estimate';

/** The name of a saved model in the list: its number and its note. */
export const modelLabel = (m) => `m${m.number}${m.note ? ` - ${m.note}` : ''}`;

/** @typedef {object} CheckBlock What the block keeps: the page's `projectId` and `onChange`, its nodes, the server's
 *  `state`, the saved `models` and the number chosen (`model`, null: automatic, no model chosen), the out-of-fold `offer`, whether it is
 *  `outOfFold`, and the `list` of the images under suspicion. */

/** Whether the check would use the initial estimate (no saved model) before the similarity map's embeddings exist:
 *  then it cannot run and the block offers to compute them. */
export const needsEmbeddings = (models, mapReady, classification = true) => classification && !models.length && mapReady === false;

/** Whether the check has nothing to run on: no saved model and a task the initial estimate does not cover (it is only
 *  for classification), so the person has to save a model; computing the map would not help (#1364). */
export const needsModel = (models, classification = true) => !classification && !models.length;

/** Whether the block still has to read what it shows: its models, or (without a model, for a classification) whether
 *  the similarity map exists; until then it says it is loading and not that the map is missing (#1358). */
export const isLoading = (loaded, models, mapReady, classification = true) => !loaded || (classification && !models.length && mapReady == null);

/** Asks whether the out-of-fold mode is possible with the model chosen. */
async function readOffer(lc) {
  lc.offer = { available: false, folds: 0 };
  if (lc.model == null) return;
  try { lc.offer = await api('GET', `/projects/${lc.projectId}/curation/mistakenness/out-of-fold?model=${lc.model}`); } catch (err) { /* the mode is just not offered */ }
  if (!lc.offer.available) lc.outOfFold = false;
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

/** Reads the saved models (the automatic mode stays chosen until one is picked), the offer and the state. */
async function load(lc) {
  try { lc.models = (await api('GET', `/projects/${lc.projectId}/models`)).models || []; } catch (err) { lc.models = []; }
  if (!lc.models.some((m) => m.number === lc.model)) lc.model = null;
  await readOffer(lc);
  lc.loaded = true;
  draw(lc);
  lc.list.load();
  return lc.poller.start();
}

/**
 * The body that queues the check: the model chosen, or nothing in the automatic mode (the server uses the trained
 * model if there is one, else the initial estimate); with a scope of the map, only its images are checked (#1339).
 * @param {{model: number|null, outOfFold: boolean}} lc The model chosen and the out-of-fold mode.
 * @param {{scope: string, name: string, task?: number|null}|null} [scope] The cluster or drawn group, its name and
 *   the task whose images count (#1293); none: the project.
 * @returns {object} The body of the request.
 */
export function startBody(lc, scope = null) {
  const model = lc.model == null ? {} : { model: lc.model, device: 'auto', out_of_fold: lc.outOfFold };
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
    lc.state = await api('POST', `/projects/${lc.projectId}/curation/mistakenness/cancel`);
    lc.poller.start();
  } catch (err) { toastError(err); }
}

/** Another model was chosen: the offer depends on it. */
async function choose(lc, value) {
  lc.model = value === '' ? null : Number(value);
  await readOffer(lc);
  draw(lc);
}

/** The model list and the out-of-fold box. */
function controls(lc, active) {
  const select = el('select', { id: 'lc-model', class: 'tr-select', disabled: active, onchange: (e) => choose(lc, e.target.value) },
    el('option', { value: '', selected: lc.model == null }, t('lc.model_auto')),
    ...lc.models.map((m) => el('option', { value: String(m.number), selected: m.number === lc.model }, modelLabel(m))));
  const fold = el('input', {
    id: 'lc-fold', type: 'checkbox', checked: lc.outOfFold, disabled: active || !lc.offer.available, 'aria-describedby': 'lc-fold-help',
    onchange: (e) => { lc.outOfFold = e.target.checked; },
  });
  return [
    el('div', { class: 'uniq-row' },
      el('label', { class: 'uniq-sort', for: 'lc-model' }, t('lc.model'), ' ', select),
      el('label', { class: 'uniq-sort', for: 'lc-fold' }, fold, ' ', t('lc.out_of_fold'))),
    el('p', { class: 'hint', id: 'lc-fold-help' }, lc.offer.available ? t('lc.out_of_fold_help') : t('lc.out_of_fold_off')),
  ];
}

/** What a finished check found, with the warning for images the model had learnt from. */
function summary(lc) {
  const { state } = lc;
  if (state.status !== 'done' || !state.scores) return [];
  const rows = [el('p', null, tn('lc.summary', state.checked || 0, { found: num(suspects(state.scores)) }))];
  if (state.scope) rows.push(el('p', { class: 'sim-note', id: 'lc-scope' }, icon('info'), t('lc.scope', { name: state.scope.name || '' })));
  if (isEstimate(state)) rows.push(el('p', { class: 'sim-note', id: 'lc-estimate' }, icon('info'), t('lc.estimate')));
  else if (state.out_of_fold) rows.push(el('p', { class: 'sim-note' }, icon('info'), t('lc.is_out_of_fold')));
  else if (state.seen_in_training) rows.push(el('p', { class: 'sim-note' }, icon('info'), tn('lc.seen', state.seen_in_training)));
  if (state.fiftyone_error) rows.push(el('p', { class: 'sim-note' }, icon('info'), t('lc.fo_failed', { error: state.fiftyone_error })));
  return rows;
}

/** Draws the block. */
function draw(lc) {
  const active = isActiveJob(lc.state);
  const classification = lc.page.classification ? lc.page.classification() : true;
  const noModel = needsModel(lc.models, classification);
  const mapReady = lc.page.mapReady ? lc.page.mapReady() : true;   // without the page's answer, nothing is waited for
  const startBtn = el('button', {
    type: 'button', class: 'btn', id: 'lc-start', disabled: active || noModel, onclick: (e) => start(lc, e.currentTarget),
  }, lc.state.status === 'done' ? t('lc.recheck') : t('lc.check'));
  if (!active && isLoading(lc.loaded, lc.models, mapReady, classification)) {
    fill(lc.node, el('h3', { id: 'h-lc' }, t('lc.title')), el('p', { class: 'muted' }, t('lc.intro')), el('p', { class: 'hint', id: 'lc-loading', role: 'status' }, t('common.loading')), lc.live);
    return;
  }
  const status = statusText(lc.state);
  const waiting = needsEmbeddings(lc.models, mapReady, classification) && !active;
  lc.live.textContent = status;
  fill(lc.node,
    el('h3', { id: 'h-lc' }, t('lc.title')),
    el('p', { class: 'muted' }, t('lc.intro')),
    el('div', { class: 'uniq-controls' }, ...controls(lc, active)),
    lc.models.length ? null : el('p', { class: 'hint', id: 'lc-no-models' }, noModel ? t('lc.needs_model') : t('lc.no_models')),
    waiting ? el('p', { class: 'hint', id: 'lc-not-computed' }, el('strong', null, t('sim.not_computed')), ' ', t('lc.needs_embeddings')) : null,
    el('div', { class: 'cur-actions' }, waiting ? el('button', { type: 'button', class: 'btn', id: 'lc-compute', onclick: (e) => lc.page.compute(e.currentTarget) }, t('sim.compute')) : startBtn, active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel(lc) }, t('lc.cancel')) : null),
    status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
    ...summary(lc),
    lc.list.node,
    lc.live);
}

/** The label check block. `page` gives {projectId, onChange, mapReady(), compute(button), classification(), task()} (
 *  `classification()` says whether the project is a classification, the only task the estimate without a model covers;
 *  `task()` is the type of the project, for the actions of the list of suspects); `onChange()` is called when a
 *  check finishes, so the counts of the step are read again; `mapReady()` says whether the similarity map has its
 *  embeddings and `compute(button)` starts it (the estimate without a model needs them). Returns {node, load, refresh,
 *  checkScope}: `refresh()` draws the block again when the map changes; `checkScope(scope, name, task)` checks
 *  only the images of a cluster or drawn group of the map (of the task, when one is given). */
export function labelCheckBlock(page) {
  /** @type {CheckBlock} */
  const lc = {
    page, projectId: page.projectId, onChange: page.onChange, state: {}, loaded: false, models: [], model: null, offer: { available: false, folds: 0 }, outOfFold: false,
    node: el('section', { class: 'lc', 'aria-labelledby': 'h-lc' }), live: el('p', { class: 'sr-only', 'aria-live': 'polite' }), poller: null, list: null,
  };
  lc.poller = poll(() => read(lc), { every: 2000, node: lc.node });
  lc.list = suspectsList({ projectId: page.projectId, task: page.task, onChange: page.onChange });
  draw(lc);
  return { node: lc.node, load: () => load(lc), refresh: () => draw(lc), checkScope: (scope, name, task = null) => start(lc, null, { scope, name, task }) };
}
