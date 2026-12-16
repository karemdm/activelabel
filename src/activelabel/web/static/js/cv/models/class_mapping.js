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

/** A name without accents, in lower case, for searching. */
const fold = (text) => String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** The categories that contain `query` (ignoring case and accents), but those in `exclude`: first those with a word
 *  that starts with it (`tiger cat` for `cat`), then the others (`oystercatcher`), each in the model's order. */
export function matchCategories(categories, query, exclude = []) {
  const q = fold(query.trim());
  const found = categories.filter((c) => !exclude.includes(c) && (!q || fold(c).includes(q)));
  const wordStart = (c) => ` ${fold(c).replace(/[^a-z0-9]+/g, ' ')}`.includes(` ${q}`);
  return q ? [...found.filter(wordStart), ...found.filter((c) => !wordStart(c))] : found;
}

/** Turn {category: class} into {class: [categories]}. */
export function byClass(mapping) {
  const out = {};
  for (const [from, to] of Object.entries(mapping || {})) (out[to] = out[to] || []).push(from);
  return out;
}

/** The first category chosen for two project classes ({category, classes}), or null. */
export function findClash(map) {
  const by = {};
  for (const [cls, froms] of Object.entries(map)) for (const from of froms) (by[from] = by[from] || []).push(cls);
  const found = Object.entries(by).find(([, classes]) => classes.length > 1);
  return found ? { category: found[0], classes: found[1] } : null;
}

/**
 * The editor. `categories`: the model's categories; `projectClasses`: the project's; `initial`: {category: class};
 * `onChange()` runs after every change; `idPrefix` names its lists (`md-map` by default).
 * Returns {node, mapping(), clash(), reset(categories, initial)}.
 */
export function mappingEditor({ categories, projectClasses, initial, onChange = () => {}, idPrefix = 'md-map' }) {
  const fm = { categories, projectClasses, initial, onChange, idPrefix };
  fm.optionFn = (c) => option(fm, c);
  fm.mapRowFn = (cls, k) => mapRow(fm, cls, k);

  mappingEditorStage1(fm);
  return {
    node: fm.node,
    /** {category: class} of every chip. */
    mapping() {
      const out = {};
      for (const [cls, froms] of Object.entries(fm.st.map)) for (const from of froms) out[from] = cls;
      return out;
    },
    clash: () => findClash(fm.st.map),
    /** Show other categories (another model), with their own starting mapping. */
    reset(newCategories, newInitial) {
      fm.st.categories = newCategories || [];
      fm.st.map = byClass(newInitial);
      draw(fm);
    },
  };
}

function mappingEditorStage1(fm) {
  fm.st = { categories: fm.categories || [], map: byClass(fm.initial), open: false };
  fm.node = el('div', { class: 'md-map' });
  fm.rows = null;
  fm.line = null;
  draw(fm);
}

function linked(fm) {
  return fm.projectClasses.filter((cls) => (fm.st.map[cls] || []).length).length;
}
function summary(fm) {
  return t('md.mapping_summary', { n: num(linked(fm)), total: num(fm.projectClasses.length) });
}
function owner(fm, category) {
  return Object.keys(fm.st.map).find((cls) => fm.st.map[cls].includes(category)) || null;
}
function setCategories(fm, cls, list, focusId) {
  fm.st.map[cls] = list;
  drawRows(fm);
  fm.onChange();
  const again = document.getElementById(focusId);
  if (again) again.focus();
}
function option(fm, c) {
  const other = owner(fm, c);
  return el('option', { value: c, disabled: !!other }, other ? t('md.mapping_used', { category: c, cls: other }) : c);
}
/* the list of a row with many categories: the matches of the search, the first free one chosen */
function fillMatches(fm, adder, query, mine) {
  const found = matchCategories(fm.st.categories, query, mine);
  const more = found.length - SHOWN;
  fill(adder, el('option', { value: '' }, t(found.length ? 'md.mapping_add' : 'md.mapping_no_match')),
    ...found.slice(0, SHOWN).map(fm.optionFn),
    more > 0 ? el('option', { value: '', disabled: true }, t('md.mapping_more', { n: num(more) })) : null);
  const first = query.trim() ? found.slice(0, SHOWN).find((c) => !owner(fm, c)) : null;
  adder.value = first || '';
}
function searchField(fm, adder, id, cls, mine, add) {
  return el('input', { type: 'search', id: `${id}-q`, class: 'md-map-search', placeholder: t('md.mapping_search'),
    'aria-label': tn('md.mapping_search_label', fm.st.categories.length, { cls }), autocomplete: 'off',
    oninput: (e) => fillMatches(fm, adder, e.target.value, mine),
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } } });
}
function mapRow(fm, cls, k) {
  const id = `${fm.idPrefix}-${k}`;
  const mine = fm.st.map[cls] || [];
  const many = fm.st.categories.length > MANY;
  const adder = el('select', { id, class: 'tr-select md-map-add' });
  if (many) fillMatches(fm, adder, '', mine);
  else fill(adder, el('option', { value: '' }, t('md.mapping_add')), ...fm.st.categories.filter((c) => !mine.includes(c)).map(fm.optionFn));
  const back = many ? `${id}-q` : id;   // where the focus goes back after a change
  const add = () => { if (adder.value) setCategories(fm, cls, [...mine, adder.value], back); else (many ? document.getElementById(back) : adder).focus(); };
  const search = many ? searchField(fm, adder, id, cls, mine, add) : null;
  const chips = mine.length
    ? el('ul', { class: 'chips md-map-chips', 'aria-label': t('md.mapping_of', { cls }) }, ...mine.map((c) => el('li', { class: 'chip' }, c,
      el('button', { type: 'button', class: 'chip-x', 'aria-label': t('md.mapping_remove', { category: c, cls }), onclick: () => setCategories(fm, cls, mine.filter((x) => x !== c), id) }, icon('close', 12)))))
    : el('p', { class: 'muted md-map-none' }, t('md.mapping_unused'));
  const clear = mine.length
    ? el('button', { type: 'button', class: 'btn small md-map-clear', 'aria-label': t('md.mapping_clear_label', { cls }), onclick: () => setCategories(fm, cls, [], id) }, t('md.mapping_clear'))
    : null;
  const addBtn = el('button', { type: 'button', class: 'btn small md-map-addbtn', 'aria-label': t('md.mapping_add_label', { cls }),
    onclick: add }, t('md.mapping_add_button'));
  return el('div', { class: 'md-map-row' }, el('label', { for: back }, cls),
    el('div', { class: 'md-map-cell' }, el('div', { class: 'md-map-chipline' }, chips, clear), search, el('div', { class: 'md-map-tools' }, adder, addBtn)));
}
function drawRows(fm) {
  fill(fm.rows, ...fm.projectClasses.map(fm.mapRowFn));
  fm.line.textContent = summary(fm);
}
function draw(fm) {
  fm.line = el('span', null, summary(fm));
  fm.rows = el('div', { class: 'md-map-rows' });
  drawRows(fm);
  const box = el('details', { class: 'md-map', open: fm.st.open || !linked(fm) },
    el('summary', null, fm.line, el('span', { class: 'md-map-review' }, t('md.mapping_review'))), fm.rows);
  box.addEventListener('toggle', () => { fm.st.open = box.open; });
  fill(fm.node, el('p', { class: 'hint' }, t('md.mapping_help')), box);
}
