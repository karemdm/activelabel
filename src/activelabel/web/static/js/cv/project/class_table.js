// @ts-check
/* The table of the classes in the project settings (#1391): a handle to reorder, the color square, the name
 * (edited in place), the images and objects that have the class, and its buttons in sight, as in the Continuous Learning
 * (#4066): move up, move down, "Merge into…" (the AL's own, a target has none) and delete. It draws what it is given and calls back;
 * the page asks the server and draws it again. */
import { classColour, colorPicker } from '../common/class_colors.js';
import { el, icon } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { fold } from '../../shell/search.js';
import { fieldError } from '../../shell/widgets.js';

/**
 * A list with one item moved.
 * @param {string[]} list The items.
 * @param {number} from Where the item is.
 * @param {number} to Where it goes (clamped to the list).
 * @returns {string[]} A new list.
 */
export function moved(list, from, to) {
  const next = [...list];
  const at = Math.max(0, Math.min(next.length - 1, to));
  const [item] = next.splice(from, 1);
  next.splice(at, 0, item);
  return next;
}

/** How many rows the table draws before "Show more" (a project can have thousands of classes, #1890). */
export const ROWS_PAGE = 100;

/**
 * The classes whose name has the text (accents and case ignored).
 * @param {string[]} classes The classes.
 * @param {string} query What was typed.
 * @returns {string[]} The matches, in order.
 */
export function matching(classes, query) {
  const q = fold(query.trim());
  return q ? classes.filter((c) => fold(c).includes(q)) : classes;
}

/**
 * @typedef {object} ClassTableHandlers
 * @property {(name: string, value: string) => void} recolor A color was picked.
 * @property {(name: string, to: string, fail: (message: string) => void) => void} rename A name was edited; `fail` says why it was refused beside the field.
 * @property {(name: string) => void} merge Merge into… was chosen.
 * @property {(name: string) => void} remove Delete was chosen.
 * @property {(from: number, to: number) => void} move A class was moved to another place of the full list (by dragging, Alt+arrows on the handle, or its up and down buttons).
 */

/**
 * The handle: it drags the row, and Alt+Up / Alt+Down (or Ctrl) move it from the keyboard.
 * @param {string} name The class the row is for.
 * @param {number} index The place of the class in the full list.
 * @param {number} total How many classes the list has.
 * @param {HTMLElement} row The row of the class (it is marked while it is dragged).
 * @param {ClassTableHandlers} on What to do (`move` is called with the old and the new place).
 * @returns {HTMLElement} The handle button.
 */
function handle(name, index, total, row, on) {
  const grip = el('button', { type: 'button', class: 'ps-grip', 'aria-label': t('ps.handle', { name }), title: t('ps.handle_hint'), draggable: 'true' }, icon('grip', 16));
  grip.addEventListener('dragstart', (e) => {
    row.classList.add('is-dragging');
    if (e.dataTransfer) { e.dataTransfer.setData('text/plain', String(index)); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setDragImage(row, 8, 12); }
  });
  grip.addEventListener('dragend', () => row.classList.remove('is-dragging'));
  grip.addEventListener('keydown', (e) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!step || (index + step < 0) || (index + step >= total)) return;
    e.preventDefault();
    on.move(index, index + step);
  });
  return grip;
}

let nameErrors = 0;

/**
 * The name cell: an input that looks like text and renames on Enter or when it loses the focus; a refused name
 *  is said under the field (with the typed text kept to fix) until it changes or Esc brings the old name back.
 *  Enter on a name that was refused asks again and keeps the focus: the browser sends no `change` for a text that did not change.
 * @param {string} name The current name of the class.
 * @param {ClassTableHandlers} on What to do (`rename` is called with the new name).
 * @param {boolean} [targets] True in a regression project, where the classes are targets (only the accessible name changes).
 * @returns {HTMLInputElement} The field.
 */
function nameInput(name, on, targets) {
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'text', class: 'ps-name-input', value: name, maxlength: '100', 'aria-label': t(targets ? 'ps.target_name_of' : 'ps.name_of', { name }), spellcheck: 'false' }));
  nameErrors += 1;
  const error = fieldError(input, `ps-name-error-${nameErrors}`);
  /** The text last sent to be renamed, while the answer may still refuse it. @type {string|null} */
  let sent = null;
  const commit = () => {
    const next = input.value.trim();
    if (!next || next === name) { input.value = name; error.clear(); sent = null; return; }
    sent = next;
    on.rename(name, next, error.show);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (sent !== null) commit(); else input.blur(); } else if (e.key === 'Escape') { input.value = name; error.clear(); sent = null; input.blur(); }
  });
  input.addEventListener('change', () => { if (input.value.trim() !== sent) commit(); });   // Enter already asked for this text
  return input;
}

/**
 * A small icon button of a row.
 * @param {string} iconName The icon.
 * @param {string} label The accessible name, also the tooltip.
 * @param {string} extra Its own classes (`ps-up`, `ps-down`, `ps-merge`, `ps-delete`).
 * @param {() => void} onClick What it does.
 * @param {string} [reason] Why it is off; a button with a reason does nothing and says it as its tooltip.
 * @returns {HTMLButtonElement} The button.
 */
