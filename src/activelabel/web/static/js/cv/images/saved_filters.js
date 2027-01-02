// @ts-check
/* The saved filters of Images (#3993, ported from the Continuous Learning's components/data/data-views.js): a chip in
 * the bar of the gallery keeps its filters under a name ("Night, to review"). Its panel says what a saved filter keeps,
 * lists the saved filters of the project, each with Rename and Delete (an Undo toast for eight seconds), and Save these
 * filters. Choosing one applies it at once: the chip reads "Saved filter: Night" and the address carries `?view=v001`,
 * so a reload or a link opens it again; any change of filter leaves it. */
import { api } from '../../shell/api.js';
import { closeToast, toast, toastError } from '../../shell/toast.js';
import { el, fill, icon } from '../../shell/dom.js';
import { once, openModal } from '../../shell/dialogs.js';
import { t } from '../../shell/i18n.js';

/** The key of the address. */
export const VIEW_KEY = 'view';
/** Characters of a name, as the server takes it. */
const NAME_MAX = 60;
/** How long Undo stays after a delete, in milliseconds. */
const UNDO_MS = 8000;
/** The groups of the filters a saved filter keeps (the cluster of the map and the task stay as they are; the part of a dataset version is kept as text). */
const KEPT = ['annotated', 'issue', 'flagged', 'classes', 'tags', 'size', 'objects', 'name', 'split'];

/** @typedef {{id: string, name: string, filter: Record<string, any>}} SavedFilter */
/**
 * @typedef {object} SavedState
 * @property {number} projectId The project.
 * @property {() => Record<string, any>} filters The filters of the gallery now.
 * @property {(f: Record<string, any>) => (Promise<Record<string, any>|void>|void)} apply Puts filters on the gallery (it reads
 *   its images again); it may answer the filters it put.
 * @property {SavedFilter[]} views The saved filters of the project.
 * @property {string|null} viewId The saved filter applied, while the filters are its own.
 * @property {string|null} wanted The saved filter of the address, until the list is read.
 * @property {boolean} [putting] A saved filter is being put (its gone values leaving it): a change meanwhile does not leave it.
 * @property {HTMLElement} button The chip.
 * @property {HTMLElement} label Its text.
 * @property {HTMLElement} panel The panel it opens.
 * @property {HTMLElement} node The chip and its panel.
 */

/**
 * What a saved filter keeps of the filters of the gallery.
 * @param {Record<string, any>} f The filters (noFilters of gallery_filters.js).
 * @returns {Record<string, any>} The groups kept.
 */
export function filterOf(f) {
  return Object.fromEntries(KEPT.map((k) => [k, Array.isArray(f[k]) ? [...f[k]] : f[k] ?? null]));
}
/**
 * Whether two filters are the same, the order of the values left aside.
 * @param {Record<string, any>} a One filter.
 * @param {Record<string, any>} b The other.
 * @returns {boolean} True when they show the same images.
 */
export function sameFilter(a, b) {
  const key = (f) => JSON.stringify(KEPT.map((k) => (Array.isArray(f[k]) ? [...f[k]].sort() : k === 'name' ? String(f[k] || '').trim() : k === 'split' ? f[k] || null : f[k] || null)));
  return key(a) === key(b);
}
/**
 * Whether the filters show every image (there is nothing to save).
 * @param {Record<string, any>} f The filters.
 * @returns {boolean} True when none is in use.
 */
export function nothingFilters(f) {
  return sameFilter(f, { annotated: [], issue: false, flagged: false, classes: [], tags: [], size: [], objects: null, name: '', split: null });
}

/**
 * The filters of the saved filters after a tag was renamed, as the server writes them (`rename_tag_in_views`, #4532).
 * @param {SavedFilter[]} views The saved filters (changed in place).
 * @param {string} from The old name.
 * @param {string} to The new name (joined with it when a filter had both).
 */
export function renameTagIn(views, from, to) {
  for (const view of views) {
    const tags = view.filter && view.filter.tags;
    if (Array.isArray(tags) && tags.includes(from)) view.filter = { ...view.filter, tags: [...new Set(tags.map((tag) => (tag === from ? to : tag)))] };
  }
}

/**
 * Creates the chip of the saved filters.
 * @param {{projectId: number, filters: () => Record<string, any>, apply: (f: Record<string, any>) => (Promise<Record<string, any>|void>|void)}} o The
 *   project, the filters now and how to put filters on the gallery (it may answer the filters it put, once the values
 *   that no longer exist left them).
 * @returns {{node: HTMLElement, load: () => Promise<void>, sync: () => void, renameTag: (from: string, to: string) => void}} The
 *   chip; `load` reads the saved filters (and applies the one of the address), `sync` follows a change of the filters,
 *   `renameTag` follows a tag renamed (the server renamed it in the saved filters too, #4585).
 */
