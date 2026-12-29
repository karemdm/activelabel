// @ts-check
/* The uniqueness of the images in the Curation step (#667): a score from 0 to 1 relative to the project (low when the
 * three nearest images are close, 1 for the most isolated one; a single twin does not bring it near 0, #1937),
 * computed on the embeddings of the similarity map. The block computes it (a job of the
 * global queue, like the map) and the controls sort the grid by it and keep only the images below a value. */
import { api, publishFailure } from '../../shell/api.js';
import { mapNeededNote } from '../map/map_needed.js';
import { el, fill, icon } from '../../shell/dom.js';
import { nf2, num, parseNumber, t, tn, tr } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';

/**
 * What the block keeps: the page's fields, its nodes, the answer of the server and what is chosen.
 * @typedef {object} UniquenessBlock
 * @property {{projectId: number, onChange?: () => void, compute?: (button: HTMLButtonElement) => void}} page What the step gives the block.
 * @property {number} projectId The project.
 * @property {(() => void)|undefined} onChange Called when the grid must be asked again.
 * @property {HTMLElement} node The block's section.
 * @property {HTMLElement} controls The sort and filter controls.
 * @property {HTMLElement} live The line read aloud.
 * @property {Record<string, any>} state The last answer of the endpoint (`status`, `scored`, ...).
 * @property {boolean} mapReady Whether the similarity map exists: the scores are made from its embeddings.
 * @property {string} sort The chosen sort (one of SORTS).
 * @property {number|null} below Keep only the images below this value, or null.
 * @property {string} belowText What is typed in the "below" field.
 * @property {boolean} belowError Whether that text is not a number from 0 to 1.
 * @property {boolean} hadScores Whether scores existed at the last read.
 * @property {ReturnType<typeof poll>} poller Reads the state while a job runs.
 * @property {() => Promise<boolean>} readFn Reads the state.
 * @property {() => Promise<void>} cancelFn Cancels the job.
 * @property {() => *} loadFn Starts reading the state.
 * @property {() => {sort: string, uniqueBelow: number|null}} queryFn The sort and filter for the grid.
 */

export const SORTS = ['', 'uniqueness_desc', 'uniqueness_asc'];

/**
 * The line that says where the scoring is.
 * @param {Record<string, any>} state The last answer of the endpoint (`status`, `phase`, `error`, ...).
 * @returns {string} The text, empty when nothing is to be said.
 */
export function statusText(state) {
  if (state.status === 'queued') return queuedText(state);
  if (state.status === 'running') return tr(`uniq.phase.${state.phase || 'scoring'}`, t('uniq.phase.scoring'));
  if (state.status === 'failed') return t('uniq.failed', { error: state.error === 'interrupted' ? t('uniq.interrupted') : state.error || '' });
  if (state.status === 'cancelled') return t('sim.cancelled');
  return '';
}

/**
 * The value typed in the "below" field: a number from 0 to 1, or NaN. Empty is null (no filter).
 * @param {string} text What is typed in the field.
 * @returns {number|null} The value, null for an empty text, NaN for an invalid one.
 */
export function parseBelow(text) {
  if (!String(text).trim()) return null;
  const value = parseNumber(text);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : NaN;
}

/**
 * The uniqueness block. `page` gives {projectId, onChange}. Returns {node, controls, load, setMap, query}.
 * `onChange()` is called when the grid must be asked again (a new sort or filter, or scores that appeared or went).
 * @param {{projectId: number, onChange?: () => void, compute?: (button: HTMLButtonElement) => void}} page What the step gives the block.
 * @returns {{node: HTMLElement, controls: HTMLElement, load: () => *, query: () => {sort: string, uniqueBelow: number|null}, setMap: (ready: boolean) => void, filterBelow: (value: number|null|undefined) => void}} The block's nodes and its operations.
 */
export function uniquenessBlock(page) {
  const block = /** @type {UniquenessBlock} */ ({
    page, projectId: page.projectId, onChange: page.onChange, state: {}, mapReady: false, sort: '', below: null, belowText: '', belowError: false, hadScores: false,
    readFn: () => read(block), cancelFn: () => cancel(block), loadFn: () => load(block), queryFn: () => query(block),
  });
  mountBlock(block);
  return {
    node: block.node, controls: block.controls, load: block.loadFn, query: block.queryFn,
    /** Tells whether the similarity map exists: the scores are made from its embeddings. */
    setMap(ready) { if (ready !== block.mapReady) { block.mapReady = ready; draw(block); } },
    /** Keeps only the images below this value, or every image with null (#865: the low-uniqueness tile). */
    filterBelow(value) { applyBelow(block, value == null ? '' : nf2.format(value)); },
  };
}

/**
 * Makes the nodes of the block, starts its poller and draws it.
 * @param {UniquenessBlock} block The block.
 */
function mountBlock(block) {
  block.node = el('section', { class: 'uniq', 'aria-labelledby': 'h-uniq' });
  block.controls = el('div', { class: 'uniq-controls', hidden: true });
  block.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  block.poller = poll(block.readFn, { every: 2000, node: block.node });
  draw(block);
}

/**
 * @param {UniquenessBlock} block The block.
 * @returns {boolean} Whether some images have a score.
 */
function hasScores(block) {
  return (block.state.scored || 0) > 0;
} // the grid sorts and filters on the server: only the count is needed
/**
 * @param {UniquenessBlock} block The block.
 * @returns {{sort: string, uniqueBelow: number|null}} The sort and filter for the grid.
 */
function query(block) {
  return ({ sort: block.sort, uniqueBelow: block.below });
}
/**
 * @param {UniquenessBlock} block The block.
 */
