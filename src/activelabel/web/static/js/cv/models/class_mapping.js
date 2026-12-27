// @ts-check
/* The mapping of a model's categories to the project's classes (#650), shared by the public models and the own
 * models (#728): one row per project class with its categories as chips, a list and Add for one more (a category
 * another class has is shown, disabled, with that class) and Clear. No Ctrl needed, and the list adds nothing by
 * itself: typing or arrowing through it only moves the choice. A model with many categories (the 1000 of ImageNet,
 * #728) gets a search field in each row: the list shows only the categories that match, at most `SHOWN` of them. */
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** From this many categories, each row searches them instead of listing them all. */
export const MANY = 40;
/** At most this many matching categories are listed at once (the search narrows the rest). */
export const SHOWN = 50;

/**
 * A name without accents, in lower case, for searching.
 * @param {string} text The name.
 * @returns {string} The folded name.
 */
const fold = (text) => String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * The categories that contain `query` (ignoring case and accents), but those in `exclude`: first those with a word
 * that starts with it (`tiger cat` for `cat`), then the others (`oystercatcher`), each in the model's order.
 * @param {string[]} categories The model's categories.
 * @param {string} query What was typed.
 * @param {string[]} [exclude] The categories to leave out.
 * @returns {string[]} The matching categories.
 */
export function matchCategories(categories, query, exclude = []) {
  const q = fold(query.trim());
  const found = categories.filter((c) => !exclude.includes(c) && (!q || fold(c).includes(q)));
  const wordStart = (c) => ` ${fold(c).replace(/[^a-z0-9]+/g, ' ')}`.includes(` ${q}`);
  return q ? [...found.filter(wordStart), ...found.filter((c) => !wordStart(c))] : found;
}

/**
 * Turn {category: class} into {class: [categories]}.
 * @param {Record<string, string>|null|undefined} mapping The category to class mapping.
 * @returns {Record<string, string[]>} The categories of each class.
 */
export function byClass(mapping) {
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const [from, to] of Object.entries(mapping || {})) (out[to] = out[to] || []).push(from);
  return out;
}

/**
 * The first category chosen for two project classes ({category, classes}), or null.
 * @param {Record<string, string[]>} map The categories of each class.
 * @returns {{category: string, classes: string[]}|null} The clash, or null when there is none.
 */
export function findClash(map) {
  const by = {};
  for (const [cls, froms] of Object.entries(map)) for (const from of froms) (by[from] = by[from] || []).push(cls);
  const found = Object.entries(by).find(([, classes]) => classes.length > 1);
  return found ? { category: found[0], classes: found[1] } : null;
}

/**
 * What one mapping editor keeps.
 *
 * @typedef {object} MappingState
 * @property {string[]} categories The model's categories.
 * @property {string[]} projectClasses The project's classes.
 * @property {Record<string, string>} initial The category to class mapping it starts with.
 * @property {() => void} onChange Runs after every change.
 * @property {string} idPrefix Names the lists of the rows.
 * @property {{categories: string[], map: Record<string, string[]>, open: boolean}} st The categories shown, the categories of each class and whether the details are open.
 * @property {HTMLElement} node The editor.
 * @property {HTMLElement|null} rows The rows, one per class.
 * @property {HTMLElement|null} line The summary line.
 * @property {(c: string) => HTMLElement} [optionFn] Makes the option of a category.
 * @property {(cls: string, k: number) => HTMLElement} [mapRowFn] Makes the row of a class.
 */

/**
 * The editor. `categories`: the model's categories; `projectClasses`: the project's; `initial`: {category: class};
 * `onChange()` runs after every change; `idPrefix` names its lists (`md-map` by default).
 * Returns {node, mapping(), clash(), reset(categories, initial)}.
 *
 * @param {object} options What the editor starts from.
 * @param {string[]} options.categories The model's categories.
 * @param {string[]} options.projectClasses The project's classes.
 * @param {Record<string, string>} options.initial The category to class mapping it starts with.
 * @param {() => void} [options.onChange] Runs after every change.
 * @param {string} [options.idPrefix] Names the lists of the rows (`md-map` by default).
 * @returns {{node: HTMLElement, mapping: () => Record<string, any>, clash: () => ({category: string, classes: string[]}|null), reset: (newCategories?: string[], newInitial?: Record<string, string>) => void}}
 *   The editor's node, its mapping, the first clash between two classes and how to show other categories.
 */
