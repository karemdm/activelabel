// @ts-check
/* The Trash section of the settings (#1911): the deleted projects with their type, the date they were deleted and the
 * disk they take, each with Restore and Delete for good, and Empty the trash. A project whose name another project
 * took is restored under a new name, asked in a small dialog. Deleting for good asks first and cannot be undone. A long
 * Trash has a search, pages and a selection for restoring or deleting many at once (#2367). */
import { taskName } from '../cv/common/names.js';
import { api } from '../shell/api.js';
import { confirmDialog, openModal } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { fullName } from '../shell/explained.js';
import { fmtBytes, fmtDateTime, t, tn } from '../shell/i18n.js';
import { onLanguage } from '../shell/language.js';
import { pager } from '../shell/pager.js';
import { toast, toastError } from '../shell/toast.js';
import { SEARCH_FROM, TRASH_PAGE, allPicked, filterItems, keepPicked, pageOf, pickPage } from './trash_list.js';

/**
 * @typedef {{id: string, project_id: number, name: string, task: string, deleted_at: string, bytes: number}} Trashed
 */

/**
 * A long name cut for a title (the full name is typed to confirm and is in the row).
 * @param {string} name The name.
 * @returns {string} The name, at most 40 characters.
 */
export function shortName(name) {
  return name.length > 40 ? `${name.slice(0, 39)}…` : name;
}

/**
 * The name proposed when another project took the name of the one restored: "Name (2)", "Name (3)"...
 * @param {string} name The name the project had.
 * @param {string[]} taken The names in use (any letter case).
 * @returns {string} The first free name.
 */
export function freeName(name, taken) {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  for (let i = 2; ; i += 1) {
    const candidate = `${name} (${i})`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Asks for the name to restore a project under, when another project has its name.
 * @param {Trashed} item The copy in the trash.
 * @param {string} proposed The name proposed.
 * @param {string} [problem] Why the last name was refused, shown in the dialog.
 * @returns {Promise<string|null>} The name typed, or null when canceled.
 */
function askNewName(item, proposed, problem = '') {
  return new Promise((resolve) => {
    let chosen = /** @type {string|null} */ (null);
    const field = /** @type {HTMLInputElement} */ (el('input', { id: 'trash-new-name', type: 'text', maxlength: '100', autocomplete: 'off' }));
    field.value = proposed;
    const form = el('form', { class: 'dialog-body' },
      el('h2', null, t('trash.rename_title')),
      el('p', null, t('trash.rename_text', { name: item.name })),
      el('div', { class: 'field' }, el('label', { for: field.id }, t('trash.rename_label')), field,
        problem ? el('p', { class: 'hint', role: 'alert', 'data-trash-error': '' }, problem) : null),
      el('div', { class: 'form-actions' },
        el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')),
        el('button', { type: 'submit', class: 'btn primary' }, t('trash.restore'))));
    const dlg = el('dialog', { class: 'dialog', 'aria-label': t('trash.rename_title') }, form);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!field.value.trim()) { field.focus(); return; }
      chosen = field.value.trim();
      dlg.close();
    });
    dlg.addEventListener('close', () => { dlg.remove(); resolve(chosen); });
    document.body.appendChild(dlg);
    openModal(dlg);
    field.select();
  });
}

/**
 * Restores a project; when another project has its name, asks for a new one and tries again.
 * @param {Trashed} item The copy in the trash.
 * @returns {Promise<{id: number, name: string}|null>} The project restored, or null when it was not.
 */
export async function restoreProject(item) {
  const path = `/trash/${encodeURIComponent(item.id)}/restore`;
  let name = null;
  for (;;) {
    try {
      return await api('POST', path, name ? { json: { name } } : {});
    } catch (err) {
      if (err.code !== 'project_name_taken') { toastError(err); return null; }
      const problem = name ? err.message || '' : '';   // a second refusal is said in the dialog, with the name kept (#2367)
      let taken = [];
      try { taken = (await api('GET', '/projects')).map((p) => p.name); } catch { /* the server checks the name anyway */ }
      name = await askNewName(item, name && problem ? name : freeName(item.name, taken), problem);
      if (!name) return null;
    }
  }
}

/**
 * One deleted project: its name, type, date and size, with Restore and Delete for good.
 * @param {Trashed} item The copy in the trash.
 * @param {(focus: string) => void} redraw Reads the trash again and puts the focus on the row with that id (or the
 *   next one).
 * @param {{on: boolean, change: (on: boolean) => void}|null} pick Whether the row is selected, and what a click on its box
 *   does; null when the Trash holds this project only (nothing to select).
 * @returns {HTMLElement} The row.
 */
