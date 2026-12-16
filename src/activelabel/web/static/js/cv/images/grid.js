// @ts-check
/* The thumbnail grid of a project's images: paged, filterable and selectable, with the editable values of a
 * regression image on its card. */
import { issueTag } from '../common/names.js';
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { nf2, nf4, nfExact, num, parseNumber, t, tn, tr } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';
import { findingIcon } from './thumb_finding.js';
import { classColour } from '../common/class_colors.js';

const SIZES = [60, 120, 240];

/** A uniqueness score (0 to 1) as the person reads it: two decimals (the lightbox shows it too). */
export const score = (value) => nf2.format(value);

/** The query string of one page of the grid: `q` is what query() returns. */
function filterParams(q, offset, limit) {
  const params = new URLSearchParams({ status: q.status || 'active', offset: String(offset), limit: String(limit) });
  if (q.issue) params.set('issue', q.issue);
  if (q.ids) params.set('ids', q.ids.join(','));
  if (q.similar) params.set('similar_to', q.similar);  // #613
  if (q.textQuery) params.set('text_query', q.textQuery);  // #624: the images of the last text search, best first
  if (q.textQuery && q.textCount) params.set('text_count', String(q.textCount));
  if (q.zeroShot) params.set('zero_shot', q.zeroShot);      // the images suggested this class, most confident first
  if (q.task != null) params.set('task', String(q.task));
  if (q.job != null) params.set('job', String(q.job));
  if (q.dataset) {
    params.set('dataset', String(q.dataset.n));
    if (q.dataset.fold != null) params.set('fold', String(q.dataset.fold)); else if (q.dataset.part) params.set('part', q.dataset.part);
  }
  if (q.sort) params.set('sort', q.sort);                          // uniqueness_desc | uniqueness_asc (#667)
  if (q.uniqueBelow != null) params.set('unique_below', String(q.uniqueBelow));
  if (q.group != null) params.set('group', String(q.group));       // a group of the similarity map; -1: no group
  if (q.drawn) params.set('drawn', q.drawn);       // a group drawn on the similarity map (#1290)
  if (q.name) params.set('name', q.name);                         // part of a file name (#1396)
  if (q.annotated) params.set('annotated', q.annotated);          // the side filters of the gallery (#863)
  if (q.classes && q.classes.length) params.set('classes', q.classes.join(','));
  if (q.size && q.size.length) params.set('size', q.size.join(','));
  if (q.objectsMin != null) params.set('objects_min', String(q.objectsMin));
  if (q.objectsMax != null) params.set('objects_max', String(q.objectsMax));
  if (q.facets) params.set('facets', 'true');                     // images per value of each side filter
  return params;
}


/** A regression value as people read it: up to four decimals, in the decimal sign of the language (#619). */
export const shown = (value) => nf4.format(value);

/** Accepts (`accept` true) or rejects the value a model suggested for one target of one image (#712): `img.values` and
 *  `img.suggested` are updated when the server agrees. Returns whether it did. */
async function reviewValue(projectId, img, target, accept) {
  const suggestion = (img.suggested || {})[target];
  if (!suggestion) return false;
  try {
    await api('POST', `/projects/${projectId}/preannotations/${accept ? 'accept' : 'reject'}`, { json: { images: [img.id], classes: [target] } });
  } catch (err) { toastError(err); return false; }
  const rest = { ...img.suggested };
  delete rest[target];
  img.suggested = rest;
  if (accept) img.values = { ...(img.values || {}), [target]: suggestion.value };
  return true;
}

/** One value of a regression image on its card: a button that becomes a number field when clicked (Enter or leaving
 *  the field saves it, Escape cancels, an empty field clears the value). A value a model suggested (#712) is shown apart,
 *  with its model and buttons to accept or reject it; editing it saves the person's value. `img.values` and
 *  `img.suggested` are kept up to date. */
