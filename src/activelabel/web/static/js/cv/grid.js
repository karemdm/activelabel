// @ts-check
/* The thumbnail grid of a project's images: paged, filterable and selectable, with the editable values of a
 * regression image on its card. */
import { issueTag } from './names.js';
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
import { nf2, nf4, nfExact, num, parseNumber, t, tn, tr } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';
import { classColour } from './viewer_labels.js';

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
export async function reviewValue(projectId, img, target, accept) {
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
  const cell = el('span', { class: 'value-cell' });
  let leaving = false;   // Enter, Escape or a failed save already settled the field: the blur that follows does nothing
  const review = async (accept) => {
    if (!(await reviewValue(projectId, img, target, accept))) return;
    show();
    cell.querySelector('button').focus();
    if (saved) saved();
  };
  const show = () => {
    const found = (img.values || {})[target];
    const suggestion = found == null ? (img.suggested || {})[target] : null;
    if (suggestion) {
      cell.classList.add('is-suggested');
      fill(cell,
        el('button', { type: 'button', class: 'value-btn', title: t('grid.value_suggested', { target, model: suggestion.model || '' }), onclick: edit },
          el('span', { class: 'muted' }, `${target} `), shown(suggestion.value), el('span', { class: 'value-model' }, suggestion.model || '')),
        el('button', { type: 'button', class: 'value-act', 'data-act': 'accept', 'aria-label': t('grid.value_accept', { target }), title: t('grid.value_accept', { target }), onclick: () => review(true) }, icon('check', 14)),
        el('button', { type: 'button', class: 'value-act', 'data-act': 'reject', 'aria-label': t('grid.value_reject', { target }), title: t('grid.value_reject', { target }), onclick: () => review(false) }, icon('close', 14)));
      return;
    }
    cell.classList.remove('is-suggested');
    fill(cell, el('button', { type: 'button', class: 'value-btn', title: t('grid.value_edit', { target }), onclick: edit },
      el('span', { class: 'muted' }, `${target} `), found == null ? el('span', { class: 'muted' }, '—') : shown(found)));
  };
  const save = async (text) => {
    const clear = !text.trim();
    const number = clear ? null : parseNumber(text);
    if (!clear && !Number.isFinite(number)) { toastError(t('grid.value_invalid', { target })); return false; }
    try {
      const reply = await api('PUT', `/projects/${projectId}/images/${img.id}/values`, { json: { values: { [target]: number } } });
      img.values = reply.values;
      img.suggested = reply.suggested || {};
      if (saved) saved();
    } catch (err) { toastError(err); }
    return true;
  };
  function edit() {
    leaving = false;
    const suggestion = (img.suggested || {})[target];
    const found = (img.values || {})[target] ?? (suggestion ? suggestion.value : null);   // a suggestion is edited from its value
    const field = el('input', { type: 'text', inputmode: 'decimal', class: 'value-input', 'aria-label': t('grid.value_edit', { target }),
      value: found == null ? '' : nfExact.format(found), autocomplete: 'off' });
    const finish = async (keep) => {
      if (leaving) return;
      leaving = true;
      if (keep && !(await save(field.value))) { leaving = false; field.focus(); return; }
      show();
      cell.querySelector('button').focus();
    };
    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    /* leaving a field unchanged saves nothing: a suggestion stays a suggestion until accepted or typed over (#712) */
    const typed = field.value;
    field.addEventListener('blur', () => {
      if (leaving) return;
      leaving = true;
      if (field.value === typed) show(); else save(field.value).then(show);
    });
    fill(cell, el('span', { class: 'muted' }, `${target} `), field);
    field.focus();
    field.select();
  }
  show();
  return cell;
}