function trashRow(item, redraw, pick) {
  const restore = async () => {
    const back = await restoreProject(item);
    if (!back) return;
    toast(el('div', { class: 'toast-lines' }, el('span', null, t('trash.restored', { name: back.name })), el('span', { class: 'toast-actions' }, el('a', { class: 'btn small', href: `/projects/${back.id}` }, t('trash.open_project')))), 'success');
    redraw(item.id);
  };
  const remove = async () => {
    const ok = await confirmDialog({
      title: t('trash.delete_title', { name: shortName(item.name) }), text: `${t('trash.delete_text', { size: fmtBytes(item.bytes) })} ${t('delete.type_to_confirm')}`, confirmLabel: t('trash.delete'),
      requireText: item.name,
      work: () => api('DELETE', `/trash/${encodeURIComponent(item.id)}`, { json: { confirm: true } }),
    });
    if (!ok) return;
    toast(t('trash.deleted', { name: item.name }), 'success');
    redraw(item.id);
  };
  return el('li', { class: 'trash-row tip-row', 'data-trash': item.id },
    pick ? el('input', { type: 'checkbox', class: 'trash-pick', 'aria-label': t('trash.select_one', { name: item.name }), checked: pick.on, onchange: (e) => pick.change(e.currentTarget.checked) }) : null,
    el('div', null,
      fullName(el('strong', { translate: 'no' }, item.name), item.name, null),
      el('p', { class: 'hint' }, [item.task ? taskName(item.task) : '', t('trash.deleted_at', { date: fmtDateTime(item.deleted_at) }), fmtBytes(item.bytes)].filter(Boolean).join(' · '))),
    el('div', { class: 'trash-actions' },
      el('button', { type: 'button', class: 'btn small', 'data-act': 'restore', 'aria-label': t('trash.restore_named', { name: item.name }), onclick: restore }, t('trash.restore')),
      el('button', { type: 'button', class: 'btn danger-outline small', 'data-act': 'delete-for-good', 'aria-label': t('trash.delete_named', { name: item.name }), onclick: remove }, t('trash.delete'))));
}

/**
 * Asks to empty the trash and empties it.
 * @param {{projects: Trashed[], bytes: number}} answer The trash as read.
 * @param {(focus: string) => void} redraw Reads the trash again.
 * @returns {Promise<void>} Done when the question was answered.
 */
async function emptyTrash(answer, redraw) {
  const n = answer.projects.length;
  const ok = await confirmDialog({
    title: t('trash.empty_title'), text: tn('trash.empty_text', n, { size: fmtBytes(answer.bytes) }), confirmLabel: t('trash.empty'),
    work: () => api('DELETE', '/trash', { json: { confirm: true } }),
  });
  if (!ok) return;
  toast(t('trash.emptied'), 'success');
  redraw('');
}

/** What each drawn Trash remembers while it is on the page: the search, the page and the selection (by its body). */
const VIEWS = new WeakMap();

/**
 * The view of a drawn Trash.
 * @param {HTMLElement} body Where the list goes.
 * @returns {import('./trash_list.js').View} Its search, page and selection.
 */
function viewOf(body) {
  if (!VIEWS.has(body)) VIEWS.set(body, { query: '', page: 0, picked: new Set() });
  return VIEWS.get(body);
}

/**
 * Restores the selected projects one after another (a taken name is asked for each) and says how many came back.
 * @param {Trashed[]} chosen The selected copies, in list order.
 * @returns {Promise<void>} Done when every one was tried.
 */
async function restoreChosen(chosen) {
  let back = 0;
  for (const item of chosen) {
    if (await restoreProject(item)) back += 1;
  }
  if (back) toast(tn('trash.bulk_restored', back), 'success');
}

/**
 * Asks to delete the selected projects for good (the number of projects is typed) and deletes them.
 * @param {Trashed[]} chosen The selected copies.
 * @returns {Promise<boolean>} True when they were deleted.
 */
async function deleteChosen(chosen) {
  const n = chosen.length;
  const ok = await confirmDialog({
    title: tn('trash.bulk_delete_title', n), text: t('trash.bulk_delete_text', { size: fmtBytes(chosen.reduce((sum, c) => sum + c.bytes, 0)) }),
    confirmLabel: t('trash.delete_selected'), requireText: String(n), typing: { label: t('trash.bulk_type_label'), mismatch: t('trash.bulk_mismatch') },
    work: async (report) => {
      for (const [i, item] of chosen.entries()) {
        report(t('trash.bulk_delete_progress', { done: i, total: n }));
        await api('DELETE', `/trash/${encodeURIComponent(item.id)}`, { json: { confirm: true } });
      }
    },
  });
  if (ok) toast(tn('trash.bulk_deleted', n), 'success');
  return ok;
}

