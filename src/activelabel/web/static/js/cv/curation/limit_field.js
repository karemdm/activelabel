// @ts-check
/* Step 3, Curation: one limit as a number field that knows its range (#4187). The ranges come from the server
 * (`limit_ranges` of the curation summary, the table it checks against), so the field and the server never
 * disagree. A value outside the range, or a pair out of order, marks its field at once, with the range written
 * beside it, and the counts go on for the limits that are fine. */
import { contradictoryLimits } from './curation_tiles.js';
import { el } from '../../shell/dom.js';
import { t, tr } from '../../shell/i18n.js';

/** @typedef {{min: number, max: number, step?: number, whole?: boolean}} LimitRange */

/**
 * One limit as a labeled number field (named after the limit), with the line that tells what is wrong with it.
 * @param {string} k The name of the limit.
 * @param {number|string} v Its value now.
 * @param {LimitRange|null} [range] Its range from the server; a field with none takes any number.
 * @returns {HTMLElement} The field.
 */
export function limitField(k, v, range = null) {
  const id = `th-${k}`;
  const attrs = { id, name: k, type: 'number', inputmode: 'decimal', step: 'any', value: String(v), 'aria-describedby': `${id}-error` };
  if (range) {
    Object.assign(attrs, { min: String(range.min), max: String(range.max), step: String(range.step || (range.whole ? 1 : 'any')) });
    if (range.whole) attrs['data-whole'] = '1';
    attrs['inputmode'] = range.whole ? 'numeric' : 'decimal';
  }
  return el('div', { class: 'field inline' }, el('label', { for: id }, tr(`threshold.${k}`, k)),
    el('input', attrs), el('p', { class: 'field-error th-error', id: `${id}-error`, hidden: true }));
}

/**
 * What is wrong with the range of one field.
 * @param {HTMLInputElement} input The field.
 * @returns {string} The message ("Between 0 and 1"), or '' when the value is fine, empty or has a range of none.
 */
function rangeMessage(input) {
  const text = input.value.trim();
  if (text === '' || input.min === '' || input.max === '' || !Number.isFinite(Number(text))) return '';
  const value = Number(text);
  const params = { min: input.min, max: input.max };
  if (value < Number(input.min) || value > Number(input.max)) return t(input.dataset.whole ? 'cur.limit_whole' : 'cur.limit_range', params);
  return input.dataset.whole && !Number.isInteger(value) ? t('cur.limit_whole', params) : '';
}

/**
 * Show or clear the problem of one field.
 * @param {HTMLFormElement} form The limits form.
 * @param {string} name The limit.
 * @param {string} message What is wrong ('' clears it).
 * @returns {void}
 */
function mark(form, name, message) {
  const input = form.querySelector(`input[name="${name}"]`);
  const line = input && input.closest('.field') && input.closest('.field').querySelector('.th-error');
  if (!input || !line) return;
  if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
  line.textContent = message;
  /** @type {HTMLElement} */ (line).hidden = !message;
}

/**
 * Check every limit of the form against its range and its pair, and mark the fields that are wrong.
 * @param {HTMLFormElement} form The limits form.
 * @returns {{names: string[], message: string}[]} The problems found: the fields at fault and the message of each.
 */
export function checkLimits(form) {
  const inputs = /** @type {HTMLInputElement[]} */ ([...form.querySelectorAll('input[name]')]);
  /** @type {{names: string[], message: string}[]} */
  const problems = [];
  const values = {};
  for (const input of inputs) {
    const message = rangeMessage(input);
    mark(form, input.name, message);
    if (message) problems.push({ names: [input.name], message });
    else if (input.value.trim() !== '' && Number.isFinite(Number(input.value))) values[input.name] = Number(input.value);
  }
  const pair = contradictoryLimits(values);
  if (pair) {
    const [low, high] = pair;
    const message = t('cur.threshold_order', { low: tr(`threshold.${low}`, low), high: tr(`threshold.${high}`, high) });
    mark(form, low, message);
    mark(form, high, message);
    problems.push({ names: [low, high], message });
  }
  return problems;
}
