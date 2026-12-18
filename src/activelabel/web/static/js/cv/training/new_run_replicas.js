// @ts-check
/* The Training step, the new-run dialog: replicas (#965). One configuration trained with several seeds, one after
 * the other: the first is the seed of the hyperparameters, the next ones follow it. The run's value is the mean over
 * the seeds with its 95 % interval, and only the weights of the best replica are kept.
 * Each function receives the state of the dialog (`state`); `state.onChange()` tells the dialog that something changed. */
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/** How many seeds replicas take (the default of the field and of "Repeat with seeds"), and the largest seed. */
export const REPLICAS = { min: 2, max: 50, preset: 5, seedMax: 2 ** 31 - 1 };

/**
 * Builds the field of the number of seeds, hidden until the replicas mode is chosen.
 * @param {NewRunState} state The state of the dialog (`state.st.replicas` holds the text of the field).
 * @returns {HTMLElement} The block; `state.replicaErr` says what is wrong, `state.replicaSeeds` which seeds are trained.
 */
export function replicaFields(state) {
  const input = el('input', { id: 'tr-replicas', type: 'number', inputmode: 'numeric', autocomplete: 'off', min: String(REPLICAS.min), max: String(REPLICAS.max), step: '1', value: state.st.replicas, 'aria-describedby': 'tr-replicas-seeds tr-replicas-err' });
  input.addEventListener('input', () => { state.st.replicas = input.value; state.onChange(); });
  state.replicaSeeds = el('p', { class: 'hint', id: 'tr-replicas-seeds' });
  state.replicaErr = el('p', { class: 'tr-err', id: 'tr-replicas-err' });
  return el('div', { class: 'tr-search', hidden: true },
    el('div', { class: 'tr-search-row' }, el('div', { class: 'field' }, el('label', { for: input.id }, t('tr.replicas_count')), input)),
    state.replicaSeeds, state.replicaErr);
}

/**
 * The seeds of the replicas: the seed of the hyperparameters, then the next ones.
 * @param {string} text The text of the number of seeds.
 * @param {number} first The first seed (the seed field's value).
 * @returns {{seeds?: number[], error?: string}} The seeds, or the text of what is wrong.
 */
export function readReplicas(text, first) {
  const n = Number(String(text).trim());
  if (String(text).trim() === '' || !Number.isInteger(n) || n < REPLICAS.min || n > REPLICAS.max) {
    return { error: t('tr.err_replicas', { min: num(REPLICAS.min), max: num(REPLICAS.max) }) };
  }
  const start = Number.isInteger(first) ? first : 0;
  if (start + n - 1 > REPLICAS.seedMax) return { error: t('tr.err_replicas_seed', { max: num(REPLICAS.seedMax - n + 1) }) };
  return { seeds: Array.from({ length: n }, (_, i) => start + i) };
}

/**
 * Says which seeds the replicas train (or what is wrong) under the field.
 * @param {NewRunState} state The state of the dialog.
 * @param {{seeds?: number[], error?: string}} read What {@link readReplicas} answered.
 * @returns {void}
 */
export function drawReplicas(state, read) {
  state.replicaErr.textContent = read.error || '';
  state.replicaSeeds.textContent = read.seeds ? t('tr.replicas_seeds', { first: String(read.seeds[0]), last: String(read.seeds[read.seeds.length - 1]) }) : '';
}

/**
 * The number of seeds a preset asks for: the seeds of a repeated replicas run, else the default.
 * @param {object|null} preset The configuration of the run to repeat, with `replicas` when "Repeat with seeds" asked.
 * @returns {string} The text of the field.
 */
export function presetReplicas(preset) {
  const seeds = preset && preset.grid && Array.isArray(preset.grid.seed) ? preset.grid.seed : null;
  return String(preset && preset.replicas ? preset.replicas : seeds && seeds.length > 1 ? seeds.length : REPLICAS.preset);
}