function valueCell(projectId, img, target, saved) {
  const fm = { projectId, img, target, saved };
  fm.editFn = () => edit(fm);
  fm.showFn = () => show(fm);

  valueCellStage1(fm);
  return fm.cell;
}

function valueCellStage1(fm) {
  fm.cell = el('span', { class: 'value-cell' });
  fm.leaving = false; // Enter, Escape or a failed save already settled the field: the blur that follows does nothing
  show(fm);
}

async function review(fm, accept) {
  if (!(await reviewValue(fm.projectId, fm.img, fm.target, accept))) return;
  show(fm);
  fm.cell.querySelector('button').focus();
  if (fm.saved) fm.saved();
}
function show(fm) {
  const found = (fm.img.values || {})[fm.target];
  const suggestion = found == null ? (fm.img.suggested || {})[fm.target] : null;
  if (suggestion) {
    fm.cell.classList.add('is-suggested');
    fill(fm.cell,
      el('button', { type: 'button', class: 'value-btn', title: t('grid.value_suggested', { target: fm.target, model: suggestion.model || '' }), onclick: fm.editFn },
        el('span', { class: 'muted' }, `${fm.target} `), shown(suggestion.value), el('span', { class: 'value-model' }, suggestion.model || '')),
      el('button', { type: 'button', class: 'value-act', 'data-act': 'accept', 'aria-label': t('grid.value_accept', { target: fm.target }), title: t('grid.value_accept', { target: fm.target }), onclick: () => review(fm, true) }, icon('check', 14)),
      el('button', { type: 'button', class: 'value-act', 'data-act': 'reject', 'aria-label': t('grid.value_reject', { target: fm.target }), title: t('grid.value_reject', { target: fm.target }), onclick: () => review(fm, false) }, icon('close', 14)));
    return;
  }
  fm.cell.classList.remove('is-suggested');
  fill(fm.cell, el('button', { type: 'button', class: 'value-btn', title: t('grid.value_edit', { target: fm.target }), onclick: fm.editFn },
    el('span', { class: 'muted' }, `${fm.target} `), found == null ? el('span', { class: 'muted' }, '—') : shown(found)));
}
async function save(fm, text) {
  const clear = !text.trim();
  const number = clear ? null : parseNumber(text);
  if (!clear && !Number.isFinite(number)) { toastError(t('grid.value_invalid', { target: fm.target })); return false; }
  try {
    const reply = await api('PUT', `/projects/${fm.projectId}/images/${fm.img.id}/values`, { json: { values: { [fm.target]: number } } });
    fm.img.values = reply.values;
    fm.img.suggested = reply.suggested || {};
    if (fm.saved) fm.saved();
  } catch (err) { toastError(err); }
  return true;
}
function edit(fm) {
  fm.leaving = false;
  const suggestion = (fm.img.suggested || {})[fm.target];
  const found = (fm.img.values || {})[fm.target] ?? (suggestion ? suggestion.value : null);   // a suggestion is edited from its value
  const field = el('input', { type: 'text', inputmode: 'decimal', class: 'value-input', 'aria-label': t('grid.value_edit', { target: fm.target }),
    value: found == null ? '' : nfExact.format(found), autocomplete: 'off' });
  const finish = async (keep) => {
    if (fm.leaving) return;
    fm.leaving = true;
    if (keep && !(await save(fm, field.value))) { fm.leaving = false; field.focus(); return; }
    show(fm);
    fm.cell.querySelector('button').focus();
  };
  field.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  /* leaving a field unchanged saves nothing: a suggestion stays a suggestion until accepted or typed over (#712) */
  const typed = field.value;
  field.addEventListener('blur', () => {
    if (fm.leaving) return;
    fm.leaving = true;
    if (field.value === typed) show(fm); else save(fm, field.value).then(fm.showFn);
  });
  fill(fm.cell, el('span', { class: 'muted' }, `${fm.target} `), field);
  field.focus();
  field.select();
}

