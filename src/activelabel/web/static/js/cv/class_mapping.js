// @ts-check
/* The mapping of a model's categories to the project's classes (#650), shared by the public models and the own
 * models (#728): one row per project class with its categories as chips, a list and Add for one more (a category
 * another class has is shown, disabled, with that class) and Clear. No Ctrl needed, and the list adds nothing by
 * itself: typing or arrowing through it only moves the choice. A model with many categories (the 1000 of ImageNet,
 * #728) gets a search field in each row: the list shows only the categories that match, at most `SHOWN` of them. */
import { el, fill, icon } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';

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
  const st = { categories: categories || [], map: byClass(initial), open: false };
  const node = el('div', { class: 'md-map' });
  let rows = null;
  let line = null;
  const linked = () => projectClasses.filter((cls) => (st.map[cls] || []).length).length;
  const summary = () => t('md.mapping_summary', { n: num(linked()), total: num(projectClasses.length) });
  const owner = (category) => Object.keys(st.map).find((cls) => st.map[cls].includes(category)) || null;
  function setCategories(cls, list, focusId) {
    st.map[cls] = list;
    drawRows();
    onChange();
    const again = document.getElementById(focusId);
    if (again) again.focus();
  }
  function option(c) {
    const other = owner(c);
    return el('option', { value: c, disabled: !!other }, other ? t('md.mapping_used', { category: c, cls: other }) : c);
  }
  /* the list of a row with many categories: the matches of the search, the first free one chosen */
  function fillMatches(adder, query, mine) {
    const found = matchCategories(st.categories, query, mine);
    const more = found.length - SHOWN;
    fill(adder, el('option', { value: '' }, t(found.length ? 'md.mapping_add' : 'md.mapping_no_match')),
      ...found.slice(0, SHOWN).map(option),
      more > 0 ? el('option', { value: '', disabled: true }, t('md.mapping_more', { n: num(more) })) : null);
    const first = query.trim() ? found.slice(0, SHOWN).find((c) => !owner(c)) : null;
    adder.value = first || '';
  }
  function searchField(adder, id, cls, mine, add) {
    return el('input', { type: 'search', id: `${id}-q`, class: 'md-map-search', placeholder: t('md.mapping_search'),
      'aria-label': tn('md.mapping_search_label', st.categories.length, { cls }), autocomplete: 'off',
      oninput: (e) => fillMatches(adder, e.target.value, mine),
      onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } } });
  }
  function mapRow(cls, k) {
    const id = `${idPrefix}-${k}`;
    const mine = st.map[cls] || [];
    const many = st.categories.length > MANY;
    const adder = el('select', { id, class: 'tr-select md-map-add' });
    if (many) fillMatches(adder, '', mine);
    else fill(adder, el('option', { value: '' }, t('md.mapping_add')), ...st.categories.filter((c) => !mine.includes(c)).map(option));
    const back = many ? `${id}-q` : id;   // where the focus goes back after a change
    const add = () => { if (adder.value) setCategories(cls, [...mine, adder.value], back); else (many ? document.getElementById(back) : adder).focus(); };
    const search = many ? searchField(adder, id, cls, mine, add) : null;
    const chips = mine.length
      ? el('ul', { class: 'chips md-map-chips', 'aria-label': t('md.mapping_of', { cls }) }, ...mine.map((c) => el('li', { class: 'chip' }, c,
        el('button', { type: 'button', class: 'chip-x', 'aria-label': t('md.mapping_remove', { category: c, cls }), onclick: () => setCategories(cls, mine.filter((x) => x !== c), id) }, icon('close', 12)))))
      : el('p', { class: 'muted md-map-none' }, t('md.mapping_unused'));
    const clear = mine.length
      ? el('button', { type: 'button', class: 'btn small md-map-clear', 'aria-label': t('md.mapping_clear_label', { cls }), onclick: () => setCategories(cls, [], id) }, t('md.mapping_clear'))
      : null;
    const addBtn = el('button', { type: 'button', class: 'btn small md-map-addbtn', 'aria-label': t('md.mapping_add_label', { cls }),
      onclick: add }, t('md.mapping_add_button'));
    return el('div', { class: 'md-map-row' }, el('label', { for: back }, cls),
      el('div', { class: 'md-map-cell' }, el('div', { class: 'md-map-chipline' }, chips, clear), search, el('div', { class: 'md-map-tools' }, adder, addBtn)));
  }
  function drawRows() {
    fill(rows, ...projectClasses.map(mapRow));
    line.textContent = summary();
  }
  function draw() {
    line = el('span', null, summary());
    rows = el('div', { class: 'md-map-rows' });
    drawRows();
    const box = el('details', { class: 'md-map', open: st.open || !linked() },
      el('summary', null, line, el('span', { class: 'md-map-review' }, t('md.mapping_review'))), rows);
    box.addEventListener('toggle', () => { st.open = box.open; });
    fill(node, el('p', { class: 'hint' }, t('md.mapping_help')), box);
  }
  draw();
  return {
    node,
    /** {category: class} of every chip. */
    mapping() {
      const out = {};
      for (const [cls, froms] of Object.entries(st.map)) for (const from of froms) out[from] = cls;
      return out;
    },
    clash: () => findClash(st.map),
    /** Show other categories (another model), with their own starting mapping. */
    reset(newCategories, newInitial) {
      st.categories = newCategories || [];
      st.map = byClass(newInitial);
      draw();
    },
  };
}