/**
 * The search of a long Trash: kept between draws (typing keeps the focus), it goes back to the first page.
 * @param {HTMLElement} body Where the list goes.
 * @param {() => void} again Draws the list from what was already read.
 * @returns {HTMLElement} The field.
 */
function searchField(body, again) {
  const view = viewOf(body);
  const field = el('input', { type: 'search', id: 'trash-search', autocomplete: 'off', placeholder: t('trash.search'), 'aria-label': t('trash.search'), value: view.query });
  field.addEventListener('input', () => { view.query = field.value; view.page = 0; again(); field.focus(); });
  return field;
}

/**
 * The line on top of the list: the count and Empty Trash, or, while projects are selected, how many and what to do with
 * them. Both take the same line, so selecting moves nothing (#2241).
 * @param {HTMLElement} body Where the list goes.
 * @param {{projects: Trashed[], bytes: number}} answer The trash as read.
 * @param {{again: () => void, redraw: (focus: string) => void}} ways Draws the list again, or reads it again.
 * @returns {HTMLElement} The line.
 */
function trashBar(body, answer, ways) {
  const view = viewOf(body);
  const chosen = answer.projects.filter((item) => view.picked.has(item.id));
  if (!chosen.length) {
    return el('div', { class: 'trash-bar' },
      el('p', { class: 'hint', role: 'status' }, tn('trash.summary', answer.projects.length, { size: fmtBytes(answer.bytes) })),
      el('button', { type: 'button', class: 'btn danger-outline small', 'data-act': 'empty-trash', onclick: () => emptyTrash(answer, ways.redraw) }, t('trash.empty')));
  }
  const clear = () => {
    view.picked.clear();
    ways.again();
    /** @type {HTMLElement|null} */ (body.querySelector('#trash-pick-all'))?.focus();
  };
  return el('div', { class: 'trash-bar' },
    el('div', { class: 'trash-chosen' },
      el('button', { type: 'button', class: 'icon-btn small', 'data-act': 'clear-selection', 'aria-label': t('trash.clear_selection'), title: t('trash.clear_selection'), onclick: clear }, icon('close', 16)),
      el('p', { class: 'hint', role: 'status', 'data-testid': 'trash-selected' }, tn('trash.selected', chosen.length))),
    el('div', { class: 'trash-actions' },
      el('button', { type: 'button', class: 'btn small', 'data-act': 'restore-selected', onclick: async () => { await restoreChosen(chosen); view.picked.clear(); ways.redraw(''); } }, t('trash.restore_selected')),
      el('button', { type: 'button', class: 'btn danger-outline small', 'data-act': 'delete-selected', onclick: async () => { if (await deleteChosen(chosen)) { view.picked.clear(); ways.redraw(''); } } }, t('trash.delete_selected'))));
}

/**
 * The box that selects the page shown (a Trash with one project has no selection).
 * @param {HTMLElement} body Where the list goes.
 * @param {Trashed[]} rows The page shown.
 * @param {() => void} again Draws the list again.
 * @returns {HTMLElement} The line.
 */
function selectionBar(body, rows, again) {
  const view = viewOf(body);
  const all = el('input', { type: 'checkbox', id: 'trash-pick-all', checked: allPicked(view.picked, rows), onchange: (e) => { pickPage(view.picked, rows, e.currentTarget.checked); again(); } });
  return el('div', { class: 'trash-select' }, el('label', null, all, tn('trash.select_all', rows.length)));
}

/**
 * What holds the keyboard inside the list, to give it back after the list is drawn again (a checkbox ticked with Space).
 * @param {HTMLElement} body Where the list goes.
 * @returns {string} 'all' for the select-all box, the id of the row whose box it is, or '' when the focus is elsewhere.
 */
function focusKey(body) {
  const now = document.activeElement;
  if (!now || !body.contains(now)) return '';
  if (now.id === 'trash-pick-all') return 'all';
  const row = now.classList.contains('trash-pick') ? now.closest('[data-trash]') : null;
  return row ? /** @type {HTMLElement} */ (row).dataset.trash || '' : '';
}

/**
 * Puts the focus back on the box it was on before the list was drawn again.
 * @param {HTMLElement} body Where the list goes.
 * @param {string} key What `focusKey` gave.
 */
function refocus(body, key) {
  if (!key) return;
  const box = key === 'all'
    ? body.querySelector('#trash-pick-all')
    : [...body.querySelectorAll('[data-trash]')].find((row) => /** @type {HTMLElement} */ (row).dataset.trash === key)?.querySelector('.trash-pick');
  if (box) /** @type {HTMLElement} */ (box).focus();
}

