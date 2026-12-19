// @ts-check
/* The "Merge with…" dialog of the Classes settings (#1504): the class to merge into and, before confirming,
 * how many labels change. It only asks; the page sends the request. */
import { classPicker } from '../../shell/class_picker.js';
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
 * @param {number|string} [o.projectId] The project (the classes used last are kept for it).
 * @returns {Promise<string | null>} The target (the confirm button waits for one), or null when cancelled.
 */
export function mergeDialog({ source, classes, labels, projectId }) {
  return new Promise((resolve) => {
    const others = classes.filter((c) => c !== source);
    const confirm = el('button', { type: 'submit', value: 'ok', class: 'btn danger', disabled: true }, t('ps.merge_confirm'));
    const text = el('p', { role: 'status', 'aria-live': 'polite' });
    const select = classPicker({
      id: 'ps-merge-target', projectId, label: t('ps.merge_target'), emptyText: t('ps.merge_pick'), classes: () => others,
      counts: async () => labels || {},
      onPick: (name) => { confirm.disabled = !name; text.textContent = name ? mergeText(source, name, labels) : ''; },
    });
    const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog', 'aria-label': t('ps.merge_title', { name: source }) },
      el('form', { method: 'dialog', class: 'dialog-body' },
        el('h2', null, t('ps.merge_title', { name: source })),
        select.node,
        text,
        el('div', { class: 'form-actions' },
          el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel')),
          confirm))));
    dlg.addEventListener('close', () => { const ok = dlg.returnValue === 'ok'; dlg.remove(); resolve(ok ? select.value() : null); });
    document.body.appendChild(dlg);
    openModal(dlg);
    /** @type {HTMLElement} */ (select.node.querySelector('.ipk-btn')).focus();
  });
}
