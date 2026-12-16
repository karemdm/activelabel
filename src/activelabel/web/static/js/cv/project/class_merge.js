// @ts-check
/* The "Merge with…" dialog of the Classes settings (#1504): the class to merge into and, before confirming,
 * how many labels change. It only asks; the page sends the request. */
import { openModal } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/**
 * What the dialog says will happen.
 * @param {string} source The class that goes away.
 * @param {string} target The class that receives its labels.
 * @param {Record<string, number> | null} labels The labels of each class (null: not read).
 * @returns {string} The sentence.
 */
export function mergeText(source, target, labels) {
  if (!labels) return t('ps.merge_text_unknown', { source, target });
  const n = labels[source] || 0;
  return tn('ps.merge_text', n, { n: num(n), source, target });
}

/**
 * Asks which class to merge `source` into.
 * @param {object} o
 * @param {string} o.source The class that goes away.
 * @param {string[]} o.classes The classes of the project.
 * @param {Record<string, number> | null} o.labels The labels of each class (null: not read).
 * @returns {Promise<string | null>} The target, or null when cancelled.
 */
export function mergeDialog({ source, classes, labels }) {
  return new Promise((resolve) => {
    const others = classes.filter((c) => c !== source);
    const select = /** @type {HTMLSelectElement} */ (el('select', { id: 'ps-merge-target' }, ...others.map((c) => el('option', { value: c }, c))));
    const text = el('p', { role: 'status', 'aria-live': 'polite' }, mergeText(source, others[0], labels));
    select.addEventListener('change', () => { text.textContent = mergeText(source, select.value, labels); });
    const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog', 'aria-label': t('ps.merge_title', { name: source }) },
      el('form', { method: 'dialog', class: 'dialog-body' },
        el('h2', null, t('ps.merge_title', { name: source })),
        el('label', { for: 'ps-merge-target' }, t('ps.merge_target')),
        select,
        text,
        el('div', { class: 'form-actions' },
          el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel')),
          el('button', { type: 'submit', value: 'ok', class: 'btn danger' }, t('ps.merge_confirm'))))));
    dlg.addEventListener('close', () => { const ok = dlg.returnValue === 'ok'; dlg.remove(); resolve(ok ? select.value : null); });
    document.body.appendChild(dlg);
    openModal(dlg);
    select.focus();
  });
}