/** The values of a regression image on its card, one editable cell per target (nothing for other project types). */
const valueLine = (projectId, img, targets, saved) => (targets && targets.length
  ? el('span', { class: 'thumb-values' }, ...targets.map((target) => valueCell(projectId, img, target, saved)))
  : null);

/**
 * The card the arrow keys go to in a grid of `count` cards laid out in `columns` columns (#863): left and right go
 * one card, up and down one row, Home and End to the first and the last card.
 * @param {number} index The card in focus.
 * @param {string} key The key pressed.
 * @param {number} count The number of cards.
 * @param {number} columns The cards in one row.
 * @returns {number|null} The card to focus, or null when the key does not move (or there is no card there).
 */
export function neighbour(index, key, count, columns) {
  /** @type {Record<string, number>} */
  const steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns, Home: -index, End: count - 1 - index };
  const step = steps[key];
  if (step === undefined || index < 0) return null;
  const next = index + step;
  return next >= 0 && next < count && next !== index ? next : null;
}

/**
 * The cards in the first row of a grid: its number of columns as drawn.
 * @param {HTMLElement} list The grid.
 * @returns {number} The columns (1 at least).
 */
function columnsOf(list) {
  const cards = /** @type {HTMLElement[]} */ ([...list.children]);
  if (!cards.length) return 1;
  const top = cards[0].offsetTop;
  const second = cards.findIndex((li) => li.offsetTop !== top);
  return second > 0 ? second : cards.length;
}

/**
 * The objects of an image on its gallery card (#863): a dot in the colour of each class it has (classification) and
 * how many labels it has.
 * @param {*} img The image.
 * @param {{classes: string[], class_colors: Record<string, string>}} project The classes of the project and their colours.
 * @returns {HTMLElement|null} The line, or null for an image without labels.
 */
function infoLine(img, project) {
  const names = img.classes || [];
  if (!img.labels && !names.length) return null;
  return el('span', { class: 'thumb-info' },
    ...names.map((c) => {
      const { color, dashed } = classColour(project, c);
      return el('span', { class: `gf-dot${dashed ? ' is-repeat' : ''}`, style: `background:${color}`, title: c, 'aria-hidden': 'true' });
    }),
    names.length ? el('span', { class: 'sr-only' }, names.join(', ')) : null,
    img.labels ? el('span', { class: 'thumb-count' }, tn('gal.labels_n', img.labels, { n: num(img.labels) })) : null);
}

/**
 * Paged grid of thumbnails. `query()` returns {status, issue, sort, uniqueBelow, group}. With `selectable`, every card
 * has a checkbox and `selected` (a Set of ids) is kept up to date; Shift+click marks every card from the one marked
 * last, and space marks the card in focus (#863). The arrow keys move between the cards. In a regression project `targets()` names its targets and
 * every card shows an editable value for each (#619); `onValue()` is called after one is saved; `onLoad(total,
 * facets)` after a page is drawn, with the number of images of the filter and its facets when the query asks (#863);
 * `decorate(card, image)` after each card is in the grid (the gallery draws the labels over it). Given the classes of
 * the project (the gallery) and the colour each was given (`colors`), a card also shows its labels and a flag when it has a curation issue (#863).
 * @param {{projectId: number, query: function(): object, selectable?: boolean, onSelect?: function(*): void,
 *   onOpen?: function(object[], number, object): void, targets?: (function(): string[])|null,
 *   onValue?: function(): void, onLoad?: function(number, *): void, decorate?: function(HTMLElement, *): void,
 *   classes?: (function(): string[])|null, colors?: (function(): Record<string, string>)|null}} options
 *   What the grid shows and tells.
 * @returns {*} The grid: its `node`, `selected`, `reload` and the other handles.
 */
