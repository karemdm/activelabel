// @ts-check
/* The automatic resume card of the settings page (#3436): whether the trainings and pre-annotations a restart of
 * the server cut go on by themselves at the next start (on by default). */
import { api } from '../shell/api.js';
import { el, icon } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';

/**
 * Turns the automatic resume on or off; the switch goes back when the server refuses.
 * @param {HTMLInputElement} toggle The switch.
 * @returns {Promise<void>} Resolves when the server answered.
 */
export async function changeAutoResume(toggle) {
  const wanted = toggle.checked;
  try {
    toggle.checked = !!(await api('PUT', '/training/auto-resume', { json: { enabled: wanted } })).enabled;
  } catch (err) {
    toggle.checked = !wanted;
    toastError(err);
  }
}

/**
 * The card of the automatic resume; it reads the setting when it is made.
 * @returns {HTMLElement} The card.
 */
export function autoResumeCard() {
  const toggle = /** @type {HTMLInputElement} */ (el('input', { type: 'checkbox', role: 'switch', class: 'switch', id: 'auto-resume-on', checked: true }));
  toggle.addEventListener('change', () => changeAutoResume(toggle));
  api('GET', '/training/auto-resume').then((state) => { toggle.checked = !!state.enabled; }).catch(toastError);
  return el('section', { class: 'card feature-card settings-wide', 'aria-labelledby': 'auto-resume-title' },
    el('div', { class: 'feature-head' }, el('h3', { id: 'auto-resume-title' }, icon('refresh', 20), t('settings.auto_resume_title'))),
    el('p', { class: 'muted' }, t('settings.auto_resume_help')),
    el('label', { class: 'check', for: 'auto-resume-on' }, toggle, t('settings.auto_resume_on')));
}
