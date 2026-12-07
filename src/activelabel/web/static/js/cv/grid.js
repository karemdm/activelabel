// @ts-check
/* The thumbnail grid of a project's images (paged, filterable, selectable) and the lightbox that opens one. */
import { breakableName, issueTag } from './names.js';
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtBytes, nf1, nf2, nf4, nfExact, num, parseNumber, t, tn, tr } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';
import { keypointEditor } from './keypoint_editor.js';
import { classColour, followImage, mountAnnotations } from './viewer_labels.js';
import { MAX_ZOOM, ZOOM_STEP, zoomable } from './zoom.js';

/** A uniqueness score (0 to 1) as the person reads it: two decimals. */
const score = (value) => nf2.format(value);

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

let lightbox = null;  // one lightbox dialog, reused

/** The position the lightbox says ("9 of 105"): `items` is one page of the grid, which starts at `offset` among
 *  `total` images (all of them when `total` is not given). */
export const lightboxPosition = (offset, index, count, total = null) => ({ n: (offset || 0) + index + 1, total: total ?? count });
const lightboxPositionText = (offset, index, count, total) => {
  const p = lightboxPosition(offset, index, count, total);
  return { n: num(p.n), total: num(p.total) };
};

/** Opens image `index` of `items` in the lightbox, which says its position (`offset` and `total` place the page in
 *  the whole list) and the name of its Task. With `fetchPage(offset)` (answers `{items, total}` for the filter the
 *  grid had when it opened) the window goes on past the page, `size` images at a time (#851), and `onClose` gets
 *  `{position, id}` of the image shown last. `edit(img)`, when given, adds "Edit in FiftyOne" for that image
 *  (the App opens on it, ready to edit); it is left out for an excluded image. `similar(img)`, when given, adds
 *  "Show similar" (#613): the images closest to it on the similarity map. `changed()`, when given, adds
 *  Exclude / Include (the exclude and restore calls of the Curation step) and is called after one is done, and when
 *  the window closes after points were saved. `points` adds "Edit points" (a keypoints project, #807): the points
 *  of the image become draggable and each change is saved at once (see keypoint_editor.js); `editing` opens the
 *  window with it on (the link of "Editar no ActiveLabel" in the FiftyOne App). */
