// @ts-check
/* The Classes section of the project settings (#1391): the count and "New class" on top, the table below (color,
 * name in place, images, objects, order, and the buttons up, down, Merge into… and delete in sight, #4066) and a search box from 13 classes on. Each change is one request: add and
 * reorder and color are a PATCH of the project, rename is POST .../classes/rename (the labels, models and runs
 * follow the new name), merge is POST .../classes/merge (#1504), delete is a PATCH that asks first when annotations use the class,
 * offering "Merge into…" there as the way that keeps the labels (#4066). */
import { materialised } from '../common/class_colors.js';
import { mergeDialog } from './class_merge.js';
import { ROWS_PAGE, classTable, matching, moved } from './class_table.js';
import { api } from '../../shell/api.js';
import { can } from '../../shell/capabilities.js';
import { choiceDialog, confirmDialog } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { fieldError } from '../../shell/widgets.js';

/** From this many classes on the section has a search box. */
export const SEARCH_FROM = 13;

/**
 * The class that already has this name (letter case ignored).
 * @param {string[]} classes The classes.
 * @param {string} name The name typed.
 * @param {string} [except] A class that does not count (the one being renamed).
 * @returns {string|undefined} The class as it is in the list (the error names it, not the text typed), or undefined when the name is free.
 */
export function takenBy(classes, name, except = '') {
  return classes.find((c) => c !== except && c.toLowerCase() === name.toLowerCase());
}

/**
 * Asks what to do with a class that annotations use (#4066), as the Continuous Learning does before deleting a class in use:
 * merge it into another class (its labels are kept) or delete it with its annotations.
 * @param {string} title The heading.
 * @param {string} text What uses the class and what deleting it does.
 * @param {string} removeLabel The words of the button that deletes the class and its annotations.
 * @returns {Promise<'merge'|'remove'|null>} The answer, or null when the person left.
 */
export function askInUse(title, text, removeLabel) {
  return choiceDialog({ title, text, choices: [
    { value: 'merge', label: t('ps.merge'), help: t('ps.in_use_merge_help'), primary: true },
    { value: 'remove', label: removeLabel, danger: true },
  ] });
}

/**
 * Sends a change of the classes; when removed classes are still used by annotations, asks whether to remove
 * those annotations too and sends it again. One class of a project with other classes can be merged instead.
 * @param {number|string} projectId The project.
 * @param {object} changes The fields to change (`classes`, `class_colors`).
 * @param {boolean} [targets] True for a regression project, whose classes are its targets (the words of the question say so).
 * @param {(() => Promise<void>)|null} [merge] Merges the class into another (the question then offers "Merge into…"); null when there is no other class.
 * @returns {Promise<object|null>} The project as the server has it, or null when the person kept the annotations (or merged instead).
 */
async function patchClasses(projectId, changes, targets = false, merge = null) {
  const decisions = {};
  for (let round = 0; round < 2; round += 1) {
    try {
      return await api('PATCH', `/projects/${projectId}`, { json: { ...changes, ...decisions } });
    } catch (err) {
      if (err.status !== 409 || err.code !== 'classes_in_use') throw err;
      const list = ((err.params && err.params.classes) || []).map((c) => tn('classes.in_use_item', c.images, { name: c.name, labels: num(c.labels) })).join('; ');
      const n = ((err.params && err.params.classes) || []).length;   // the words are singular for one class
      const words = targets
        ? { title: tn('targets.in_use_title', n), text: tn('targets.in_use_text', n, { list }), confirmLabel: tn('targets.in_use_remove', n) }
        : { title: tn('classes.in_use_title', n), text: tn('classes.in_use_text', n, { list }), confirmLabel: tn('classes.in_use_remove', n) };
      if (merge && !targets && n === 1) {
        const answer = await askInUse(words.title, words.text, words.confirmLabel);
        if (answer === 'merge') await merge();
        if (answer !== 'remove') return null;
      } else if (!await confirmDialog(words)) return null;
      decisions.classes_action = 'remove_annotations';
    }
  }
  return null;
}

/**
 * Reads the images and objects per class.
 * @param {number|string} projectId The project.
 * @returns {Promise<object|null>} The counts (empty while no annotations were loaded), or null when they cannot be read.
 */
async function readCounts(projectId) {
  try {
    const d = await api('GET', `/projects/${projectId}/annotations`);
    return d.loaded ? d : { images_per_class: {}, labels_per_class: {} };
  } catch (err) {
    return null;
  }
}

/**
 * The Classes section.
 * @param {{ctx: any, refreshProject: () => Promise<boolean>}} page The page object.
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @param {boolean} [targets] True for a regression project: the section is Targets, with no color and no Merge.
 * @returns {{node: HTMLElement, load: () => Promise<void>, draw: () => void}} The section, `load` reads the counts and draws, `draw` redraws.
 */
