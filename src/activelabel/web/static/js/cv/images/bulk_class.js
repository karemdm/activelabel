// @ts-check
/* The class bar of the Images grid (#1415): the images selected get one class at once. Before applying, the bar says
 * how many images will change and how many of them have another class now; after applying, a toast offers one step
 * back; when the server refuses some images (409 bulk_conflicts) none is changed and the bar lists each one with its
 * problem. The server side is POST /projects/{id}/labels/bulk and its /undo (annotations/bulk.py). */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { classPicker, readClassCounts, readClassTotals } from '../../shell/class_picker.js';
import { onLanguage } from '../../shell/language.js';
import { closeToast, toast, toastError } from '../../shell/toast.js';
import { can } from '../../shell/capabilities.js';

/** How long the toast with "Undo" stays (ms). */
export const UNDO_MS = 8000;
const BULK_CONFLICTS = 'bulk_conflicts';

/**
 * What the class changes in the images selected, from what the grid knows of them.
 * @param {string[]} ids The images selected.
 * @param {Map<string, {classes?: string[], labels?: number}>} known The images the grid showed, by id.
 * @param {string} name The class to give.
 * @param {boolean} classification Whether the project is a classification one (the other types only relabel the
 *   labels an image has, so an image without labels stays as it is).
 * @returns {{change: number, other: number, unknown: number, objects: number, exact: boolean}} Images that will change
 *   (`unknown` ones included, as an upper bound), how many of the known ones have another class now, how many the grid
 *   never showed, and, in the types with shapes, the objects of the images that change (every object takes the
 *   class, #1681): `exact` when no image already has the class on some object, else it is an upper bound.
 */
export function previewCounts(ids, known, name, classification) {
  const out = { change: 0, other: 0, unknown: 0, objects: 0, exact: true };
  for (const id of ids) {
    const img = known.get(id);
    if (!img) { out.change += 1; out.unknown += 1; continue; }
    const classes = img.classes || [];
    const has = classes.length > 0 || Boolean(img.labels);
    if (!classification && !has) continue;
    if (classes.length === 1 && classes[0] === name) continue;
    out.change += 1;
    if (classes.some((c) => c !== name)) out.other += 1;
    if (!classification) {
      out.objects += img.labels || 0;
      if (classes.includes(name)) out.exact = false;
    }
  }
  return out;
}

/**
 * The sentence that comes before applying.
 * @param {ReturnType<typeof previewCounts>} counts See {@link previewCounts}.
 * @param {string} [name] The class to give (named in the sentence of the types with shapes).
 * @returns {string} "Will change 12 images (3 already have another class)", or "Will change up to 12 images" when
 *   some images were never shown on the grid; in the types with shapes, "Will change 16 objects in 1 image to person".
 */
export function previewText(counts, name = '') {
  if (!counts.change) return t('bulk.preview_none');
  if (counts.objects && !counts.unknown) {
    const parts = { objects: tn('bulk.n_objects', counts.objects), images: tn('bulk.in_images', counts.change), name };
    return t(counts.exact ? 'bulk.preview_objects' : 'bulk.preview_objects_upto', parts);
  }
  if (counts.unknown) return tn('bulk.preview_upto', counts.change);
  const head = tn('bulk.preview', counts.change);
  return counts.other ? `${head} (${tn('bulk.had_other', counts.other)})` : head;
}

/**
 * The text of the problem of one image in a refusal.
 * @param {string} problem The code of the problem (`labels_changed` or a check of the project type).
 * @returns {string} The text in the interface language.
 */
export function problemText(problem) {
  return tr(`bulk.problem.${problem}`, t('bulk.problem.invalid'));
}

/**
 * The list of the images a refusal names, each with its problem.
 * @param {{message?: string, params?: {count?: number, images?: {id: string, problem: string}[]}}} err The error of
 *   the call (see `api`).
 * @param {(id: string) => string} nameOf The name of an image by its id (the id itself when it is not known).
 * @param {() => void} close What the close button does.
 * @returns {HTMLElement} The notice: the server's sentence, the images (the first ones, as the server lists them) and
 *   a button that closes it.
 */
