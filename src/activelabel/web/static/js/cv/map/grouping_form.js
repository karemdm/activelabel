// @ts-check
/* The choice of how the map is grouped (#667): automatic, a number of groups (k-means) or groups of free size
 * (HDBSCAN). It is the body of the "Regroup" dialog and the "Advanced" part of the "Compute map" dialog. */
import { el, fill } from '../../shell/dom.js';
import { num, parseNumber, t } from '../../shell/i18n.js';

const MAX_GROUPS = 50;     // most groups a person may ask for (the server refuses more)
const MIN_GROUP_SIZE = 2;  // smallest "smallest group" for HDBSCAN
const METHODS = ['auto', 'kmeans', 'hdbscan'];

/**
 * The form that asks how to group.
 * @param {{images?: number, current?: {method?: string, groups?: number, min_size?: number}}} options `images` is how
 *   many images the map has (a number of groups never goes past it), `current` the grouping in use (shown first).
 * @returns {{node: HTMLElement, read: () => ({method: string, groups: number, min_size: number}|null)}} Its `node`
 *   (the options and the line of the error) and `read()`, which gives the choice, or shows why it cannot and gives
 *   null.
 */
export function groupingForm({ images = 0, current = {} }) {
  const fm = { images, current, method: METHODS.includes(String(current.method)) ? String(current.method) : 'auto' };
  fm.groupsInput = el('input', { id: 'rg-groups', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(Number(current.groups) >= 2 ? current.groups : 4), 'aria-describedby': 'rg-error' });
  fm.sizeInput = el('input', { id: 'rg-size', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(Number(current.min_size) >= MIN_GROUP_SIZE ? current.min_size : 5), 'aria-describedby': 'rg-error' });
  fm.error = el('p', { class: 'tr-form-error', id: 'rg-error', role: 'alert', hidden: true });
  fm.options = el('div', { class: 'rg-options' });
  drawOptions(fm);
  return { node: el('div', { class: 'rg-form' }, fm.options, fm.error), read: () => read(fm) };
}

function choice(fm, value, extra) {
  return el('div', { class: 'rg-choice' },
    el('label', { class: 'radio-row' },
      el('input', { type: 'radio', name: 'rg-method', value, checked: value === fm.method, onchange: () => { fm.method = value; fm.error.hidden = true; drawOptions(fm); } }),
      el('span', null, el('strong', null, t(`sim.regroup.${value}`)), el('span', { class: 'muted' }, ` — ${t(`sim.regroup.${value}.help`)}`))),
    value === fm.method ? extra : null);
}
function drawOptions(fm) {
  fill(fm.options,
    choice(fm, 'auto', null),
    choice(fm, 'kmeans', el('div', { class: 'field inline rg-field' }, el('label', { for: 'rg-groups' }, t('sim.regroup.groups')), fm.groupsInput)),
    choice(fm, 'hdbscan', el('div', { class: 'field inline rg-field' }, el('label', { for: 'rg-size' }, t('sim.regroup.min_size')), fm.sizeInput, el('p', { class: 'hint' }, t('sim.regroup.noise_hint')))));
}
function fail(fm, key, vars, input) {
  fm.error.textContent = t(key, vars);
  fm.error.hidden = false;
  input.setAttribute('aria-invalid', 'true');
  input.focus();
  return null;
}
function read(fm) {
  fm.error.hidden = true;
  fm.groupsInput.removeAttribute('aria-invalid');
  fm.sizeInput.removeAttribute('aria-invalid');
  const body = { method: fm.method, groups: 0, min_size: 5 };
  if (fm.method === 'kmeans') {
    const n = parseNumber(fm.groupsInput.value);
    const most = Math.min(MAX_GROUPS, fm.images || MAX_GROUPS);
    if (!Number.isInteger(n) || n < 2 || n > most) return fail(fm, 'sim.regroup.groups_invalid', { max: num(most) }, fm.groupsInput);
    body.groups = n;
  } else if (fm.method === 'hdbscan') {
    const n = parseNumber(fm.sizeInput.value);
    if (!Number.isInteger(n) || n < MIN_GROUP_SIZE) return fail(fm, 'sim.regroup.min_size_invalid', { min: num(MIN_GROUP_SIZE) }, fm.sizeInput);
    body.min_size = n;
  }
  return body;
}