export function classesSection(page, id, targets = false) {
  const { ctx } = page;
  const state = { counts: null, query: '', limit: ROWS_PAGE };
  const title = el('h2', { id: `${id}-title` });
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'text', id: 'ps-new-class', maxlength: '100', placeholder: t(targets ? 'ps.new_target' : 'ps.new_class'), 'aria-label': t(targets ? 'ps.new_target' : 'ps.new_class') }));
  const inputError = fieldError(input, 'ps-new-class-error', input);
  const add = el('button', { type: 'submit', class: 'btn' }, t('ps.add'));
  const form = el('form', { class: 'ps-add', novalidate: true }, input, add);
  const search = /** @type {HTMLInputElement} */ (el('input', { type: 'search', class: 'ps-search', 'aria-label': t(targets ? 'ps.search_target' : 'ps.search'), placeholder: t(targets ? 'ps.search_target' : 'ps.search') }));
  const body = el('div', { class: 'ps-classes-body' });
  const said = el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });   // a move is said aloud (#4066)
  const node = el('section', { class: 'settings-section ps-section', id, 'aria-labelledby': `${id}-title` },
    el('div', { class: 'ps-head' }, title, form), search, body, said);

  /** Sends a change of the project; the server may ask about annotations that use a removed class. An error goes to `fail` (beside the field) when there is one, else to a toast. */
  const send = async (/** @type {() => Promise<any>} */ request, /** @type {((message: string) => void)|undefined} */ fail = undefined) => {
    try {
      const updated = await request();
      if (!updated) return false;
      ctx.project = { ...ctx.project, ...updated };
      await page.refreshProject();
      Object.entries(ctx.panels).forEach(([key, panel]) => { if (key !== 'settings' && panel.mounted && panel.refresh) panel.refresh(); });
      await load();
      return true;
    } catch (err) {
      if (fail) fail(String((err && err.message) || err)); else toastError(err);
      return false;
    }
  };
  const patch = (changes) => send(() => patchClasses(ctx.project.id, changes, targets));
  const classes = () => ctx.project.classes || [];
  const colors = () => ctx.project.class_colors || {};

  const on = {
    recolor: (name, value) => patch({ class_colors: { ...colors(), [name]: value } }),
    move: async (from, to) => {
      const name = classes()[from];
      const active = /** @type {HTMLElement|null} */ (document.activeElement);
      const control = ['ps-up', 'ps-down'].find((c) => active && active.classList.contains(c)) || 'ps-grip';   // the button or the handle that moved it
      const ok = await patch({ classes: moved(classes(), from, to), class_colors: materialised(classes(), colors()) });
      const row = ok && [...body.querySelectorAll('tr[data-class]')].find((r) => /** @type {HTMLElement} */ (r).dataset.class === name);
      if (row) /** @type {HTMLElement | null} */ (row.querySelector(`.${control}`))?.focus();   // the keyboard goes on from the moved class
      if (ok) said.textContent = t('ps.moved', { name, n: num(classes().indexOf(name) + 1), total: num(classes().length) });
    },
    merge: async (name) => {
      const target = await mergeDialog({ source: name, classes: classes(), projectId: ctx.project.id, labels: state.counts && state.counts.labels_per_class });
      if (target && await send(() => api('POST', `/projects/${ctx.project.id}/classes/merge`, { json: { source: name, target } }))) toast(t('ps.merged', { source: name, target }));
    },
    remove: async (name) => {
      const all = classes();
      const near = all[all.indexOf(name) + 1] ?? all[all.indexOf(name) - 1];   // the row that takes its place
      const merge = all.length > 1 ? () => on.merge(name) : null;   // a class in use can be merged instead (#4066)
      if (!await send(() => patchClasses(ctx.project.id, { classes: all.filter((c) => c !== name) }, targets, merge))) return;
      const row = [...body.querySelectorAll('tr[data-class]')].find((r) => /** @type {HTMLElement} */ (r).dataset.class === near);
      /** @type {HTMLElement} */ (row ? row.querySelector('input') : input).focus();   // the keyboard stays in the table, not on the page
    },
    rename: async (name, next, fail) => {
      const taken = takenBy(classes(), next, name);
      if (taken !== undefined) { fail(t(targets ? 'ps.target_exists' : 'error.class_exists', { name: taken })); return; }   // beside the field, until the name changes
      await send(() => api('POST', `/projects/${ctx.project.id}/classes/rename`, { json: { old: name, new: next } }), fail);
    },
  };

  const draw = () => {
    const names = classes();
    title.textContent = tn(targets ? 'ps.targets_heading' : 'ps.classes_heading', names.length);
    search.hidden = names.length < SEARCH_FROM;
    if (search.hidden) state.query = '';
    const counts = state.counts && { images: state.counts.images_per_class || {}, objects: state.counts.labels_per_class || {} };
    const table = names.length
      ? classTable({ classes: names, colors: colors(), counts, query: state.query, limit: state.limit, on, targets, single: can(ctx.project, 'single_class') })
      : el('p', { class: 'muted' }, t(targets ? 'ps.none_targets' : 'ps.none'));
    const found = names.length ? matching(names, state.query).length : 0;
    const drawn = Math.min(found, state.limit);
    fill(body, table, names.length && !found ? el('p', { class: 'muted', role: 'status' }, t('ps.no_match')) : null,
      found > drawn ? el('div', { class: 'ps-more' },
        el('span', { class: 'muted', role: 'status' }, t('ps.showing', { n: num(drawn), total: num(found) })),
        el('button', { type: 'button', class: 'btn small', onclick: () => { state.limit += ROWS_PAGE; draw(); } }, t('ps.show_more'))) : null);
  };
  const load = async () => {
    state.counts = await readCounts(ctx.project.id);
    draw();
  };
  search.addEventListener('input', () => { state.query = search.value; state.limit = ROWS_PAGE; draw(); });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    const taken = takenBy(classes(), name);
    if (taken !== undefined) { inputError.show(t(targets ? 'ps.target_exists' : 'error.class_exists', { name: taken })); return; }
    add.disabled = true;
    const ok = await patch({ classes: [...classes(), name] });
    add.disabled = false;
    if (ok) { input.value = ''; input.focus(); }
  });
  return { node, load, draw };
}