export function savedFilters(o) {
  const label = el('span', { class: 'saved-filters-label' });
  const button = el('button', { type: 'button', class: 'chip-btn saved-filters-button', id: 'gallery-views', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', 'aria-controls': 'gallery-views-panel' }, label);
  const panel = el('div', { class: 'saved-filters-panel', id: 'gallery-views-panel', role: 'dialog', hidden: true });
  /** @type {SavedState} */
  const s = { ...o, views: [], viewId: null, wanted: new URLSearchParams(window.location.search).get(VIEW_KEY), button, label, panel, node: el('div', { class: 'saved-filters' }, button, panel) };
  button.addEventListener('click', () => setOpen(s, panel.hidden));
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(s, false, true); } });
  document.addEventListener('pointerdown', (e) => { if (!panel.hidden && !s.node.contains(/** @type {Node} */ (e.target))) setOpen(s, false); }, true);
  paintChip(s);
  return { node: s.node, load: () => load(s), sync: () => sync(s), renameTag: (from, to) => renameTagIn(s.views, from, to) };
}

/**
 * Opens or closes the panel.
 * @param {SavedState} s The chip.
 * @param {boolean} open Whether it opens.
 * @param {boolean} [refocus] Whether the chip gets the keyboard back.
 */
function setOpen(s, open, refocus = false) {
  s.panel.hidden = !open;
  s.button.setAttribute('aria-expanded', String(open));
  if (open) { paintPanel(s); /** @type {HTMLElement|null} */ (s.panel.querySelector('button:not(:disabled)'))?.focus(); }
  if (refocus) s.button.focus();
}
/**
 * Reads the saved filters; the one the address names is applied, and one that is gone is said.
 * @param {SavedState} s The chip.
 */
async function load(s) {
  try { s.views = (await api('GET', `/projects/${s.projectId}/views`)).views || []; } catch { s.views = []; }
  const wanted = s.wanted;
  s.wanted = null;
  const view = wanted ? s.views.find((v) => v.id === wanted) : null;
  if (view && sameFilter(view.filter, s.filters())) s.viewId = view.id;   // a reload: the address already has its filters, so the grid keeps its page and selection (#4379)
  else if (view) await put(s, view);
  else if (wanted) toast(t('error.view_not_found'), 'error', 8000);
  sync(s);
}
/**
 * Applies a saved filter. The values that no longer exist (a deleted class or version) leave it for good, so it stays
 * the one applied and their notice does not come back at each use (#4586).
 * @param {SavedState} s The chip.
 * @param {SavedFilter} view The saved filter.
 * @returns {Promise<void>} Settles once the filters are put (and the saved filter written again when some left).
 */
async function put(s, view) {
  s.viewId = view.id;
  s.putting = true;
  let shown;
  try { shown = await s.apply({ ...s.filters(), ...filterOf(view.filter) }); } finally { s.putting = false; }
  if (shown && s.viewId === view.id && !sameFilter(shown, view.filter)) {
    const kept = filterOf(shown);
    view.filter = { ...view.filter, ...kept };
    try { await api('PATCH', `/projects/${s.projectId}/views/${view.id}`, { json: { filter: kept } }); } catch (err) { toastError(err); }
  }
  sync(s);
}
/**
 * Follows the filters: a change leaves the saved filter; the chip and the address say the one applied.
 * @param {SavedState} s The chip.
 */