/** The values of a regression image on its card, one editable cell per target (nothing for other project types). */
export const valueLine = (projectId, img, targets, saved) => (targets && targets.length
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
 * @param {string[]} classes The classes of the project, for the colours.
 * @returns {HTMLElement|null} The line, or null for an image without labels.
 */
function infoLine(img, classes) {
  const names = img.classes || [];
  if (!img.labels && !names.length) return null;
  return el('span', { class: 'thumb-info' },
    ...names.map((c) => el('span', { class: 'gf-dot', style: `background:${classColour(classes, c)}`, title: c, 'aria-hidden': 'true' })),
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
 * the project (the gallery), a card also shows its labels and a flag when it has a curation issue (#863).
 * @param {{projectId: number, query: function(): object, selectable?: boolean, onSelect?: function(*): void,
 *   onOpen?: function(object[], number, object): void, targets?: (function(): string[])|null,
 *   onValue?: function(): void, onLoad?: function(number, *): void, decorate?: function(HTMLElement, *): void,
 *   classes?: (function(): string[])|null}} options
 *   What the grid shows and tells.
 * @returns {*} The grid: its `node`, `selected`, `reload` and the other handles.
 */
export function imageGrid({ projectId, query, selectable = false, onSelect, onOpen, targets = null, onValue, onLoad, decorate, classes = null }) {
  const showUniqueness = () => String(query().sort || '').startsWith('uniqueness') || query().uniqueBelow != null;  // the value on the card only when it is what the grid is about
  const showSuggestion = () => !!query().zeroShot;   // the zero-shot class on the card while the grid shows one class (#624)
  const selected = new Set();
  const items = [];
  let total = 0;
  let facets = null;   // images per value of each side filter, when the query asks (#863)
  let token = 0;  // only the latest request may draw: a filter change while one is in flight wins
  const list = el('ul', { class: 'thumb-grid' });
  const info = el('p', { class: 'muted grid-info', 'aria-live': 'polite' });
  const pager = el('nav', { class: 'pager', 'aria-label': t('grid.pages') });
  const node = el('div', { class: 'grid-wrap' }, info, list, pager);
  /* pages of a fixed size: the page never grows without limit, even with thousands of images */
  const SIZES = [60, 120, 240];
  let size = SIZES[0];
  try { size = SIZES.includes(Number(localStorage.getItem('al-page-size'))) ? Number(localStorage.getItem('al-page-size')) : size; } catch (e) { /* no storage */ }
  let page = 0;

  const fire = () => onSelect && onSelect(selected);
  let anchor = null;      // the card marked last on this page: Shift+click marks from there (#863)
  let shiftNext = false;  // the click that changes a checkbox was made with Shift
  /** Marks the card at `index` as `on`; with `range`, every card from the one marked last too. */
  function pick(index, on, range) {
    const cards = [...list.children];
    const from = range && anchor !== null ? Math.min(anchor, index) : index;
    const to = range && anchor !== null ? Math.max(anchor, index) : index;
    for (let i = from; i <= to; i += 1) {
      const li = /** @type {HTMLElement} */ (cards[i]);
      if (!li) continue;
      if (on) selected.add(li.dataset.id); else selected.delete(li.dataset.id);
      li.classList.toggle('is-selected', on);
      const cb = /** @type {HTMLInputElement|null} */ (li.querySelector('input[type=checkbox]'));
      if (cb) cb.checked = on;
    }
    anchor = index;
    list.classList.toggle('selecting', selected.size > 0);
    fire();
  }
  /* the arrow keys move between the cards; space marks the card in focus, Enter opens it */
  list.addEventListener('keydown', (e) => {
    const target = /** @type {HTMLElement} */ (e.target);
    const button = target && target.closest ? target.closest('.thumb-btn') : null;
    if (!button) return;
    const cards = [...list.children];
    const index = cards.indexOf(button.closest('.thumb'));
    if (e.key === ' ' && selectable) {
      e.preventDefault();
      pick(index, !selected.has(/** @type {HTMLElement} */ (cards[index]).dataset.id), e.shiftKey);
      return;
    }
    const next = neighbour(index, e.key, cards.length, columnsOf(list));
    if (next === null) return;
    e.preventDefault();
    /** @type {HTMLElement} */ (cards[next].querySelector('.thumb-btn')).focus();
  });
  /** What the lightbox needs to go on past this page: where the page is, the same filter frozen as it is now (a
   *  filter change meanwhile does not skip images), and what to do when it closes (#851). */
  const openingAt = () => {
    const q = query();
    const pageSize = size;
    return {
      offset: page * size, total, size: pageSize, onClose: showAt,
      fetchPage: async (offset) => {
        const data = await api('GET', `/projects/${projectId}/images?${filterParams(q, offset, pageSize)}`);
        return { items: data.items || [], total: data.total || 0 };
      },
    };
  };
  /** Takes the grid to the page of the image the lightbox showed last and puts focus on its thumbnail. */
  async function showAt({ position, id }) {
    const target = Math.floor(position / size);
    if (target !== page) { page = target; await load(false); }
    const thumb = [...list.children].find((li) => li.dataset.id === id);
    if (thumb) thumb.querySelector('.thumb-btn').focus();
  }
  const card = (img, index) => {
    const box = selectable
      ? el('label', { class: 'thumb-check' },
          el('input', {
            type: 'checkbox',
            'aria-label': t('grid.select', { name: img.name }),
            checked: selected.has(img.id),
            onclick: (e) => { shiftNext = e.shiftKey; },
            onchange: (e) => {
              pick(index, e.target.checked, shiftNext);
              shiftNext = false;
            },
          }))
      : null;
    const li = el('li', { class: `thumb${selected.has(img.id) ? ' is-selected' : ''}`, 'data-id': img.id },
      el('button', { type: 'button', class: 'thumb-btn', title: img.name, onclick: () => onOpen && onOpen(items, index, openingAt()) },
        el('img', { src: `/api/projects/${projectId}/images/${img.id}/thumb`, alt: '', loading: 'lazy', width: '160', height: '160' }),
        classes && (img.issues || []).length ? el('span', { class: 'thumb-flag', 'aria-hidden': 'true' }, icon('warning', 14)) : null),
      box,
      el('div', { class: 'thumb-meta' },
        el('span', { class: 'thumb-name', title: img.name }, img.name),
        classes ? infoLine(img, classes() || []) : null,
        valueLine(projectId, img, targets && targets(), onValue),
        (img.issues || []).length
          ? el('span', { class: 'thumb-tags' }, ...img.issues.map((i) => el('span', { class: `tag tag-${i}`, title: tr(`issue.${i}.help`, '') }, issueTag(i))))
          : null,
        typeof img.uniqueness === 'number' && showUniqueness()
          ? el('span', { class: 'thumb-uniq', title: t('uniq.value_help') }, t('uniq.value', { value: score(img.uniqueness) }))
          : null,
        img.zero_shot && showSuggestion()
          ? el('span', { class: 'thumb-uniq', title: t('ts.card_help') }, t('ts.card', { label: img.zero_shot.label, confidence: `${num(Math.round(img.zero_shot.confidence * 100))}%` }))
          : null,
        img.duplicate_of_name
          ? el('span', { class: 'thumb-dup', title: img.duplicate_of_name }, t('cur.duplicate_of', { name: img.duplicate_of_name }))
          : null));
    return li;
  };

  function renderPager() {
    const pages = Math.max(1, Math.ceil(total / size));
    const go = (p) => { if (p >= 0 && p < pages && p !== page) { page = p; load(false); node.scrollIntoView({ block: 'start' }); } };
    const btn = (label, p, opts = {}) => el('button', {
      type: 'button', class: `btn small${p === page && opts.current ? ' current' : ''}`,
      disabled: opts.disabled || false, 'aria-current': p === page && opts.current ? 'page' : null,
      'aria-label': opts.aria || null, onclick: () => go(p),
    }, label);
    const numbers = [];
    const shown = new Set([0, pages - 1, page - 1, page, page + 1].filter((p) => p >= 0 && p < pages));
    let last = -1;
    [...shown].sort((a, b) => a - b).forEach((p) => {
      if (last >= 0 && p - last > 1) numbers.push(el('span', { class: 'muted' }, '…'));
      numbers.push(btn(num(p + 1), p, { current: true }));
      last = p;
    });
    const sizeSelect = el('select', { 'aria-label': t('grid.per_page'), onchange: (e) => {
      size = Number(e.target.value);
      try { localStorage.setItem('al-page-size', String(size)); } catch (err) { /* no storage */ }
      page = 0; load(false);
    } }, ...SIZES.map((n) => el('option', { value: String(n), selected: n === size }, num(n))));
    fill(pager,
      total > size ? el('span', { class: 'pager-pages' },
        btn('‹', page - 1, { disabled: page === 0, aria: t('grid.prev') }), ...numbers,
        btn('›', page + 1, { disabled: page >= pages - 1, aria: t('grid.next') })) : el('span'),
      total > SIZES[0] ? el('label', { class: 'pager-size' }, t('grid.per_page'), sizeSelect) : el('span'));
  }

  async function load(reset) {
    const mine = ++token;
    if (reset) { page = 0; selected.clear(); fire(); }
    const q = query();
    const params = filterParams(q, page * size, size);
    try {
      const data = await api('GET', `/projects/${projectId}/images?${params}`);
      if (mine !== token) return;
      total = data.total || 0;
      facets = data.facets || null;
      if (page > 0 && page * size >= total) { page = Math.max(0, Math.ceil(total / size) - 1); return await load(false); }
      items.length = 0;
      fill(list);
      anchor = null;
      list.classList.toggle('selecting', selected.size > 0);
      (data.items || []).forEach((img, i) => {
        items.push(img);
        const li = card(img, i);
        list.appendChild(li);
        if (decorate) decorate(li, img);
      });
    } catch (err) {
      if (mine === token) toastError(err);
      return;
    }
    const from = page * size + 1;
    info.textContent = items.length
      ? t('grid.range', { from: num(from), to: num(from + items.length - 1), total: num(total) })
      : (query().emptyText || t('grid.empty'));
    renderPager();
    if (onLoad) onLoad(total, facets);
  }

  /** Ids of every image of the current filter, in one request that answers only the ids (#855); null when the
   *  filter changed while it was on its way, so the selection of an old filter is never applied. */
  async function allIds() {
    const mine = token;
    const params = filterParams(query(), 0, 1);
    params.set('ids_only', 'true');
    const data = await api('GET', `/projects/${projectId}/images?${params}`);
    return mine === token ? (data.ids || []) : null;
  }

  const setSelected = (ids) => {
    selected.clear();
    ids.forEach((id) => selected.add(id));
    anchor = null;
    list.classList.toggle('selecting', selected.size > 0);
    list.querySelectorAll('.thumb').forEach((li) => {
      const on = selected.has(li.dataset.id);
      li.classList.toggle('is-selected', on);
      const cb = li.querySelector('input[type=checkbox]');
      if (cb) cb.checked = on;
    });
    fire();
  };

  return { node, reload: () => load(true), selected, allIds, setSelected, items: () => items };
}