export function imageGrid({ projectId, query, selectable = false, onSelect, onOpen, targets = null, onValue, onLoad, decorate, classes = null, colors = null }) {
  const fm = { projectId, query, selectable, onSelect, onOpen, targets, onValue, onLoad, decorate, classes, colors };
  fm.showAtFn = (...args) => showAt(fm, ...args);
  fm.allIdsFn = () => allIds(fm);
  fm.setSelectedFn = (ids) => setSelected(fm, ids);

  imageGridStage1(fm);
  return { node: fm.node, reload: () => load(fm, true), selected: fm.selected, allIds: fm.allIdsFn, setSelected: fm.setSelectedFn, items: () => fm.items };
}

function imageGridStage1(fm) {
  fm.selected = new Set();
  fm.items = [];
  fm.total = 0;
  fm.facets = null; // images per value of each side filter, when the query asks (#863)
  fm.token = 0; // only the latest request may draw: a filter change while one is in flight wins
  fm.list = el('ul', { class: 'thumb-grid' });
  fm.info = el('p', { class: 'muted grid-info', 'aria-live': 'polite' });
  fm.pager = el('nav', { class: 'pager', 'aria-label': t('grid.pages') });
  fm.node = el('div', { class: 'grid-wrap' }, fm.info, fm.list, fm.pager);
  /* pages of a fixed size: the page never grows without limit, even with thousands of images */
  fm.size = SIZES[0];
  try { fm.size = SIZES.includes(Number(localStorage.getItem('al-page-size'))) ? Number(localStorage.getItem('al-page-size')) : fm.size; } catch (e) { /* no storage */ }
  fm.page = 0;
  fm.anchor = null; // the card marked last on this page: Shift+click marks from there (#863)
  fm.shiftNext = false; // the click that changes a checkbox was made with Shift
  /* the arrow keys move between the cards; space marks the card in focus, Enter opens it */
  fm.list.addEventListener('keydown', (e) => {
    const target = /** @type {HTMLElement} */ (e.target);
    const button = target && target.closest ? target.closest('.thumb-btn') : null;
    if (!button) return;
    const cards = [...fm.list.children];
    const index = cards.indexOf(button.closest('.thumb'));
    if (e.key === ' ' && fm.selectable) {
      e.preventDefault();
      pick(fm, index, !fm.selected.has(/** @type {HTMLElement} */ (cards[index]).dataset.id), e.shiftKey);
      return;
    }
    const next = neighbour(index, e.key, cards.length, columnsOf(fm.list));
    if (next === null) return;
    e.preventDefault();
    /** @type {HTMLElement} */ (cards[next].querySelector('.thumb-btn')).focus();
  });
}

function showUniqueness(fm) {
  return String(fm.query().sort || '').startsWith('uniqueness') || fm.query().uniqueBelow != null;
} // the value on the card only when it is what the grid is about
function showSuggestion(fm) {
  return !!fm.query().zeroShot;
} // the zero-shot class on the card while the grid shows one class (#624)
function fire(fm) {
  return fm.onSelect && fm.onSelect(fm.selected);
}
/** Marks the card at `index` as `on`; with `range`, every card from the one marked last too. */
function pick(fm, index, on, range) {
  const cards = [...fm.list.children];
  const from = range && fm.anchor !== null ? Math.min(fm.anchor, index) : index;
  const to = range && fm.anchor !== null ? Math.max(fm.anchor, index) : index;
  for (let i = from; i <= to; i += 1) {
    const li = /** @type {HTMLElement} */ (cards[i]);
    if (!li) continue;
    if (on) fm.selected.add(li.dataset.id); else fm.selected.delete(li.dataset.id);
    li.classList.toggle('is-selected', on);
    const cb = /** @type {HTMLInputElement|null} */ (li.querySelector('input[type=checkbox]'));
    if (cb) cb.checked = on;
  }
  fm.anchor = index;
  fm.list.classList.toggle('selecting', fm.selected.size > 0);
  fire(fm);
}
/** What the lightbox needs to go on past this page: where the page is, the same filter frozen as it is now (a
 *  filter change meanwhile does not skip images), and what to do when it closes (#851). */