export function mappingEditor({ categories, projectClasses, initial, onChange = () => {}, idPrefix = 'md-map' }) {
  /** @type {MappingState} */
  const state = { categories, projectClasses, initial, onChange, idPrefix, st: { categories: categories || [], map: byClass(initial), open: false }, node: el('div', { class: 'md-map' }), rows: null, line: null };
  state.optionFn = (c) => option(state, c);
  state.mapRowFn = (cls, k) => mapRow(state, cls, k);
  draw(state);
  return {
    node: state.node,
    /** {category: class} of every chip. */
    mapping() {
      const out = {};
      for (const [cls, froms] of Object.entries(state.st.map)) for (const from of froms) out[from] = cls;
      return out;
    },
    clash: () => findClash(state.st.map),
    /** Show other categories (another model), with their own starting mapping. */
    reset(newCategories, newInitial) {
      state.st.categories = newCategories || [];
      state.st.map = byClass(newInitial);
      draw(state);
    },
  };
}

/**
 * How many project classes have at least one category.
 *
 * @param {MappingState} state The editor's state.
 * @returns {number} The classes with a category.
 */
function linked(state) {
  return state.projectClasses.filter((cls) => (state.st.map[cls] || []).length).length;
}
/**
 * The summary line: how many of the project's classes are linked.
 *
 * @param {MappingState} state The editor's state.
 * @returns {string} The line.
 */
function summary(state) {
  return t('md.mapping_summary', { n: num(linked(state)), total: num(state.projectClasses.length) });
}
/**
 * The class that has a category, or null.
 *
 * @param {MappingState} state The editor's state.
 * @param {string} category The category.
 * @returns {string|null} The class, or null when no class has it.
 */
function owner(state, category) {
  return Object.keys(state.st.map).find((cls) => state.st.map[cls].includes(category)) || null;
}
/**
 * Sets the categories of a class, draws its rows and gives the focus back to `focusId`.
 *
 * @param {MappingState} state The editor's state.
 * @param {string} cls The project class.
 * @param {string[]} list Its categories.
 * @param {string} focusId The id of the element that gets the focus back.
 */
function setCategories(state, cls, list, focusId) {
  state.st.map[cls] = list;
  drawRows(state);
  state.onChange();
  const again = document.getElementById(focusId);
  if (again) again.focus();
}
/**
 * The option of a category in a list: disabled, with its class, when another class has it.
 *
 * @param {MappingState} state The editor's state.
 * @param {string} c The category.
 * @returns {HTMLElement} The option.
 */
function option(state, c) {
  const other = owner(state, c);
  return el('option', { value: c, disabled: !!other }, other ? t('md.mapping_used', { category: c, cls: other }) : c);
}
/**
 * The list of a row with many categories: the matches of the search, the first free one chosen.
 *
 * @param {MappingState} state The editor's state.
 * @param {HTMLSelectElement} adder The list of the row.
 * @param {string} query What was typed in the search.
 * @param {string[]} mine The categories the row has already.
 */
function fillMatches(state, adder, query, mine) {
  const found = matchCategories(state.st.categories, query, mine);
  const more = found.length - SHOWN;
  fill(adder, el('option', { value: '' }, t(found.length ? 'md.mapping_add' : 'md.mapping_no_match')),
    ...found.slice(0, SHOWN).map(state.optionFn),
    more > 0 ? el('option', { value: '', disabled: true }, t('md.mapping_more', { n: num(more) })) : null);
  const first = query.trim() ? found.slice(0, SHOWN).find((c) => !owner(state, c)) : null;
  adder.value = first || '';
}
/**
 * The search field of a row with many categories: it filters the list, Enter adds the one chosen.
 *
 * @param {MappingState} state The editor's state.
 * @param {HTMLSelectElement} adder The list of the row.
 * @param {string} id The id of the row.
 * @param {string} cls The project class of the row.
 * @param {string[]} mine The categories the row has already.
 * @param {() => void} add Adds the category chosen.
 * @returns {HTMLElement} The field.
 */