function changed(block) { if (block.onChange) block.onChange(); }
/**
 * @param {UniquenessBlock} block The block.
 * @returns {Promise<boolean>} True while the job is still active (the poller goes on).
 */
async function read(block) {
  const was = block.state.status;
  try {
    block.state = (await api('GET', `/projects/${block.projectId}/curation/uniqueness`)) || {};   // a light answer: how many scored (#902)
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return false;
  }
  const has = hasScores(block);
  const stale = !has && (block.sort || block.below != null);   // nothing left to sort or filter by
  if (stale) { block.sort = ''; block.below = null; block.belowText = ''; block.belowError = false; }
  draw(block);
  if (stale || has !== block.hadScores || (was !== block.state.status && block.state.status === 'done')) {
    block.hadScores = has;
    changed(block);
  }
  return isActiveJob(block.state);
}
/**
 * @param {UniquenessBlock} block The block.
 * @returns {Promise<void>} Settles when the first read ends.
 */
function load(block) {
  return block.poller.start();
}
/**
 * @param {UniquenessBlock} block The block.
 * @param {HTMLButtonElement} button The button that was pressed (disabled while the job starts).
 * @returns {Promise<void>} Settles when the job was asked for.
 */
async function start(block, button) {
  button.disabled = true;
  try {
    block.state = await api('POST', `/projects/${block.projectId}/curation/uniqueness`);
    toast(t('uniq.started'), 'info', 4000);
    draw(block);
    block.poller.start(1000);
  } catch (err) {
    toastError(err);
    button.disabled = false;
  }
}
/**
 * @param {UniquenessBlock} block The block.
 * @returns {Promise<void>} Settles when the job was canceled and the state read again.
 */
async function cancel(block) {
  try {
    await cancelById(block.state && block.state.job);
    load(block);
  } catch (err) { toastError(err); }
}
/**
 * @param {UniquenessBlock} block The block.
 * @param {string} text What goes in the "below" field ('' for no filter).
 */
function applyBelow(block, text) {
  block.belowText = text;
  const value = parseBelow(text);
  block.belowError = Number.isNaN(value);
  if (block.belowError) { drawControls(block); return; }
  block.below = value;
  drawControls(block);
  changed(block);
}
/** @param {UniquenessBlock} block The block. */
function drawControls(block) {
  block.controls.hidden = !hasScores(block);
  if (!hasScores(block)) { fill(block.controls); return; }
  const sortSel = el('select', { id: 'uniq-sort', class: 'tr-select', onchange: (e) => { block.sort = e.target.value; drawControls(block); changed(block); } },
    ...SORTS.map((s) => el('option', { value: s, selected: s === block.sort }, t(`uniq.sort.${s || 'none'}`))));
  const input = el('input', {
    id: 'uniq-below', type: 'text', inputmode: 'decimal', autocomplete: 'off', value: block.belowText, placeholder: nf2.format(0.3),
    'aria-invalid': block.belowError ? 'true' : null, 'aria-describedby': 'uniq-below-help',
  });
  const clear = () => { block.below = null; block.belowError = false; applyBelow(block, ''); };
  const form = el('form', { class: 'uniq-below', novalidate: true, onsubmit: (e) => { e.preventDefault(); applyBelow(block, input.value); } },
    el('label', { for: 'uniq-below' }, t('uniq.below_label')),
    input,
    el('button', { type: 'submit', class: 'btn' }, t('uniq.below_apply')),
    block.below != null ? el('button', { type: 'button', class: 'btn', onclick: clear }, t('uniq.below_clear')) : null);
  fill(block.controls,
    el('div', { class: 'uniq-row' },
      el('label', { class: 'uniq-sort', for: 'uniq-sort' }, t('uniq.sort_label'), ' ', sortSel),
      form),
    el('p', { class: block.belowError ? 'tr-form-error' : 'hint', id: 'uniq-below-help', role: block.belowError ? 'alert' : null },
      block.belowError ? t('uniq.below_invalid') : t('uniq.below_help')));
}
/** @param {UniquenessBlock} block The block. */
function draw(block) {
  const active = isActiveJob(block.state);
  const has = hasScores(block);
  const blocked = !block.mapReady && !active;
  const startBtn = el('button', {
    type: 'button', class: 'btn', disabled: active || !block.mapReady,
    'aria-describedby': blocked ? 'uniq-reason' : null, onclick: (e) => start(block, e.currentTarget),
  }, has ? t('uniq.recompute') : t('uniq.compute'));
  const actions = el('div', { class: 'cur-actions' }, startBtn,
    active ? el('button', { type: 'button', class: 'btn', onclick: block.cancelFn }, t('uniq.cancel')) : null);
  const status = statusText(block.state);
  block.live.textContent = status;
  const body = [];
  if (has) {
    body.push(el('p', null, tn('uniq.summary', block.state.scored), block.state.missing ? ` ${t('uniq.missing', { n: num(block.state.missing) })}` : ''));
    if (block.state.outdated) body.push(el('p', { class: 'sim-note' }, icon('info'), t('uniq.outdated')));
    if (block.state.other_model) body.push(el('p', { class: 'sim-note' }, icon('info'), t('uniq.other_model')));
    if (block.state.fiftyone_error) body.push(el('p', { class: 'sim-note' }, icon('info'), publishFailure('uniq', block.state.fiftyone_error)));
  }
  fill(block.node,
    el('h2', { id: 'h-uniq' }, t('uniq.title')),
    el('p', { class: 'muted' }, t('uniq.intro')),
    actions,
    blocked ? mapNeededNote(t('uniq.needs_map'), block.page.compute, { id: 'uniq-reason' }) : null,
    status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
    ...body,
    block.live);
  drawControls(block);
}