/**
 * Draws the list from the trash as read: the search, the selection bar, one page of rows and the pager.
 * @param {HTMLElement} body Where the list goes.
 * @param {{projects: Trashed[], bytes: number}} answer The trash as read.
 * @param {(focus: string) => void} redraw Reads the trash again (the focus goes to the row after the one acted on).
 */
function paintTrash(body, answer, redraw) {
  const items = answer.projects;
  const view = viewOf(body);
  keepPicked(view.picked, items);
  const again = () => {
    const key = focusKey(body);
    paintTrash(body, answer, redraw);
    refocus(body, key);
  };
  const found = filterItems(items, view.query);
  const { rows, page } = pageOf(found, view.page);
  view.page = page;
  const searching = items.length >= SEARCH_FROM || !!view.query.trim();
  const selectable = items.length > 1;
  fill(body,
    trashBar(body, answer, { again, redraw }),
    searching ? el('div', { class: 'trash-tools', role: 'search' }, searchField(body, again)) : null,
    found.length && selectable ? selectionBar(body, rows, again) : null,
    found.length
      ? el('ul', { class: 'trash-list' }, ...rows.map((item) => trashRow(item, redraw, selectable ? { on: view.picked.has(item.id), change: (on) => { if (on) view.picked.add(item.id); else view.picked.delete(item.id); again(); } } : null)))
      : el('p', { class: 'muted', role: 'status', 'data-trash-none': '' }, t('trash.search_none', { query: view.query.trim() }), ' ',
        el('button', { type: 'button', class: 'btn small', 'data-act': 'search-clear', onclick: () => { view.query = ''; view.page = 0; again(); } }, t('trash.search_clear'))),
    found.length > rows.length || page > 0 ? pager({ page, size: TRASH_PAGE, total: found.length, id: 'trash-pager', onGo: (p) => { view.page = p; again(); } }) : null);
  const search = /** @type {HTMLInputElement|null} */ (body.querySelector('#trash-search'));
  if (search && document.activeElement === document.body && view.query) search.focus();
}

/**
 * Reads the trash and draws it in `body`; the focus goes to the row after `focus` (the one acted on), or the title.
 * @param {HTMLElement} body Where the list goes.
 * @param {string} [focus] The id of the row acted on, to keep the keyboard in the list.
 * @returns {Promise<void>} Done when drawn.
 */
export async function drawTrash(body, focus = '') {
  const redraw = (id) => { drawTrash(body, id); };
  let answer;
  try {
    answer = await api('GET', '/trash');
  } catch (err) {
    fill(body, el('p', { class: 'hint', role: 'alert' }, t('trash.load_failed')), el('button', { type: 'button', class: 'btn small', onclick: () => redraw('') }, t('project.retry')));
    return;
  }
  const items = /** @type {Trashed[]} */ (answer.projects);
  if (!items.length) { VIEWS.delete(body); fill(body, el('p', { class: 'muted', 'data-trash-empty': '' }, t('trash.none'))); focusAfter(body, focus, -1); return; }
  const before = [...body.querySelectorAll('[data-trash]')].map((n) => /** @type {HTMLElement} */ (n).dataset.trash);
  paintTrash(body, answer, redraw);
  focusAfter(body, focus, before.indexOf(focus));
}

/**
 * After a row left the list, puts the focus on the row now at its place (or the last one, or the section title).
 * @param {HTMLElement} body The list.
 * @param {string} focus The id of the row acted on ('' when nothing was).
 * @param {number} index Where that row was.
 */
function focusAfter(body, focus, index) {
  if (!focus) return;
  const rows = [...body.querySelectorAll('[data-trash] [data-act="restore"]')];
  const target = /** @type {HTMLElement|undefined} */ (rows[Math.min(Math.max(index, 0), rows.length - 1)]);
  if (target) target.focus();
  else /** @type {HTMLElement|null} */ (body.closest('section')?.querySelector('h2') || null)?.focus();
}

/**
 * The Trash section of the settings.
 * @returns {HTMLElement} The section, which reads the trash when it is made.
 */
export function trashSection() {
  const body = el('div', { class: 'trash-body' }, el('p', { class: 'muted' }, t('common.loading')));
  drawTrash(body);
  onLanguage(body, () => { drawTrash(body); });   // each row joins its type, date and size: drawn again, not swapped
  return el('section', { class: 'settings-section', id: 'trash', 'aria-labelledby': 'trash-title' },
    el('h2', { id: 'trash-title', tabindex: '-1' }, t('trash.title')),
    el('p', { class: 'muted' }, t('trash.help')),
    el('div', { class: 'card' }, body));
}
