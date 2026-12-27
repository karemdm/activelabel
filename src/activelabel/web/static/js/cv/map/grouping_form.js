// @ts-check
/* The choice of how the map is grouped (#667): automatic, a number of groups (k-means) or groups of free size
 * (HDBSCAN). It is the body of the "Regroup" dialog and the "Advanced" part of the "Compute map" dialog. */
import { el, fill } from '../../shell/dom.js';
import { num, parseNumber, t } from '../../shell/i18n.js';

const MAX_GROUPS = 50;     // most groups a person may ask for (the server refuses more)
const MIN_GROUP_SIZE = 2;  // smallest "smallest group" for HDBSCAN
const METHODS = ['auto', 'kmeans', 'hdbscan'];

/**
 * What the form keeps between drawings.
 * @typedef {object} GroupingFormState
 * @property {number} images How many images the map has (a number of groups never goes past it).
 * @property {{method?: string, groups?: number, min_size?: number}} current The grouping in use.
 * @property {string} method The method chosen.
 * @property {HTMLInputElement} groupsInput The number of groups (k-means).
 * @property {HTMLInputElement} sizeInput The smallest group (HDBSCAN).
 * @property {HTMLElement} error The line of the error.
 * @property {HTMLElement} options The radios and the field of the method chosen, under the legend of the group.
 */

/**
 * The form that asks how to group.
 * @param {object} options What the form starts from.
 * @param {number} [options.images] How many images the map has (a number of clusters never goes past it).
 * @param {{method?: string, groups?: number, min_size?: number}} [options.current] The grouping in use (shown first).
 * @param {number} [options.clusters] How many clusters it made (the number k-means starts from, #1739).
 * @returns {{node: HTMLElement, read: () => ({method: string, groups: number, min_size: number}|null)}} Its `node`
 *   (the options and the line of the error) and `read()`, which gives the choice, or shows why it cannot and gives
 *   null.
 */
export function groupingForm({ images = 0, current = {}, clusters = 0 }) {
  const state = /** @type {GroupingFormState} */ ({ images, current, method: METHODS.includes(String(current.method)) ? String(current.method) : 'auto' });
  state.groupsInput = el('input', { id: 'rg-groups', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(startGroups(current, clusters)), 'aria-describedby': 'rg-range rg-error' });
  state.sizeInput = el('input', { id: 'rg-size', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(Number(current.min_size) >= MIN_GROUP_SIZE ? current.min_size : 5), 'aria-describedby': 'rg-error' });
  state.error = el('p', { class: 'tr-form-error', id: 'rg-error', role: 'alert', hidden: true });
  state.options = el('div', { class: 'rg-options' });
  drawOptions(state);
  const group = el('fieldset', { class: 'rg-group' }, el('legend', null, t('sim.regroup.legend')), state.options);
  return { node: el('div', { class: 'rg-form' }, group, state.error), read: () => read(state) };
}

/**
 * The number of clusters k-means starts from: the one asked for last, else the clusters the map has now, else 4.
 * @param {{method?: string, groups?: number}} current The grouping in use.
 * @param {number} clusters How many clusters the map has now.
 * @returns {number} The number (2 to the largest allowed).
 */
export function startGroups(current, clusters) {
  if (current.method === 'kmeans' && Number(current.groups) >= 2) return Number(current.groups);
  return clusters >= 2 ? Math.min(clusters, MAX_GROUPS) : 4;
}
/**
 * One method of grouping as a radio, with its field while it is the one chosen.
 * @param {GroupingFormState} state
 * @param {string} value The method (`auto`, `kmeans` or `hdbscan`).
 * @param {HTMLElement|null} extra The field of the method, shown while it is chosen.
 * @returns {HTMLElement} The choice.
 */
function choice(state, value, extra) {
  return el('div', { class: 'rg-choice' },
    el('label', { class: 'radio-row' },
      el('input', { type: 'radio', name: 'rg-method', value, checked: value === state.method, onchange: () => { state.method = value; state.error.hidden = true; drawOptions(state); } }),
      el('span', null, el('strong', null, t(`sim.regroup.${value}`)), el('span', { class: 'muted' }, ` — ${t(`sim.regroup.${value}.help`)}`))),
    value === state.method ? extra : null);
}
/** @param {GroupingFormState} state */
function drawOptions(state) {
  fill(state.options,
    choice(state, 'auto', null),
    choice(state, 'kmeans', el('div', { class: 'field inline rg-field' }, el('label', { for: 'rg-groups' }, t('sim.regroup.groups')), state.groupsInput,
      el('p', { class: 'hint', id: 'rg-range' }, t('sim.regroup.groups_range', { max: num(mostGroups(state)) })))),
    choice(state, 'hdbscan', el('div', { class: 'field inline rg-field' }, el('label', { for: 'rg-size' }, t('sim.regroup.min_size')), state.sizeInput, el('p', { class: 'hint' }, t('sim.regroup.noise_hint')))));
}
/**
 * The most clusters k-means may be asked for: 50, and never more than the images.
 * @param {GroupingFormState} state The form.
 * @returns {number} The number.
 */
function mostGroups(state) {
  return Math.min(MAX_GROUPS, state.images || MAX_GROUPS);
}
/**
 * Shows why the form cannot be read and puts the focus on the field at fault.
 * @param {GroupingFormState} state
 * @param {string} key The key of the message.
 * @param {Record<string, string>} vars The values the message names.
 * @param {HTMLInputElement} input The field at fault.
 * @returns {null} Always null: the form gives no choice.
 */
function fail(state, key, vars, input) {
  state.error.textContent = t(key, vars);
  state.error.hidden = false;
  input.setAttribute('aria-invalid', 'true');
  input.focus();
  return null;
}
/**
 * Reads the choice, or shows why it cannot.
 * @param {GroupingFormState} state
 * @returns {{method: string, groups: number, min_size: number}|null} The choice, or null when a field is invalid.
 */
function read(state) {
  state.error.hidden = true;
  state.groupsInput.removeAttribute('aria-invalid');
  state.sizeInput.removeAttribute('aria-invalid');
  const body = { method: state.method, groups: 0, min_size: 5 };
  if (state.method === 'kmeans') {
    const n = parseNumber(state.groupsInput.value);
    const most = mostGroups(state);
    if (!Number.isInteger(n) || n < 2 || n > most) return fail(state, 'sim.regroup.groups_invalid', { max: num(most) }, state.groupsInput);
    body.groups = n;
  } else if (state.method === 'hdbscan') {
    const n = parseNumber(state.sizeInput.value);
    if (!Number.isInteger(n) || n < MIN_GROUP_SIZE) return fail(state, 'sim.regroup.min_size_invalid', { min: num(MIN_GROUP_SIZE) }, state.sizeInput);
    body.min_size = n;
  }
  return body;
}
