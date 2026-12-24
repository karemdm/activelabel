// @ts-check
/* After a project goes to the trash (#1911): the list of projects, where the person lands, shows a toast with Undo,
 * which puts the project back, and a link to the Trash. The delete reloads or leaves the page, so what was deleted
 * is kept in the session storage until the list shows it; after an Undo the list is read again the same way. */
import { api } from './api.js';
import { el } from './dom.js';
import { t } from './i18n.js';
import { onLanguage } from './language.js';
import { readJson, removeItem, writeJson } from './storage.js';
import { closeToast, toast, toastError } from './toast.js';

/** The session key of the project just deleted (or just restored), for the next page. */
const DELETED_KEY = 'al-deleted-project';
/** Where the Trash is: a section of the settings. */
export const TRASH_HREF = '/settings#trash';

/**
 * Keeps the project just moved to the trash, for the toast of the next page.
 * @param {{trash: string, name: string, next?: string}} item The copy in the trash (DELETE /projects/<id> answers its id),
 *   the name and, when the list of projects was on screen, the address of the project next to it (the keyboard goes there).
 */
export function rememberDeleted(item) {
  writeJson(DELETED_KEY, { trash: item.trash, name: item.name, next: item.next || '' }, 'session');
}

/** The address of the project the keyboard goes to once the page of the project just deleted is drawn. */
let neighbour = '';

/**
 * Puts the focus on the project next to the one just deleted (as the list is drawn again), once.
 * @param {ParentNode} root The list of projects.
 * @returns {boolean} True when the focus was moved.
 */
export function focusNeighbour(root) {
  const href = neighbour;
  neighbour = '';
  const link = href ? /** @type {HTMLElement|null} */ (root.querySelector(`a[href="${href}"]`)) : null;
  if (link) link.focus();
  return !!link;
}

/**
 * Puts the project back from the trash, then reloads the page, which says it is back.
 * @param {{trash: string, name: string}} item The copy in the trash.
 * @param {HTMLButtonElement} button The Undo button (off while the request runs).
 * @param {() => void} reload Reads the page again.
 * @param {boolean} inPage Whether the list is read again in place (the toast says it is back now) and not by reloading the page.
 * @returns {Promise<void>} Done when the project is back (or the failure was shown).
 */
async function undoDelete(item, button, reload, inPage) {
  button.disabled = true;
  try {
    const back = await api('POST', `/trash/${encodeURIComponent(item.trash)}/restore`);
    closeToast(button);   // its Undo is spent: "moved to the Trash" must not stay next to "restored"
    if (inPage) toast(t('trash.restored', { name: back.name }), 'success');
    else writeJson(DELETED_KEY, { restored: back.name }, 'session');
    reload();
  } catch (err) {
    button.disabled = false;
    toastError(err);   // another tab took the name meanwhile: the Trash restores it under another one
  }
}

/**
 * Shows, once, the toast of the project the previous page deleted (Undo and the link to the Trash) or restored.
 * @param {() => void} [reload] Reads the page again after an Undo (default: reload the page).
 * @param {boolean} [inPage] True when the list is read again in place by `reload`: the toast of the restored project shows at once.
 * @returns {HTMLElement|null} The toast, or null when nothing was deleted or restored.
 */
export function showDeletedToast(reload = () => location.reload(), inPage = false) {
  const item = readJson(DELETED_KEY, null, 'session');
  removeItem(DELETED_KEY, 'session');
  if (item && typeof item.restored === 'string') return toast(t('trash.restored', { name: item.restored }), 'success');
  if (!item || typeof item.trash !== 'string') return null;
  neighbour = typeof item.next === 'string' ? item.next : '';
  const undo = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-delete' }, t('bulk.undo')));
  undo.addEventListener('click', () => undoDelete(item, undo, reload, inPage));
  const link = el('a', { href: TRASH_HREF, 'data-act': 'open-trash' }, t('trash.open'));
  link.classList.add('btn', 'small');
  return toast(el('div', { class: 'toast-lines' }, el('span', null, t('delete.done', { name: String(item.name || '') })), el('span', { class: 'toast-actions' }, undo, link)), 'success', 15000);   // the actions on their own line, apart from the sentence (#2367)
}

/**
 * The link to the Trash with the number of projects in it, for the head of the list of projects; hidden when empty.
 * @returns {HTMLAnchorElement & {refresh?: () => Promise<void>}} The link (filled once the trash is read); `refresh` reads the number again.
 */
export function trashLink() {
  const link = /** @type {HTMLAnchorElement} */ (el('a', { href: TRASH_HREF, class: 'btn', 'data-act': 'open-trash', hidden: true }));
  let count = 0;
  const paint = () => {
    link.textContent = t('trash.link', { n: count });
    link.hidden = !count;
  };
  const read = () => api('GET', '/trash?sizes=false').then((answer) => {
    count = answer.projects.length;
    paint();
  }).catch(() => { /* no link: the Trash is still in the settings */ });
  read();
  onLanguage(link, paint);   // the number is inside the text: written again, not swapped
  Object.assign(link, { refresh: read });   // a delete or an Undo on the page changes the number without a reload
  return link;
}
