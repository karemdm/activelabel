// @ts-check
/* The Training step, the new-run dialog: the random search (#968). How many trainings are drawn and the seed of the
 * draw, the search sent to the server, and the combinations the server's plan drew, shown before the run is queued.
 * Each function receives the state of the dialog (`state`); `state.onChange()` tells the dialog that something changed. */
import { paramName } from './run_format.js';
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/** Most trainings a random search draws, and the largest seed of the draw (the same limits as the server). */
export const SEARCH_LIMITS = { trials: 50, seed: 2 ** 32 - 1 };

/**
 * One whole-number field of the search: the trials or the seed.
 * @param {NewRunState} state The state of the dialog.
 * @param {'trials'|'seed'} key The field.
 * @returns {HTMLElement} The field.
 */
function searchInput(state, key) {
  const id = `tr-search-${key}`;
  const input = el('input', { id, type: 'number', inputmode: 'numeric', autocomplete: 'off', min: key === 'trials' ? '1' : '0', max: String(SEARCH_LIMITS[key]), step: '1', value: state.st.search[key], 'aria-describedby': 'tr-search-err' });
  input.addEventListener('input', () => { state.st.search[key] = input.value; state.onChange(); });
  return el('div', { class: 'field' }, el('label', { for: id }, t(`tr.search_${key}`)), input);
}

/**
 * Builds the fields of the random search (trials and seed), hidden until the random mode is chosen.
 * @param {NewRunState} state The state of the dialog (`state.st.search` holds the texts of the two fields).
 * @returns {HTMLElement} The block; `state.searchErr` says what is wrong in it.
 */
export function searchFields(state) {
  state.searchErr = el('p', { class: 'tr-err', id: 'tr-search-err' });
  return el('div', { class: 'tr-search', hidden: true }, el('div', { class: 'tr-search-row' }, searchInput(state, 'trials'), searchInput(state, 'seed')),
    el('p', { class: 'hint' }, t('tr.search_help')), state.searchErr);
}

/**
 * Reads the trials and the seed of the random search.
 * @param {NewRunState} state The state of the dialog.
 * @returns {{trials?: number, seed?: number, error?: string}} The numbers, or the text of what is wrong.
 */
export function readSearch(state) {
  const out = {};
  for (const key of ['trials', 'seed']) {
    const n = Number(String(state.st.search[key]).trim());
    const low = key === 'trials' ? 1 : 0;
    if (String(state.st.search[key]).trim() === '' || !Number.isInteger(n) || n < low || n > SEARCH_LIMITS[key]) {
      return { error: t('tr.err_search', { field: t(`tr.search_${key}`), min: num(low), max: num(SEARCH_LIMITS[key]) }) };
    }
    out[key] = n;
  }
  return out;
}

/**
 * The searched settings of the request: a range as `{min, max, scale}`, a list of two values or more as it is.
 * @param {Object<string, Array<*>>} reads Setting -> its values, as the fields read them.
 * @param {Object<string, string>} ranges Setting -> `linear` or `log`, for the fields read as a range.
 * @returns {Object<string, *>} The space of the search (the other settings are fixed values).
 */
export function searchSpace(reads, ranges) {
  const space = {};
  for (const [name, list] of Object.entries(reads)) {
    if (ranges[name]) space[name] = { min: list[0], max: list[1], scale: ranges[name] };
    else if (list.length > 1) space[name] = list;
  }
  return space;
}

/**
 * Shows the combinations the server's plan drew (#968), or hides the list when there are none.
 * @param {HTMLElement} box The list's block in the dialog.
 * @param {Array<Object<string, *>>|null} drawn The `drawn` of the plan.
 * @param {function(string, *): string} valueOf The text of a value of a setting.
 * @returns {void}
 */
export function drawDrawn(box, drawn, valueOf) {
  box.hidden = !drawn || !drawn.length;
  if (box.hidden) { fill(box); return; }
  const items = drawn.map((combo) => el('li', null, Object.entries(combo).map(([name, v]) => `${paramName(name)} ${valueOf(name, v)}`).join(' · ')));
  fill(box, el('summary', null, tn('tr.search_drawn', drawn.length)), el('ol', { class: 'tr-drawn-list' }, ...items));
}
