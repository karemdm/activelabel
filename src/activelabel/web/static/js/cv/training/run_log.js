// @ts-check
/* The log of a training run: a dialog with the end of what the run wrote (downloads, setup lines, warnings, the epochs),
 * kept up to date while the run goes, with a link to download the whole file. */
import { api } from '../../shell/api.js';
import { openModal } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { poll } from '../../shell/poll.js';
import { toastError } from '../../shell/toast.js';

const LINES = 500;   // lines of the end of the log that are asked

/**
 * Opens the dialog with the end of the log of a run; focus goes back to the button that opened it.
 * @param {number} projectId The project.
 * @param {number} number The run.
 * @param {() => boolean} isActive Whether the run is still going: the dialog reads the log again every 2 s until it is not.
 * @param {HTMLElement|null} trigger The button that opened the dialog.
 * @returns {Promise<void>} Resolves when the dialog is closed.
 */
export function showRunLog(projectId, number, isActive, trigger) {
  return new Promise((resolve) => {
    const title = t('tr.log_title', { n: number });
    const body = el('pre', { class: 'pre-log', tabindex: '0', 'aria-label': title }, t('common.loading'));
    const dlg = el('dialog', { class: 'dialog wide', 'aria-label': title },
      el('div', { class: 'dialog-body' },
        el('h2', null, title),
        el('p', { class: 'hint' }, t('tr.log_help', { n: String(LINES) })),
        body,
        el('div', { class: 'form-actions' },
          el('a', { class: 'btn', 'data-act': 'log-download', href: `/api/projects/${projectId}/runs/${number}/log.txt`, download: '' }, icon('download', 16), t('tr.log_download')),
          el('button', { type: 'button', class: 'btn', 'data-act': 'close', onclick: () => dlg.close() }, t('common.close')))));
    const poller = poll(async () => {
      const r = await api('GET', `/projects/${projectId}/runs/${number}/log?lines=${LINES}`);
      const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 24;   // a person reading older lines is not pulled down
      body.textContent = (r.lines || []).join('\n') || t('tr.log_empty');
      if (atEnd) body.scrollTop = body.scrollHeight;
      return isActive();
    }, { every: 2000, node: dlg, onError: (err) => { toastError(err); return false; } });
    dlg.addEventListener('close', () => { poller.stop(); dlg.remove(); if (trigger && trigger.isConnected) trigger.focus(); resolve(); });
    document.body.appendChild(dlg);
    openModal(dlg);
    poller.start();
  });
}