export function conflictNotice(err, nameOf, close) {
  const params = err.params || {};
  const images = params.images || [];
  const more = (params.count || images.length) - images.length;
  return el('div', { class: 'bulk-conflicts', role: 'alert', id: 'bulk-conflicts' },
    el('div', { class: 'bulk-conflicts-head' },
      el('strong', {}, err.message || t('bulk.conflicts')),
      el('button', { type: 'button', class: 'icon-btn small', id: 'bulk-conflicts-close', 'aria-label': t('common.close'), title: t('common.close'), onclick: close }, icon('close', 16))),
    el('ul', { class: 'bulk-conflicts-list' },
      ...images.map((i) => el('li', {}, el('span', { class: 'bulk-conflict-name' }, nameOf(i.id)), ` · ${problemText(i.problem)}`)),
      more > 0 ? el('li', { class: 'muted' }, tn('bulk.conflicts_more', more, { count: num(more) })) : null));
}

/**
 * The class controls of the selection bar.
 * @param {object} o What the bar needs of the page.
 * @param {number} o.projectId The project.
 * @param {() => {task: string, classes: string[]}|null} o.project The project now (its type and classes).
 * @param {{selected: Set<string>, items: () => object[], reload: () => void, refresh?: () => unknown, setSelected: (ids: string[]) => void}} o.grid
 *   The grid of the gallery.
 * @param {string} [o.origin] Where the images come from (`grid`, `selection`, `cluster` or `group`); the server keeps it
 *   with the undo.
 * @param {() => void} o.changed Called once labels changed (the counts and the other steps are read again).
 * @returns {{node: HTMLElement, notice: HTMLElement, update: () => void}} `node`: the controls (class, Apply and the
 *   preview); `notice`: where a refusal is listed (it stays after the selection is cleared, until closed or the next
 *   change); `update`: redraws the controls for the selection now.
 */
export function bulkClassBar(o) {
  const bar = {
    o,
    known: /** @type {Map<string, *>} */ (new Map()),
    names: /** @type {Map<string, string>} */ (new Map()),
    apply: el('button', { type: 'button', class: 'btn small', id: 'bulk-apply', disabled: true }, t('bulk.apply')),
    preview: el('span', { class: 'muted bulk-preview', id: 'bulk-preview', 'aria-live': 'polite' }),
    notice: el('div', { class: 'bulk-notice', hidden: true }),
  };
  let totals = /** @type {Promise<{images: Record<string, number>, objects: Record<string, number>}>} */ (Promise.resolve({ images: {}, objects: {} }));
  const shapes = () => !can(o.project(), 'single_class');   // with shapes an image may hold many objects of a class
  bar.pick = classPicker({
    id: 'bulk-class', projectId: o.projectId, label: t('bulk.class'), emptyText: t('bulk.pick'),
    classes: () => { const p = o.project(); return p ? p.classes : []; },
    // the same number as the class filter of the gallery: images; the objects follow as secondary information (#2988)
    counts: () => { if (!shapes()) return readClassCounts(o.projectId, true); totals = readClassTotals(o.projectId); return totals.then((c) => c.images); },
    also: () => (shapes() ? totals.then((c) => c.objects) : Promise.resolve({})),
    metaText: (images, objects) => `${tn('bulk.class_images', images, { n: num(images) })} · ${tn('bulk.n_objects', objects, { n: num(objects) })}`,
    onPick: () => update(bar),
  });
  bar.apply.addEventListener('click', () => applyClass(bar));
  const node = el('span', { class: 'bulk-class' }, bar.pick.node, bar.apply, bar.preview);
  onLanguage(node, () => redrawText(bar));
  return { node, notice: bar.notice, update: () => update(bar) };
}

/**
 * Draws the preview and the refusal again after the language changed: both join numbers, names and words, which the
 * swap of the page cannot match.
 * @param {any} bar The state of the bar.
 */
function redrawText(bar) {
  update(bar);
  if (bar.conflict && !bar.notice.hidden) fill(bar.notice, conflictNotice(bar.conflict, (id) => bar.names.get(id) || id, () => hideNotice(bar)));
}

/**
 * Remembers what the grid shows now: the preview and the names in a refusal are worked out from it.
 * @param {any} bar The state of the bar.
 */
function remember(bar) {
  for (const img of bar.o.grid.items()) {
    bar.known.set(img.id, img);
    bar.names.set(img.id, img.name);
  }
}

/**
 * Redraws the preview and the Apply button for the selection now.
 * @param {any} bar The state of the bar.
 */
function update(bar) {
  const project = bar.o.project();
  if (!project) return;
  remember(bar);
  const ids = [...bar.o.grid.selected];
  if (bar.pick.value() && !project.classes.includes(/** @type {string} */ (bar.pick.value()))) bar.pick.setValue(null);   // the class was removed or renamed
  const name = bar.pick.value() || '';
  bar.apply.disabled = !name || !ids.length;
  const counts = name && ids.length ? previewCounts(ids, bar.known, name, can(project, 'single_class')) : null;
  bar.preview.textContent = counts ? previewText(counts, name) : '';
  bar.asked = null;
  if (counts && counts.unknown) exactPreview(bar, ids, name);
}