function searchField(state, adder, id, cls, mine, add) {
  return el('input', { type: 'search', id: `${id}-q`, class: 'md-map-search', placeholder: t('md.mapping_search'),
    'aria-label': tn('md.mapping_search_label', state.st.categories.length, { cls }), autocomplete: 'off',
    oninput: (e) => fillMatches(state, adder, e.target.value, mine),
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } } });
}
/**
 * The row of a class: its chips, the search, the list of categories and the buttons.
 *
 * @param {MappingState} state The editor's state.
 * @param {string} cls The project class.
 * @param {number} k The place of the class (for the ids).
 * @returns {HTMLElement} The row.
 */
function mapRow(state, cls, k) {
  const id = `${state.idPrefix}-${k}`;
  const mine = state.st.map[cls] || [];
  const many = state.st.categories.length > MANY;
  const adder = el('select', { id, class: 'tr-select md-map-add' });
  if (many) fillMatches(state, adder, '', mine);
  else fill(adder, el('option', { value: '' }, t('md.mapping_add')), ...state.st.categories.filter((c) => !mine.includes(c)).map(state.optionFn));
  const back = many ? `${id}-q` : id;   // where the focus goes back after a change
  const add = () => { if (adder.value) setCategories(state, cls, [...mine, adder.value], back); else (many ? document.getElementById(back) : adder).focus(); };
  const search = many ? searchField(state, adder, id, cls, mine, add) : null;
  const chips = mine.length
    ? el('ul', { class: 'chips md-map-chips', 'aria-label': t('md.mapping_of', { cls }) }, ...mine.map((c) => el('li', { class: 'chip' }, c,
      el('button', { type: 'button', class: 'chip-x', 'aria-label': t('md.mapping_remove', { category: c, cls }), onclick: () => setCategories(state, cls, mine.filter((x) => x !== c), id) }, icon('close', 12)))))
    : el('p', { class: 'muted md-map-none' }, t('md.mapping_unused'));
  const clear = mine.length
    ? el('button', { type: 'button', class: 'btn small md-map-clear', 'aria-label': t('md.mapping_clear_label', { cls }), onclick: () => setCategories(state, cls, [], id) }, t('md.mapping_clear'))
    : null;
  const addBtn = el('button', { type: 'button', class: 'btn small md-map-addbtn', 'aria-label': t('md.mapping_add_label', { cls }),
    onclick: add }, t('md.mapping_add_button'));
  return el('div', { class: 'md-map-row' }, el('label', { for: back }, cls),
    el('div', { class: 'md-map-cell' }, el('div', { class: 'md-map-chipline' }, chips, clear), search, el('div', { class: 'md-map-tools' }, adder, addBtn)));
}
/**
 * Draws the rows of every project class and the summary line.
 *
 * @param {MappingState} state The editor's state.
 */
function drawRows(state) {
  fill(state.rows, ...state.projectClasses.map(state.mapRowFn));
  state.line.textContent = summary(state);
}
/**
 * Draws the editor: the help and the details with the rows.
 *
 * @param {MappingState} state The editor's state.
 */
function draw(state) {
  state.line = el('span', null, summary(state));
  state.rows = el('div', { class: 'md-map-rows' });
  drawRows(state);
  const box = el('details', { class: 'md-map', open: state.st.open || !linked(state) },
    el('summary', null, state.line, el('span', { class: 'md-map-review' }, t('md.mapping_review'))), state.rows);
  box.addEventListener('toggle', () => { state.st.open = box.open; });
  fill(state.node, el('p', { class: 'hint' }, t('md.mapping_help')), box);
}