function rowButton(iconName, label, extra, onClick, reason = '') {
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: `icon-btn small ${extra}`, 'aria-label': label, title: reason || label,
    'aria-disabled': reason ? 'true' : null, onclick: reason ? null : onClick }, icon(iconName, 16)));   // off but focusable: its tooltip says why (#3853)
}

/**
 * The buttons of a row, always in sight (#4066): move up, move down, "Merge into…" (a target has no merge) and delete;
 * the ends of the list and a filtered list (whose neighbours are hidden) turn the moves off.
 * @param {string} name The class.
 * @param {number} index Its place in the full list.
 * @param {string[]} classes The classes of the project, in order.
 * @param {{on: ClassTableHandlers, targets: boolean, filtering: boolean}} o What to do, whether the rows are targets and whether the list is filtered.
 * @returns {HTMLElement} The buttons.
 */
function rowActions(name, index, classes, { on, targets, filtering }) {
  const off = (end) => (filtering ? t('ps.move_filtered') : end ? t('ps.move_end') : '');
  const up = rowButton('up', t('ps.move_up', { name }), 'ps-up', () => on.move(index, index - 1), off(index === 0));
  const down = rowButton('down', t('ps.move_down', { name }), 'ps-down', () => on.move(index, index + 1), off(index === classes.length - 1));
  const merge = targets ? null : rowButton('merge', t('ps.merge_named', { name }), 'ps-merge', () => on.merge(name), classes.length < 2 ? t('ps.merge_only') : '');
  const remove = rowButton('trash', t('ps.delete_named', { name }), 'danger ps-delete', () => on.remove(name));
  return el('div', { class: 'ps-row-actions' }, up, down, merge, remove);
}

/**
 * The table.
 * @param {object} o
 * @param {string[]} o.classes The classes of the project, in order.
 * @param {Record<string, string>} o.colors The project's `class_colors`.
 * @param {{images?: Record<string, number>, objects?: Record<string, number>} | null} o.counts The images and objects of each class (null: not read).
 * @param {string} o.query The text of the search box ('' shows all; drag is off while it filters).
 * @param {number} [o.limit] How many rows to draw (the first matches); default `ROWS_PAGE`.
 * @param {ClassTableHandlers} o.on What to do.
 * @param {boolean} [o.targets] The classes are the targets of a regression project: no color, no Merge and no Objects column (a target has one value per image, so it would repeat Images).
 * @param {boolean} [o.single] One class per image (classification): no Objects column either, it would repeat Images (#2636).
 * @returns {HTMLElement} The table in its scrolling box.
 */
export function classTable({ classes, colors, counts, query, limit = ROWS_PAGE, on, targets = false, single = false }) {
  const objects = !targets && !single;
  const matches = matching(classes, query);
  const shown = matches.slice(0, limit);
  const filtering = matches.length !== classes.length;
  const place = new Map(classes.map((c, i) => [c, i]));
  const cell = (n) => (counts ? num(n || 0) : '—');
  const rows = shown.map((name) => {
    const index = /** @type {number} */ (place.get(name));
    const row = el('tr', { 'data-class': name });
    const nameField = nameInput(name, on, targets);
    row.append(
      el('td', { class: 'ps-col-grip' }, filtering ? null : handle(name, index, classes.length, row, on)),
      el('td', { class: 'ps-col-color' }, targets ? null : colorPicker({ name, current: classColour({ classes, class_colors: colors }, name), value: colors[name], onPick: (v) => on.recolor(name, v) })),
      el('td', { class: 'ps-col-name' }, nameField),
      el('td', { class: 'num', 'data-label': t('ps.col_images') }, cell(counts && counts.images && counts.images[name])),
      ...(objects ? [el('td', { class: 'num ps-col-objects', 'data-label': t('ps.col_objects') }, cell(counts && counts.objects && counts.objects[name]))] : []),   // row.append would write a null as the text "null"
      el('td', { class: 'ps-col-menu' }, rowActions(name, index, classes, { on, targets, filtering })));
    row.addEventListener('dragover', (e) => { if (!filtering) { e.preventDefault(); row.classList.add('is-over'); } });
    row.addEventListener('dragleave', () => row.classList.remove('is-over'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('is-over');
      const from = Number(e.dataTransfer && e.dataTransfer.getData('text/plain'));
      if (Number.isInteger(from) && from !== index && !filtering) on.move(from, index);
    });
    return row;
  });
  return el('div', { class: 'table-wrap ps-table-wrap' },
    el('table', { class: 'ps-table', 'aria-label': t(targets ? 'ps.targets_title' : 'ps.classes_title') },
      el('thead', null, el('tr', null,
        el('th', { scope: 'col', class: 'ps-col-grip' }, el('span', { class: 'sr-only' }, t('ps.col_order'))),
        el('th', { scope: 'col', class: 'ps-col-color' }, targets ? el('span', { class: 'sr-only' }, t('ps.col_color')) : t('ps.col_color')),
        el('th', { scope: 'col' }, t('ps.col_name')),
        el('th', { scope: 'col', class: 'num' }, t('ps.col_images')),
        objects ? el('th', { scope: 'col', class: 'num ps-col-objects' }, t('ps.col_objects')) : null,
        el('th', { scope: 'col', class: 'ps-col-menu' }, el('span', { class: 'sr-only' }, t('ps.col_actions'))))),
      el('tbody', null, ...rows)));
}