/**
 * Replaces "up to N images" with the exact number, which the server counts without writing (#2032): the sentence
 * before applying and the toast after it then say the same number.
 * @param {any} bar The state of the bar.
 * @param {string[]} ids The images selected.
 * @param {string} name The class.
 */
async function exactPreview(bar, ids, name) {
  const asked = {};
  bar.asked = asked;   // a newer selection or class wins over an answer still on its way
  try {
    const r = await api('POST', `/projects/${bar.o.projectId}/labels/bulk`, { json: { ids, label: name, mode: 'replace', dry_run: true } });
    if (bar.asked === asked) bar.preview.textContent = previewText({ change: r.changed, other: 0, unknown: 0, objects: 0, exact: true }, name);
  } catch {
    /* the upper bound stays: a refusal is listed when the class is applied */
  }
}

/**
 * Hides and empties the notice of the bar, and forgets its conflict.
 * @param {any} bar The state of the bar.
 */
function hideNotice(bar) {
  bar.conflict = null;
  bar.notice.hidden = true;
  fill(bar.notice);
}

/**
 * Lists the images a refusal names, above the bar.
 * @param {any} bar The state of the bar.
 * @param {any} err The refusal of the server.
 */
function showConflicts(bar, err) {
  const nameOf = (id) => bar.names.get(id) || id;
  bar.conflict = err;
  fill(bar.notice, conflictNotice(err, nameOf, () => hideNotice(bar)));
  bar.notice.hidden = false;
  if (bar.notice.scrollIntoView) bar.notice.scrollIntoView({ block: 'nearest' });
}

/**
 * Gives the class to the images selected, and offers the way back.
 * @param {any} bar The state of the bar.
 */
async function applyClass(bar) {
  const ids = [...bar.o.grid.selected];
  const name = bar.pick.value();
  if (!name || !ids.length) return;
  hideNotice(bar);
  bar.apply.disabled = true;
  bar.apply.textContent = t('bulk.applying');
  try {
    const r = await api('POST', `/projects/${bar.o.projectId}/labels/bulk`, { json: { ids, label: name, mode: 'replace', origin: bar.o.origin || 'grid' } });
    toast(undoToast(bar, r), 'success', UNDO_MS);
    bar.pick.setValue(null);  // back to the start: the next change is a new choice
    bar.known.clear();
    reread(bar.o.grid);   // the same page, the images that still match stay selected (#4531)
    bar.o.changed();
  } catch (err) {
    if (err && err.code === BULK_CONFLICTS) showConflicts(bar, err); else toastError(err);
    update(bar);
  } finally {
    bar.apply.textContent = t('bulk.apply');
  }
}

/**
 * Reads the images again after a change: the grid of the gallery keeps its page and the selection it still shows
 * (#4531); another grid reads its images again.
 * @param {{reload: () => void, refresh?: () => unknown}} grid The grid of the selection.
 */
function reread(grid) {
  if (grid.refresh) grid.refresh(); else grid.reload();
}

/**
 * The toast after a change: what changed, and the button that takes it back.
 * @param {any} bar The state of the bar.
 * @param {{changed?: number, undo?: string}} result The answer of the change.
 * @returns {string|HTMLElement} The text, with the Undo button when the change can be taken back.
 */
function undoToast(bar, result) {
  const text = result.changed ? tn('bulk.done', result.changed) : t('bulk.nothing');
  if (!result.undo) return text;
  const button = el('button', { type: 'button', class: 'btn small', id: 'bulk-undo', onclick: () => undo(bar, result.undo, button) }, t('bulk.undo'));
  return el('span', { class: 'bulk-toast' }, text, ' ', button);
}

/**
 * Takes the last change back in one step; a refusal lists the images edited since.
 * @param {any} bar The state of the bar.
 * @param {string} token The token of the change.
 * @param {HTMLButtonElement} button The Undo button.
 */
async function undo(bar, token, button) {
  button.disabled = true;
  try {
    const r = await api('POST', `/projects/${bar.o.projectId}/labels/bulk/undo`, { json: { token } });
    closeToast(button);   // its Undo is spent
    toast(tn('bulk.undone', r.restored), 'success', UNDO_MS);
    bar.known.clear();
    reread(bar.o.grid);
    bar.o.changed();
  } catch (err) {
    button.disabled = false;
    if (err && err.code === BULK_CONFLICTS) showConflicts(bar, err); else toastError(err);
  }
}
