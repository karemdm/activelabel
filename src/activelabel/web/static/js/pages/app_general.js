// @ts-check
/* Two cards of App settings > General (#4057), as in Continuous Learning (templates/index.html, #pace-card and
 * set-api; components/learning-pace.js): the time limit of the model processes (GET/PUT /api/settings/job-limit,
 * 0 for no limit) and, for developers, the address of the API with its openapi.json. */
import { api } from '../shell/api.js';
import { el } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';

/** The highest limit the server keeps, in minutes (one week). */
export const MAX_MINUTES = 10080;

/**
 * Saves the limit typed in the field; a value out of range is shown as invalid and not sent, and the field
 * goes back to the kept value when the server refuses.
 * @param {HTMLInputElement} input The field of the limit, in minutes.
 * @returns {Promise<void>} Resolves when the server answered (or at once for an invalid value).
 */
export async function saveLimit(input) {
  const minutes = Number(input.value || '0');
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_MINUTES) {
    input.reportValidity();
    return;
  }
  const before = input.dataset.saved || '0';
  try {
    const saved = await api('PUT', '/settings/job-limit', { json: { minutes } });
    input.value = input.dataset.saved = String(saved.minutes);
  } catch (err) {
    input.value = before;
    toastError(err);
  }
}

/**
 * The card of the time limit of the processes; it reads the setting when it is made.
 * @returns {HTMLElement} The card.
 */
export function jobLimitCard() {
  const input = /** @type {HTMLInputElement} */ (el('input', {
    type: 'number', id: 'job-limit', class: 'job-limit', inputmode: 'numeric', min: '0', max: String(MAX_MINUTES), step: '1',
    value: '0', autocomplete: 'off', 'aria-describedby': 'job-limit-help',
  }));
  input.addEventListener('change', () => saveLimit(input));
  api('GET', '/settings/job-limit').then((state) => { input.value = input.dataset.saved = String(state.minutes ?? 0); }).catch(toastError);
  return el('section', { class: 'card feature-card', 'aria-labelledby': 'set-processes' },
    el('div', { class: 'feature-head' }, el('h2', { id: 'set-processes' }, t('settings.processes'))),
    el('label', { class: 'settings-label', for: 'job-limit' }, t('settings.job_limit')),
    input,
    el('p', { class: 'muted', id: 'job-limit-help' }, t('settings.job_limit_help')));
}

/**
 * The card for developers: the address of the API, for scripts and other programs, and its openapi.json.
 * @param {string} [origin] The address of the app (the page's own by default).
 * @returns {HTMLElement} The card.
 */
export function developersCard(origin = window.location.origin) {
  return el('section', { class: 'card feature-card', 'aria-labelledby': 'set-api' },
    el('div', { class: 'feature-head' }, el('h2', { id: 'set-api' }, t('settings.developers'))),
    el('p', { class: 'api-address' }, `${t('settings.api_address')}:`, el('br'), el('code', { 'data-api-address': '' }, `${origin}/api`), ' (',
      el('a', { href: `${origin}/openapi.json`, target: '_blank', rel: 'noopener' }, el('code', null, 'openapi.json')), ')'));
}
