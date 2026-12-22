// @ts-check
/* The log of a pre-annotation run (#1809): a dialog with the end of what the run wrote, from the history of the
 * Pre-annotate tab. */
import { api } from '../../shell/api.js';
import { openModal } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

const LINES = 500;   // lines of the end of the log that are asked

/**
 * Opens the dialog with the end of the log of a run; focus goes back to the button that opened it.
 * @param {number} projectId The project.
 * @param {{number: number}} run The pre-annotation run.
 * @param {HTMLElement|null} trigger The button that opened the dialog.
 * @returns {Promise<void>} Resolves when the dialog is closed.
 */
export function showRunLog(projectId, run, trigger) {
  return new Promise((resolve) => {
    const title = t('pre.log_title', { n: run.number });
    const body = el('pre', { class: 'pre-log', tabindex: '0', 'aria-label': title }, t('common.loading'));
    const dlg = el('dialog', { class: 'dialog wide', 'aria-label': title },
      el('div', { class: 'dialog-body' },
        el('h2', null, title),
        el('p', { class: 'hint' }, t('pre.log_help', { n: String(LINES) })),
        body,
        el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.close')))));
    dlg.addEventListener('close', () => { dlg.remove(); if (trigger && trigger.isConnected) trigger.focus(); resolve(); });
    document.body.appendChild(dlg);
    openModal(dlg);
    api('GET', `/projects/${projectId}/preannotations/${run.number}/log?lines=${LINES}`)
      .then((r) => { body.textContent = (r.lines || []).join('\n') || t('pre.log_empty'); body.scrollTop = body.scrollHeight; })
      .catch((err) => { body.textContent = ''; toastError(err); });
  });
}