function sync(s) {
  if (s.wanted || s.putting) return;   // the list is not read yet, or a saved filter is being put: it stays
  const view = s.views.find((v) => v.id === s.viewId);
  if (!view || !sameFilter(view.filter, s.filters())) s.viewId = null;
  paintChip(s);
  const params = new URLSearchParams(window.location.search);
  if (s.viewId) params.set(VIEW_KEY, s.viewId); else params.delete(VIEW_KEY);
  const search = params.toString() ? `?${params}` : '';
  if (search !== window.location.search) window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}${window.location.hash}`);
}
/**
 * Writes the chip: "Saved filters", or "Saved filter: Night" while one is applied.
 * @param {SavedState} s The chip.
 */
function paintChip(s) {
  const view = s.views.find((v) => v.id === s.viewId);
  fill(s.label, view ? t('views.applied', { name: view.name }) : t('views.button'));
  s.button.classList.toggle('active', Boolean(view));
  s.button.setAttribute('aria-pressed', String(Boolean(view)));
  s.button.title = t('views.tooltip');
  s.panel.setAttribute('aria-label', t('views.title'));
}
/**
 * Draws the panel: what a saved filter keeps, the list (or a line when there is none) and Save these filters.
 * @param {SavedState} s The chip.
 */
function paintPanel(s) {
  const everything = nothingFilters(s.filters());
  const applied = s.views.find((v) => v.id === s.viewId) || null;   // the filters are those of a saved filter: nothing new to save (#4596)
  fill(s.panel,
    el('p', { class: 'muted saved-filters-help' }, t('views.help')),
    s.views.length ? el('ul', { class: 'saved-filters-list' }, ...s.views.map((v) => row(s, v))) : el('p', { class: 'muted saved-filters-empty' }, t('views.empty')),
    el('div', { class: 'saved-filters-foot' },
      el('button', { type: 'button', class: 'btn small', id: 'gallery-views-save', disabled: everything || Boolean(applied), onclick: () => askName(s, null) }, icon('plus', 16), t('views.save')),
      everything ? el('p', { class: 'muted saved-filters-hint' }, t('views.save_hint'))
        : applied ? el('p', { class: 'muted saved-filters-hint' }, t('views.save_same', { name: applied.name })) : null));
}
/**
 * One saved filter of the panel: its name (applies it), Rename and Delete.
 * @param {SavedState} s The chip.
 * @param {SavedFilter} view The saved filter.
 * @returns {HTMLElement} The item.
 */
function row(s, view) {
  const current = view.id === s.viewId;
  return el('li', { class: 'saved-filters-row' },
    el('button', { type: 'button', class: 'saved-filters-apply', 'aria-current': current ? 'true' : null, onclick: () => { setOpen(s, false, true); put(s, view); } },
      current ? icon('check', 16) : null, el('span', { class: 'saved-filters-name', translate: 'no' }, view.name)),
    el('button', { type: 'button', class: 'icon-btn small', 'aria-label': t('views.rename', { name: view.name }), title: t('views.rename', { name: view.name }), onclick: () => askName(s, view) }, icon('edit', 16)),
    el('button', { type: 'button', class: 'icon-btn small', 'aria-label': t('views.delete', { name: view.name }), title: t('views.delete', { name: view.name }), onclick: once(() => remove(s, view)) }, icon('trash', 16)));
}
/**
 * The dialog that names the filters to save, or a saved filter to rename; a refused name is said in it.
 * @param {SavedState} s The chip.
 * @param {SavedFilter|null} view The saved filter to rename, or null to save the filters now.
 */
function askName(s, view) {
  setOpen(s, false);
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'text', id: 'gallery-view-name', value: view ? view.name : '', maxlength: String(NAME_MAX), autocomplete: 'off', required: true }));
  const failure = el('p', { class: 'field-error', role: 'alert' });
  const title = view ? t('views.rename_title') : t('views.save');
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog', 'aria-label': title },
    el('form', { class: 'dialog-body', onsubmit: (/** @type {Event} */ e) => { e.preventDefault(); sendName(s, view, input.value, failure, dlg); } },
      el('h2', null, title),
      el('div', { class: 'field' }, el('label', { for: input.id }, t('views.name')), input, failure),
      el('div', { class: 'form-actions' },
        el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')),
        el('button', { type: 'submit', class: 'btn primary' }, view ? t('views.rename_save') : t('views.save_button'))))));
  dlg.addEventListener('close', () => { dlg.remove(); s.button.focus(); });
  document.body.appendChild(dlg);
  openModal(dlg);
  input.focus();
}
/**
 * Saves the filters under the name typed (or renames the saved filter), then reads the list again.
 * @param {SavedState} s The chip.
 * @param {SavedFilter|null} view The saved filter renamed, or null.
 * @param {string} name The name typed.
 * @param {HTMLElement} failure Where a refusal is said.
 * @param {HTMLDialogElement} dlg The dialog, closed once it is saved.
 */
async function sendName(s, view, name, failure, dlg) {
  let saved;
  try {
    saved = view
      ? await api('PATCH', `/projects/${s.projectId}/views/${view.id}`, { json: { name } })
      : await api('POST', `/projects/${s.projectId}/views`, { json: { name, filter: filterOf(s.filters()) } });
  } catch (err) { fill(failure, String(err && err.message ? err.message : err)); return; }
  if (!view) s.viewId = saved.id;
  toast(t(view ? 'views.renamed' : 'views.saved', { name: saved.name }), 'success', 5000);
  dlg.close();
  await load(s);
}
/**
 * Deletes a saved filter, with Undo for eight seconds (it saves it again).
 * @param {SavedState} s The chip.
 * @param {SavedFilter} view The saved filter.
 */
async function remove(s, view) {
  try { await api('DELETE', `/projects/${s.projectId}/views/${view.id}`); } catch (err) { toastError(err); return; }
  setOpen(s, false, true);
  const undo = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-view', onclick: once(async (/** @type {HTMLElement} */ b) => {
    closeToast(b);
    try { await api('POST', `/projects/${s.projectId}/views`, { json: { name: view.name, filter: filterOf(view.filter) } }); } catch (err) { toastError(err); }
    await load(s);
  }) }, t('bulk.undo'));
  toast(el('span', null, t('views.deleted', { name: view.name }), ' ', undo), 'success', UNDO_MS);
  await load(s);
}
