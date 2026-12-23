// @ts-check
/* Files without class names (YOLO labels with no data.yaml or classes.txt) bring class_0, class_1...: the report
 * lets the person type the name of each one before importing (#2359). Only the classes that have annotations are
 * listed, so nothing else is created. */
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { NUMBERED, ROWS_SHOWN, SEARCH_FROM, moreButton, natural } from './class_map.js';

/** The classes the files left without a name.
 *  @param {string[]} classes The classes found that have annotations.
 *  @param {Record<string, number>} perClass Annotations per class.
 *  @returns {string[]} The numbered ones (`class_N`) in number order. */
export function unnamedClasses(classes, perClass) {
  return classes.filter((c) => NUMBERED.test(c) && (perClass[c] || 0) > 0).sort(natural);
}

/** One row: the number of the class, its annotations, and the field for its name.
 *  @param {string} name @param {number} count @param {number} i
 *  @returns {{row: HTMLElement, input: HTMLInputElement}} */
function nameRow(name, count, i) {
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'text', id: `ann-class-name-${i}`, 'data-class': name,
    placeholder: t('ann.class_name_placeholder'), autocomplete: 'off', maxlength: '64' }));
  const row = el('li', { class: 'field' },
    el('label', { for: input.id }, el('strong', { translate: 'no' }, name), ' ', el('span', { class: 'muted' }, tn('ann.class_map_count', count))),
    input);
  return { row, input };
}

/** The block that names the classes of a file that brought no names.
 *  @param {string[]} unnamed The classes without a name (see {@link unnamedClasses}).
 *  @param {Record<string, number>} perClass Annotations per class.
 *  @returns {{node: HTMLElement | null, value: () => Record<string, string>, skip: (mapped: Record<string, string>) => void}}
 *    The block (null when every class has a name), a reader of `{class of the file: name typed}` for the filled
 *    ones, and a way to turn off the classes already sent to a class of the project. */
export function nameClassesBlock(unnamed, perClass) {
  if (!unnamed.length) return { node: null, value: () => ({}), skip: () => {} };
  const state = { all: false, query: '' };
  const rows = unnamed.map((name, i) => ({ name, ...nameRow(name, perClass[name] || 0, i) }));
  const value = () => Object.fromEntries(rows.filter((r) => !r.input.disabled && r.input.value.trim()).map((r) => [r.name, r.input.value.trim()]));
  const list = el('ul', { class: 'plain class-map-rows' });
  const more = moreButton(state, () => draw());
  const search = /** @type {HTMLInputElement} */ (el('input', { type: 'search', class: 'bars-search', placeholder: t('ann.classes_search'),
    'aria-label': t('ann.classes_search'), oninput: () => { state.query = search.value.trim().toLowerCase(); draw(); } }));
  search.hidden = rows.length < SEARCH_FROM;
  const draw = () => {
    const found = state.query ? rows.filter((r) => r.name.toLowerCase().includes(state.query)) : rows;
    fill(list, ...(state.query || state.all ? found : found.slice(0, ROWS_SHOWN)).map((r) => r.row));
    more.hidden = !!state.query || rows.length <= ROWS_SHOWN;
    more.textContent = state.all ? t('ann.show_less') : t('ann.show_all', { n: num(rows.length) });
  };
  draw();
  const skip = (/** @type {Record<string, string>} */ mapped) => { for (const r of rows) r.input.disabled = !!mapped[r.name]; };
  const node = el('div', { class: 'class-map-choice', 'data-role': 'name-classes' },
    el('div', { class: 'row-between' }, el('h4', null, t('ann.class_names_title')), search),
    el('p', { class: 'hint' }, t('ann.class_names_help')),
    list, more);
  return { node, value, skip };
}
