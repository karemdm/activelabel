// @ts-check
/* The classes of an import report: the chips of the classes found (the most used first, the first few with
 * "Show all"), and for the classes the project does not have the choice of one of its classes or a new one
 * (#2155). A YOLO without names brings class_0, class_1...: "Match by number" proposes the class at the same
 * position, and the line under the list says what the import will do before anything is written. */
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** Chips shown before "Show all". */
export const CHIPS_SHOWN = 12;
/** Rows of the choice shown before "Show all". */
export const ROWS_SHOWN = 8;
/** From this many rows a search finds a class by name. */
export const SEARCH_FROM = 20;
/** The name a class gets when the files bring no names: `class_0`, `class_1`... */
export const NUMBERED = /^class_(\d+)$/;

/** Order names as a person reads them: `class_2` before `class_10`.
 *  @param {string} a @param {string} b
 *  @returns {number} */
export function natural(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/** The classes found, the most used first (ties by name).
 *  @param {string[]} classes The classes found.
 *  @param {Record<string, number>} perClass Annotations per class.
 *  @returns {string[]} The classes in that order. */
export function byCount(classes, perClass) {
  return [...classes].sort((a, b) => (perClass[b] || 0) - (perClass[a] || 0) || natural(a, b));
}

/** A "Show all (N)" / "Show less" button that toggles `state.all` and redraws.
 *  @param {{all: boolean}} state @param {() => void} redraw
 *  @returns {HTMLButtonElement} */
export function moreButton(state, redraw) {
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small', 'data-role': 'show-all',
    onclick: () => { state.all = !state.all; redraw(); } }));
}

/** The chips of the classes found, the most used first; a class the project does not have says "new", or the
 *  class of the project it goes to once mapped.
 *  @param {string[]} classes The classes found that have annotations.
 *  @param {Record<string, number>} perClass Annotations per class.
 *  @param {Set<string>} fresh The classes the project does not have.
 *  @param {Record<string, string>} [merged] `{class of the file: class of the project}` for the classes that differ
 *    from one of the project only in case: they join it, and the chip says so (#2517).
 *  @returns {{node: HTMLElement, mark: (chosen: Record<string, string>) => void}} The chips and a way to show the
 *    chosen `{class of the file: class of the project}`. */
export function foundChips(classes, perClass, fresh, merged = {}) {
  const ordered = byCount(classes, perClass);
  const state = { all: false, chosen: /** @type {Record<string, string>} */ ({}) };
  const list = el('ul', { class: 'chips static', 'data-role': 'classes-found' });
  const more = moreButton(state, () => draw());
  const chip = (/** @type {string} */ c) => {
    const target = state.chosen[c];
    return el('li', { class: `chip static${fresh.has(c) && !target ? ' is-new' : ''}` },
      el('span', { translate: 'no' }, c),
      el('span', { class: 'count' }, num(perClass[c] || 0)),
      target ? el('span', { class: 'muted', 'data-role': 'mapped' }, `→ ${target}`)
        : merged[c] ? el('span', { class: 'muted', 'data-role': 'merged', title: t('ann.class_merged_help', { name: merged[c] }) }, `→ ${merged[c]}`)
        : fresh.has(c) ? el('span', { class: 'new-mark' }, t('ann.new')) : null);
  };
  const draw = () => {
    fill(list, ...(state.all ? ordered : ordered.slice(0, CHIPS_SHOWN)).map(chip));
    more.hidden = ordered.length <= CHIPS_SHOWN;
    more.textContent = state.all ? t('ann.show_less') : t('ann.show_all', { n: num(ordered.length) });
  };
  draw();
  return { node: el('div', { class: 'found-classes' }, list, more), mark: (chosen) => { state.chosen = chosen; draw(); } };
}

/** What the choices do: the classes that will be created and the annotations that go to classes of the project.
 *  @param {string[]} names The classes of the file the project does not have.
 *  @param {Record<string, number>} perClass Annotations per class.
 *  @param {Record<string, string>} chosen `{class of the file: class of the project}`.
 *  @returns {{created: number, mapped: number, labels: number}} Classes created, classes mapped and their annotations. */
export function mappingSummary(names, perClass, chosen) {
  const mapped = names.filter((n) => chosen[n]);
  return { created: names.length - mapped.length, mapped: mapped.length, labels: mapped.reduce((s, n) => s + (perClass[n] || 0), 0) };
}

/** "Match by number": `class_N` goes to the class at position N of the project, when there is one.
 *  @param {string[]} names The classes of the file.
 *  @param {string[]} classes The classes of the project.
 *  @returns {Record<string, string>} The proposed `{class of the file: class of the project}`. */
export function byNumber(names, classes) {
  /** @type {Record<string, string>} */
  const chosen = {};
  for (const name of names) {
    const m = NUMBERED.exec(name);
    if (m && classes[Number(m[1])] !== undefined) chosen[name] = classes[Number(m[1])];
  }
  return chosen;
}

