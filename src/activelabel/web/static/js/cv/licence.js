// @ts-check
/* The dialog of the licence of a family of models that asks for one to be accepted (Ultralytics, AGPL-3.0); the
 * Training and Models steps both open it. */
import { api } from '../shell/api.js';
import { openModal } from '../shell/dialogs.js';
import { el, externalLink, icon } from '../shell/dom.js';
import { t, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/**
 * The dialog that explains what accepting the AGPL-3.0 licence of Ultralytics means, in plain words, with the link
 * to its text and an explicit confirmation (#213). Asked for before a training with its family and before the public
 * YOLO-World models (#625).
 * @param {{id: string, name: string, package: string, url: string}} licence The licence the server describes.
 * @param {(saved: object) => void} onAccepted Called with the licence as the server keeps it, once it is accepted.
 * @returns {void}
 */
export function openLicence(licence, onAccepted) {
  const check = el('input', { type: 'checkbox', id: 'lic-confirm' });
  const accept = el('button', { type: 'submit', class: 'btn primary', disabled: true }, t('tr.licence_accept'));
  check.addEventListener('change', () => { accept.disabled = !check.checked; });
  const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'lic-title' },
    el('form', { class: 'dialog-body form', method: 'dialog', onsubmit: async (e) => {
      e.preventDefault();
      if (!check.checked) return;
      accept.disabled = true;
      try {
        const saved = await api('POST', `/training/licences/${encodeURIComponent(licence.id)}/accept`, { json: { accept: true } });
        dlg.close();
        toast(t('tr.licence_accepted', { name: licence.name, family: tr(`tr.family.${licence.id}`, licence.id) }), 'success', 6000);
        onAccepted(saved);
      } catch (err) { accept.disabled = false; toastError(err); }
    } },
      el('h2', { id: 'lic-title' }, t('tr.licence_title', { name: licence.name.replace(/-/g, '‑'), package: tr(`tr.family.${licence.id}`, licence.package) })),
      el('p', null, t('tr.licence_text_what')),
      el('p', null, t('tr.licence_text_share')),
      el('p', null, t('tr.licence_text_private')),
      el('p', null, t('tr.licence_text_kept')),
      el('p', null, externalLink(licence.url, null, t('tr.licence_link', { name: licence.name }), ' ', icon('external', 14))),
      el('label', { class: 'ds-check', for: 'lic-confirm' }, check, el('span', null, t('tr.licence_confirm', { name: licence.name }))),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')), accept)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
  check.focus();
}