function openingAt(fm) {
  const q = fm.query();
  const pageSize = fm.size;
  return {
    offset: fm.page * fm.size, total: fm.total, size: pageSize, onClose: fm.showAtFn,
    fetchPage: async (offset) => {
      const data = await api('GET', `/projects/${fm.projectId}/images?${filterParams(q, offset, pageSize)}`);
      return { items: data.items || [], total: data.total || 0 };
    },
  };
}
/** Takes the grid to the page of the image the lightbox showed last and puts focus on its thumbnail. */
async function showAt(fm, { position, id }) {
  const target = Math.floor(position / fm.size);
  if (target !== fm.page) { fm.page = target; await load(fm, false); }
  const thumb = [...fm.list.children].find((li) => li.dataset.id === id);
  if (thumb) thumb.querySelector('.thumb-btn').focus();
}
function card(fm, img, index) {
  const box = fm.selectable
    ? el('label', { class: 'thumb-check' },
        el('input', {
          type: 'checkbox',
          'aria-label': t('grid.select', { name: img.name }),
          checked: fm.selected.has(img.id),
          onclick: (e) => { fm.shiftNext = e.shiftKey; },
          onchange: (e) => {
            pick(fm, index, e.target.checked, fm.shiftNext);
            fm.shiftNext = false;
          },
        }))
    : null;
  const li = el('li', { class: `thumb${fm.selected.has(img.id) ? ' is-selected' : ''}`, 'data-id': img.id },
    el('button', { type: 'button', class: 'thumb-btn', title: img.name, onclick: () => fm.onOpen && fm.onOpen(fm.items, index, openingAt(fm)) },
      el('img', { src: `/api/projects/${fm.projectId}/images/${img.id}/thumb`, alt: '', loading: 'lazy', width: '160', height: '160' }),
      fm.classes ? findingIcon(img.issues) : null),
    box,
    el('div', { class: 'thumb-meta' },
      el('span', { class: 'thumb-name', title: img.name }, img.name),
      fm.classes ? infoLine(img, { classes: fm.classes() || [], class_colors: fm.colors ? fm.colors() : {} }) : null,
      valueLine(fm.projectId, img, fm.targets && fm.targets(), fm.onValue),
      !fm.classes && (img.issues || []).length
        ? el('span', { class: 'thumb-tags' }, ...img.issues.map((i) => el('span', { class: `tag tag-${i}`, title: tr(`issue.${i}.help`, '') }, issueTag(i))))
        : null,
      typeof img.uniqueness === 'number' && showUniqueness(fm)
        ? el('span', { class: 'thumb-uniq', title: t('uniq.value_help') }, t('uniq.value', { value: score(img.uniqueness) }))
        : null,
      img.zero_shot && showSuggestion(fm)
        ? el('span', { class: 'thumb-uniq', title: t('ts.card_help') }, t('ts.card', { label: img.zero_shot.label, confidence: `${num(Math.round(img.zero_shot.confidence * 100))}%` }))
        : null,
      img.duplicate_of_name
        ? el('span', { class: 'thumb-dup', title: img.duplicate_of_name }, t('cur.duplicate_of', { name: img.duplicate_of_name }))
        : null));
  return li;
}
function renderPager(fm) {
  const pages = Math.max(1, Math.ceil(fm.total / fm.size));
  const go = (p) => { if (p >= 0 && p < pages && p !== fm.page) { fm.page = p; load(fm, false); fm.node.scrollIntoView({ block: 'start' }); } };
  const btn = (label, p, opts = {}) => el('button', {
    type: 'button', class: `btn small${p === fm.page && opts.current ? ' current' : ''}`,
    disabled: opts.disabled || false, 'aria-current': p === fm.page && opts.current ? 'page' : null,
    'aria-label': opts.aria || null, onclick: () => go(p),
  }, label);
  const numbers = [];
  const shown = new Set([0, pages - 1, fm.page - 1, fm.page, fm.page + 1].filter((p) => p >= 0 && p < pages));
  let last = -1;
  [...shown].sort((a, b) => a - b).forEach((p) => {
    if (last >= 0 && p - last > 1) numbers.push(el('span', { class: 'muted' }, '…'));
    numbers.push(btn(num(p + 1), p, { current: true }));
    last = p;
  });
  const sizeSelect = el('select', { 'aria-label': t('grid.per_page'), onchange: (e) => {
    fm.size = Number(e.target.value);
    try { localStorage.setItem('al-page-size', String(fm.size)); } catch (err) { /* no storage */ }
    fm.page = 0; load(fm, false);
  } }, ...SIZES.map((n) => el('option', { value: String(n), selected: n === fm.size }, num(n))));
  fill(fm.pager,
    fm.total > fm.size ? el('span', { class: 'pager-pages' },
      btn('‹', fm.page - 1, { disabled: fm.page === 0, aria: t('grid.prev') }), ...numbers,
      btn('›', fm.page + 1, { disabled: fm.page >= pages - 1, aria: t('grid.next') })) : el('span'),
    fm.total > SIZES[0] ? el('label', { class: 'pager-size' }, t('grid.per_page'), sizeSelect) : el('span'));
}
async function load(fm, reset) {
  const mine = ++fm.token;
  if (reset) { fm.page = 0; fm.selected.clear(); fire(fm); }
  const q = fm.query();
  const params = filterParams(q, fm.page * fm.size, fm.size);
  try {
    const data = await api('GET', `/projects/${fm.projectId}/images?${params}`);
    if (mine !== fm.token) return;
    fm.total = data.total || 0;
    fm.facets = data.facets || null;
    if (fm.page > 0 && fm.page * fm.size >= fm.total) { fm.page = Math.max(0, Math.ceil(fm.total / fm.size) - 1); return await load(fm, false); }
    fm.items.length = 0;
    fill(fm.list);
    fm.anchor = null;
    fm.list.classList.toggle('selecting', fm.selected.size > 0);
    fm.list.classList.toggle('finding-filtered', !!q.issue);   // #1335: the finding icon shows on every card
    (data.items || []).forEach((img, i) => {
      fm.items.push(img);
      const li = card(fm, img, i);
      fm.list.appendChild(li);
      if (fm.decorate) fm.decorate(li, img);
    });
  } catch (err) {
    if (mine === fm.token) toastError(err);
    return;
  }
  const from = fm.page * fm.size + 1;
  fm.info.textContent = fm.items.length
    ? t('grid.range', { from: num(from), to: num(from + fm.items.length - 1), total: num(fm.total) })
    : (fm.query().emptyText || t('grid.empty'));
  renderPager(fm);
  if (fm.onLoad) fm.onLoad(fm.total, fm.facets);
}
/** Ids of every image of the current filter, in one request that answers only the ids (#855); null when the
 *  filter changed while it was on its way, so the selection of an old filter is never applied. */
async function allIds(fm) {
  const mine = fm.token;
  const params = filterParams(fm.query(), 0, 1);
  params.set('ids_only', 'true');
  const data = await api('GET', `/projects/${fm.projectId}/images?${params}`);
  return mine === fm.token ? (data.ids || []) : null;
}
function setSelected(fm, ids) {
  fm.selected.clear();
  ids.forEach((id) => fm.selected.add(id));
  fm.anchor = null;
  fm.list.classList.toggle('selecting', fm.selected.size > 0);
  fm.list.querySelectorAll('.thumb').forEach((li) => {
    const on = fm.selected.has(li.dataset.id);
    li.classList.toggle('is-selected', on);
    const cb = li.querySelector('input[type=checkbox]');
    if (cb) cb.checked = on;
  });
  fire(fm);
}