/** One row of the choice: the class of the file, its annotations, and the select.
 *  @param {string} name @param {number} count @param {string[]} classes @param {number} i @param {() => void} changed
 *  @returns {{row: HTMLElement, select: HTMLSelectElement}} */
function mapRow(name, count, classes, i, changed) {
  const select = /** @type {HTMLSelectElement} */ (el('select', { id: `ann-class-map-${i}`, 'data-class': name, onchange: changed },
    el('option', { value: '' }, t('ann.class_map_new')),
    ...classes.map((c) => el('option', { value: c, translate: 'no' }, c))));
  const row = el('li', { class: 'field' },
    el('label', { for: select.id }, el('strong', { translate: 'no' }, name), ' ', el('span', { class: 'muted' }, tn('ann.class_map_count', count))),
    select);
  return { row, select };
}

/** The choice, for each class of the file the project does not have, of one of its classes (default: a new class).
 *  @param {string[]} fresh The classes of the file the project does not have (those with annotations).
 *  @param {Record<string, number>} perClass Annotations per class.
 *  @param {string[]} classes The classes of the project.
 *  @param {(chosen: Record<string, string>) => void} [onChange] Called with the chosen mapping at each change.
 *  @returns {{node: HTMLElement | null, value: () => Record<string, string>}} The block (null when there is nothing
 *    to map) and a reader of `{class of the file: class of the project}` for the mapped ones. */
export function classMapBlock(fresh, perClass, classes, onChange = () => {}) {
  const names = [...fresh].sort(natural);
  if (!names.length || !classes.length) return { node: null, value: () => ({}) };
  const state = { all: false, query: '' };
  const value = () => Object.fromEntries(rows.filter((r) => r.select.value).map((r) => [r.name, r.select.value]));
  const summary = el('p', { class: 'hint', 'data-role': 'class-map-summary', 'aria-live': 'polite' });
  const changed = () => { const chosen = value(); summary.textContent = summaryText(names, perClass, chosen); onChange(chosen); };
  const rows = names.map((name, i) => ({ name, ...mapRow(name, perClass[name] || 0, classes, i, changed) }));
  const list = el('ul', { class: 'plain class-map-rows' });
  const more = moreButton(state, () => draw());
  const search = /** @type {HTMLInputElement} */ (el('input', { type: 'search', class: 'bars-search', placeholder: t('ann.classes_search'),
    'aria-label': t('ann.classes_search'), oninput: () => { state.query = search.value.trim().toLowerCase(); draw(); } }));
  search.hidden = names.length < SEARCH_FROM;
  const draw = () => {
    const found = state.query ? rows.filter((r) => r.name.toLowerCase().includes(state.query)) : rows;
    fill(list, ...(state.query || state.all ? found : found.slice(0, ROWS_SHOWN)).map((r) => r.row));
    more.hidden = !!state.query || rows.length <= ROWS_SHOWN;
    more.textContent = state.all ? t('ann.show_less') : t('ann.show_all', { n: num(rows.length) });
  };
  const proposal = byNumber(names, classes);
  const match = Object.keys(proposal).length ? el('button', { type: 'button', class: 'btn small', 'data-action': 'class-map-number',
    onclick: () => { for (const r of rows) r.select.value = proposal[r.name] || ''; changed(); } }, t('ann.class_map_by_number')) : null;
  const reset = el('button', { type: 'button', class: 'btn small', 'data-action': 'class-map-reset',
    onclick: () => { for (const r of rows) r.select.value = ''; changed(); } }, t('ann.class_map_reset'));
  if (names.length === 1 && classes.length === 1) rows[0].select.value = classes[0];   // one class each side: they are the same class
  draw();
  summary.textContent = summaryText(names, perClass, value());
  const node = el('div', { class: 'class-map-choice', 'data-role': 'class-map' },
    el('div', { class: 'row-between' }, el('h4', null, t('ann.class_map_title')), search),
    el('p', { class: 'hint' }, t('ann.class_map_help')),
    el('div', { class: 'row-actions' }, match, reset),
    list, more, summary);
  return { node, value };
}

/** The line under the choice: what the import will create and what goes to classes of the project.
 *  @param {string[]} names @param {Record<string, number>} perClass @param {Record<string, string>} chosen
 *  @returns {string} */
function summaryText(names, perClass, chosen) {
  const s = mappingSummary(names, perClass, chosen);
  const created = tn('ann.class_map_created', s.created);
  if (!s.mapped) return created;
  const mapped = tn('ann.class_map_mapped', s.mapped, { labels: num(s.labels) });
  return s.created ? `${mapped} ${created}` : mapped;  // "0 new classes" says nothing
}