export function openLightbox(projectId, pageItems, index, { edit = null, similar = null, offset = 0, total = null, changed = null, points = false, editing = false, fetchPage = null, size = 0, onClose = null } = {}) {
  let items = pageItems.slice();   // the grid redraws its own list when the filter changes: the window keeps this page
  let start = offset;              // where `items` begin among the `count` images of the filter
  let count = total ?? items.length;
  let turning = false;             // a neighbour page is being read
  if (!lightbox) {
    lightbox = el('dialog', { class: 'lightbox', 'aria-label': t('lightbox.title') });
    document.body.appendChild(lightbox);
    lightbox.addEventListener('click', (e) => { if (e.target === lightbox) lightbox.close(); });
  }
  let i = index;
  let reading = null;  // the request for the labels of the image shown (or its point editor): one per image opened
  let editingPoints = points && editing;   // the point editor stays on from one image to the next
  let pointsSaved = false;
  let zoom = null;   // the zoom of the image shown (none while its points are edited): the buttons and the keys use it
  const atStart = () => i === 0 && (!fetchPage || start === 0);
  const atEnd = () => i >= items.length - 1 && (!fetchPage || start + items.length >= count);
  /** Moves one image; past the end of the page it reads the neighbour page of the same filter (#851). */
  function go(step) {
    const next = i + step;
    if (next >= 0 && next < items.length) { i = next; draw(step < 0 ? 'prev' : 'next'); return Promise.resolve(); }
    return fetchPage && !turning ? turn(step) : Promise.resolve();
  }
  async function turn(step) {
    const pageSize = size || items.length;
    const from = step > 0 ? start + items.length : Math.max(0, start - pageSize);
    turning = true;
    try {
      const page = await fetchPage(from);
      if (!page.items.length) return;
      const before = start;
      items = page.items;
      count = page.total;
      start = from;
      i = step > 0 ? 0 : before - from - 1;   // the first page back may be shorter than the others
      draw(step < 0 ? 'prev' : 'next');
    } catch (err) { toastError(err); } finally { turning = false; }
  }
  /** Leaves the image out of the project, or brings it back (the same calls as the Curation toolbar). */
  async function toggleExclusion(img) {
    const out = img.status !== 'excluded';
    try {
      await api('POST', `/projects/${projectId}/images/${out ? 'exclude' : 'restore'}`, { json: out ? { ids: [img.id], reason: 'manual' } : { ids: [img.id] } });
      img.status = out ? 'excluded' : 'active';
      if (!out) img.excluded_reason = '';
      draw('exclusion');
      changed();
    } catch (err) { toastError(err); }
  }
  /* `focus` names the button that was used: the body is rebuilt, so focus is put back on it (or on the other
     one at the ends) and the arrow keys, which listen on the dialog, keep working */
  function draw(focus = null) {
    const img = items[i];
    const metrics = Object.entries(img.metrics || {}).filter(([, v]) => typeof v === 'number');
    const canPoints = points && img.status !== 'excluded';
    if (!canPoints) editingPoints = false;
    const photo = el('img', { src: `/api/projects/${projectId}/images/${img.id}/file`, alt: img.name });
    const host = el('div', { class: 'lb-host' });   // the annotations, over the image (#339)
    const annots = el('div', { class: 'lb-annots', 'aria-live': 'polite', tabindex: '-1' });
    /* zoom and pan (#864): the image and its annotations move together; the point editor keeps the whole image */
    const zoomBox = el('div', { class: 'lb-zoom' }, photo, host);
    const view = el('div', { class: 'lb-view' }, zoomBox);
    zoom = null;
    const zoomButton = (label, text, keys, action, disabled) => el('button', { type: 'button', class: 'btn', 'aria-label': t(label), title: `${t(label)} (${keys})`, 'aria-keyshortcuts': keys, 'data-zoom': text, disabled, onclick: () => zoom && action(zoom) }, text);
    const zoomOut = zoomButton('lightbox.zoom_out', '−', '-', (z) => z.zoomBy(1 / ZOOM_STEP), true);
    const zoomIn = zoomButton('lightbox.zoom_in', '+', '+', (z) => z.zoomBy(ZOOM_STEP), false);
    const zoomFit = el('button', { type: 'button', class: 'btn', 'data-zoom': 'fit', title: `${t('lightbox.zoom_fit')} (0)`, 'aria-keyshortcuts': '0', disabled: true, onclick: () => zoom && zoom.fit() }, t('lightbox.zoom_fit'));
    fill(lightbox,
      el('div', { class: 'lightbox-body' },
        el('div', { class: 'lightbox-stage' },
          el('button', { type: 'button', class: 'btn lb-nav', 'aria-label': t('lightbox.prev'), 'data-nav': 'prev', disabled: atStart(), onclick: () => go(-1) }, '‹'),
          el('div', { class: 'lb-frame' }, view),
          editingPoints ? null : el('div', { class: 'lb-zoom-bar', role: 'group', 'aria-label': t('lightbox.zoom') }, zoomOut, zoomIn, zoomFit),
          el('button', { type: 'button', class: 'btn lb-nav', 'aria-label': t('lightbox.next'), 'data-nav': 'next', disabled: atEnd(), onclick: () => go(1) }, '›')),
        el('aside', { class: 'lightbox-side' },
          el('div', { class: 'lightbox-head' },
            el('h2', { title: img.name }, ...breakableName(img.name)),
            el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), onclick: () => lightbox.close() }, icon('close'))),
          el('p', { class: 'muted lb-where' },
            el('span', { class: 'lb-position' }, t('lightbox.position', lightboxPositionText(start, i, items.length, count))),
            img.task ? el('span', { class: 'lb-task' }, ' · ', el('span', { class: 'sr-only' }, `${t('lightbox.task')}: `), img.task.name) : null),
          (edit && img.status !== 'excluded') || (canPoints && !editingPoints) || similar || changed
            ? el('p', { class: 'lightbox-actions' },
              canPoints && !editingPoints
                ? el('button', { type: 'button', class: 'btn primary', 'data-action': 'edit-points', onclick: () => { editingPoints = true; draw('points'); } },
                  icon('edit', 18), t('lightbox.edit_points'))
                : null,
              edit && img.status !== 'excluded'
                ? el('button', { type: 'button', class: 'btn primary', 'data-action': 'edit-fo', onclick: () => { lightbox.close(); edit(img); } },
                  icon('fiftyone', 18), t('lightbox.edit_fo'))
                : null,
              similar
                ? el('button', { type: 'button', class: 'btn', 'data-action': 'similar', onclick: () => { lightbox.close(); similar(img); } },
                  t('lightbox.similar'))
                : null,
              changed
                ? el('button', { type: 'button', class: 'btn', 'data-action': 'exclusion', onclick: () => toggleExclusion(img) },
                  img.status === 'excluded' ? t('lightbox.include') : t('lightbox.exclude'))
                : null)
            : null,
          typeof img.distance === 'number' && img.distance > 0
            ? el('p', { class: 'muted small' }, t('lightbox.distance', { d: nf1.format(img.distance * 100) }))
            : null,
          img.width ? el('p', { class: 'muted' }, `${img.width} × ${img.height} px · ${fmtBytes(img.size_bytes || 0)}`) : null,
          annots,
          img.status === 'excluded' ? el('p', null, el('span', { class: 'tag tag-excluded' }, t('grid.excluded')), img.excluded_reason ? ` ${img.excluded_reason}` : '') : null,
          (img.classes || []).length ? el('h3', null, t('lightbox.classes')) : null,
          (img.classes || []).length ? el('p', { class: 'thumb-tags' }, ...img.classes.map((c) => el('span', { class: 'chip static' }, c))) : null,
          Object.keys(img.values || {}).length ? el('h3', null, t('lightbox.values')) : null,
          Object.keys(img.values || {}).length
            ? el('dl', { class: 'facts compact' }, ...Object.entries(img.values).map(([k, v]) => el('div', null, el('dt', null, k), el('dd', null, shown(v)))))
            : null,
          Object.keys(img.suggested || {}).length ? el('h3', null, t('lightbox.suggested')) : null,
          Object.keys(img.suggested || {}).length
            ? el('dl', { class: 'facts compact' }, ...Object.entries(img.suggested).map(([k, s]) => el('div', null, el('dt', null, k), el('dd', null, `${shown(s.value)} · ${s.model || ''}`))))
            : null,
          el('h3', null, t('lightbox.issues')),
          (img.issues || []).length
            ? el('p', { class: 'thumb-tags' }, ...img.issues.map((x) => el('span', { class: `tag tag-${x}`, title: tr(`issue.${x}.help`, '') }, issueTag(x))))
            : el('p', { class: 'muted' }, t(metrics.length ? 'lightbox.no_issues' : 'lightbox.not_analyzed')),
          img.zero_shot ? el('h3', null, t('lightbox.zero_shot')) : null,
          img.zero_shot
            ? el('p', null, el('strong', null, img.zero_shot.label), ' ', `${num(Math.round(img.zero_shot.confidence * 100))}%`, ' ', el('span', { class: 'muted' }, t('lightbox.zero_shot_help')))
            : null,
          typeof img.uniqueness === 'number' ? el('h3', null, t('lightbox.uniqueness')) : null,
          typeof img.uniqueness === 'number'
            ? el('p', null, el('strong', null, score(img.uniqueness)), ' ', el('span', { class: 'muted' }, t('lightbox.uniqueness_help')))
            : null,
          metrics.length ? el('h3', null, t('lightbox.metrics')) : null,
          metrics.length
            ? el('dl', { class: 'facts compact' }, ...metrics.map(([k, v]) => el('div', null, el('dt', null, tr(`metric.${k}`, k)), el('dd', null, nf1.format(v)))))
            : null)));
    followImage(photo, host, { w: img.width, h: img.height });
    if (!editingPoints) {
      zoom = zoomable(view, zoomBox, {
        onChange: (v) => { zoomOut.disabled = v.s <= 1; zoomFit.disabled = v.s <= 1; zoomIn.disabled = v.s >= MAX_ZOOM; },
      });
    }
    if (reading) reading.abort();
    reading = editingPoints
      ? keypointEditor(projectId, img.id, host, annots, {
        onClose: () => { editingPoints = false; draw('points-done'); },
        onSaved: () => { pointsSaved = true; },
      })
      : mountAnnotations(projectId, img.id, host, annots);
    if (focus === 'points') {
      lightbox.querySelector('.lb-annots').focus();
    } else if (focus === 'points-done') {
      const again = lightbox.querySelector('[data-action="edit-points"]');
      if (again) again.focus();
    } else if (focus === 'exclusion') {
      lightbox.querySelector('[data-action="exclusion"]').focus();
    } else if (focus) {
      const target = [focus, focus === 'prev' ? 'next' : 'prev'].map((k) => lightbox.querySelector(`[data-nav="${k}"]:not(:disabled)`)).find(Boolean);
      (target || lightbox.querySelector('.icon-btn')).focus();
    }
  }
  draw();
  if (!lightbox.open) {
    lightbox.showModal();
    /* the focus starts on a control (the next image, or Close), so the arrow keys and Esc work at once (#864) */
    const first = /** @type {HTMLElement} */ (lightbox.querySelector('[data-nav="next"]:not(:disabled)') || lightbox.querySelector('.lightbox-head .icon-btn'));
    if (first) first.focus();
  }
  lightbox.onclose = () => {
    if (reading) reading.abort();
    if (pointsSaved && changed) changed();
    if (onClose) onClose({ position: start + i, id: items[i].id });
  };
  lightbox.onkeydown = (e) => {
    if (e.key === 'ArrowLeft' && !atStart()) go(-1);
    if (e.key === 'ArrowRight' && !atEnd()) go(1);
    /* 0 fits the image, + and - zoom around the centre (#864); a field keeps its keys */
    const from = /** @type {Element} */ (e.target);
    const typing = from && typeof from.closest === 'function' && from.closest('input, textarea, select, [contenteditable="true"]');
    const zoomKey = { 0: () => zoom.fit(), '+': () => zoom.zoomBy(ZOOM_STEP), '=': () => zoom.zoomBy(ZOOM_STEP), '-': () => zoom.zoomBy(1 / ZOOM_STEP) }[e.key];
    if (zoom && zoomKey && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); zoomKey(); }
  };
}
