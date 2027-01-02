// @ts-check
/* Excluding many images at once (#1735): a confirmation with the count, a preview of the images and, when they come
 * in kinds (the suggestions of the analysis), a choice per kind; once done, a toast that can undo it. */
import { api } from '../../shell/api.js';
import { once, openModal } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { closeToast, toast, toastError } from '../../shell/toast.js';
import { sendInParts } from './id_lists.js';

/** How many images the confirmation shows. */
export const PREVIEW = 8;

/**
 * A kind of images to exclude: its name, how many images it has and the first of them (for the preview).
 * @typedef {{key: string, label: string, n: number, ids: string[]}} ExcludeKind
 */

/**
 * The images to show and the count of the kinds chosen.
 * @param {ExcludeKind[]} kinds The kinds.
 * @param {Set<string>} on The keys of the kinds chosen.
 * @returns {{n: number, preview: string[]}} How many images the kinds chosen have, and the first `PREVIEW` of them.
 */
export function chosenPreview(kinds, on) {
  const chosen = kinds.filter((k) => on.has(k.key));
  return { n: chosen.reduce((sum, k) => sum + k.n, 0), preview: chosen.flatMap((k) => k.ids).slice(0, PREVIEW) };
}

/**
 * The thumbnails of the confirmation, with how many more images there are.
 * @param {number} projectId The project.
 * @param {{n: number, preview: string[]}} chosen What `chosenPreview` gives.
 * @returns {HTMLElement[]} The thumbnails, then the "and N more" line when some are not shown.
 */
function previewNodes(projectId, chosen) {
  const more = chosen.n - chosen.preview.length;
  return [
    ...chosen.preview.map((id) => el('img', { src: `/api/projects/${projectId}/images/${id}/thumb`, alt: '', loading: 'lazy', width: '72', height: '72' })),
    more > 0 ? el('span', { class: 'muted bulk-more' }, tn('bulk.more', more)) : null,
  ].filter((x) => x !== null);
}

/**
 * Asks before excluding images: the count, a preview and a box per kind (when there are several).
 * @param {{projectId: number, title: string, kinds: ExcludeKind[]}} o The project, the heading and the kinds (a
 *   single kind for a selection or a cluster).
 * @returns {Promise<string[]|null>} The keys of the kinds to exclude, or null when canceled.
 */
export function askExclusion(o) {
  return new Promise((resolve) => {
    const kinds = o.kinds.filter((k) => k.n > 0);
    const on = new Set(kinds.map((k) => k.key));
    const text = el('p');
    const strip = el('div', { class: 'bulk-preview', 'aria-hidden': 'true' });
    const okBtn = el('button', { type: 'submit', value: 'ok', class: 'btn danger', 'data-act': 'confirm-exclude' });
    const update = () => {
      const chosen = chosenPreview(kinds, on);
      fill(text, tn('bulk.text', chosen.n, { n: num(chosen.n) }));
      fill(strip, ...previewNodes(o.projectId, chosen));
      fill(okBtn, tn('bulk.confirm', chosen.n, { n: num(chosen.n) }));
      okBtn.disabled = !chosen.n;
    };
    const boxes = kinds.length > 1 ? el('fieldset', { class: 'bulk-kinds' }, el('legend', null, t('bulk.kinds')),
      ...kinds.map((k) => el('label', { class: 'check' },
        el('input', { type: 'checkbox', checked: true, 'data-kind': k.key, onchange: (e) => { if (e.target.checked) on.add(k.key); else on.delete(k.key); update(); } }),
        ` ${k.label} (${num(k.n)})`))) : null;
    const cancelBtn = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel'));
    const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog', 'aria-label': o.title },
      el('form', { method: 'dialog', class: 'dialog-body' }, el('h2', null, o.title), text, boxes, strip,
        el('div', { class: 'form-actions' }, cancelBtn, okBtn))));
    update();
    dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue === 'ok' ? kinds.filter((k) => on.has(k.key)).map((k) => k.key) : null); });
    document.body.appendChild(dlg);
    openModal(dlg);
    cancelBtn.focus();  // Enter never excludes by accident
  });
}

/**
 * Excludes images, then shows how many with a button that brings them back.
 * @param {{projectId: number, send: () => Promise<{changed?: number, ids?: string[]}>, done: () => unknown,
 *   extra?: HTMLElement|null, text?: string}} o The project, the request that excludes (it answers the ids it
 *   excluded), what runs after the exclusion and after an undo (the step reads itself again), one more button for the
 *   toast and the key of its text (by default the one that says where to restore them).
 * @returns {Promise<boolean>} True when the images were excluded.
 */
export async function excludeWithUndo(o) {
  let r;
  try { r = await o.send(); } catch (err) { toastError(err); return false; }
  const ids = (r && r.ids) || [];
  const undo = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-exclude', onclick: once(async (button) => {
    closeToast(button);   // its Undo is spent: the message must not stay next to "restored"
    try {
      const back = await sendInParts(ids, (part) => api('POST', `/projects/${o.projectId}/images/restore`, { json: { ids: part } }));
      toast(tn('cur.restored_n', (back && back.changed) ?? ids.length), 'success', 5000);
    } catch (err) { toastError(err); }
    await o.done();
  }) }, t('bulk.undo'));
  toast(el('span', null, tn(o.text || 'cur.excluded_here_n', (r && r.changed) ?? ids.length), ' ', ids.length ? undo : null, o.extra ? ' ' : null, o.extra || null), 'success', 12000);
  await o.done();
  return true;
}

/**
 * Excludes the given images: with more than one, asks first (count and preview); then a toast that can undo it.
 * @param {{projectId: number, ids: string[], reason: string, done: () => unknown, extra?: HTMLElement|null,
 *   text?: string}} o The project, the images, why they are excluded, what runs after (and after an undo), one more
 *   toast button and the key of the toast's text.
 * @returns {Promise<boolean>} True when the images were excluded.
 */
export async function excludeIds(o) {
  if (o.ids.length > 1) {
    const kinds = [{ key: 'all', label: '', n: o.ids.length, ids: o.ids.slice(0, PREVIEW) }];
    if (!(await askExclusion({ projectId: o.projectId, title: tn('bulk.title', o.ids.length, { n: num(o.ids.length) }), kinds }))) return false;
  }
  return excludeWithUndo({
    projectId: o.projectId, done: o.done, extra: o.extra, text: o.text,
    send: () => sendInParts(o.ids, (part) => api('POST', `/projects/${o.projectId}/images/exclude`, { json: { ids: part, reason: o.reason } })),   // a long selection in parts (#4533)
  });
}
