// @ts-check
/* The thumbnail grid of a project's images: paged, filterable and selectable, with the editable values of a
 * regression image on its card. */
import { issueName, issueTag, nameParts } from '../common/names.js';
import { exclusionReason } from './exclusion_reason.js';
import { readImages } from './id_lists.js';
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { explained, fullName } from '../../shell/explained.js';
import { nf2, nf4, nfExact, num, parseNumber, t, tn, tr } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { pager } from '../../shell/pager.js';
import { toastError } from '../../shell/toast.js';
import { findingIcon } from './thumb_finding.js';
import { gridJump } from './grid_jump.js';
import { sizeControl } from './grid_size.js';
import { classColour } from '../common/class_colors.js';
import { readItem, writeItem } from '../../shell/storage.js';

const SIZES = [60, 120, 240];

/**
 * A uniqueness score (0 to 1) as the person reads it: two decimals (the lightbox shows it too).
 * @param {number} value The score.
 * @returns {string} The text.
 */
export const score = (value) => nf2.format(value);

/** The most tags a card shows by name; the rest are one "+n" chip. */
/**
 * The query string of one page of the grid: `q` is what query() returns.
 * @param {Record<string, any>} q The filter, the sort and the rest the grid shows.
 * @param {number} offset The first image of the page.
 * @param {number} limit The images of the page.
 * @returns {URLSearchParams} The parameters of the request.
 */
function filterParams(q, offset, limit) {
  const params = new URLSearchParams({ status: q.status || 'active', offset: String(offset), limit: String(limit) });
  if (q.issue) params.set('issue', q.issue);
  if (q.ids != null) params.set('ids', q.ids.join(','));   // an empty list shows no image, not the whole project (#4530)
  if (q.similar) params.set('similar_to', q.similar);  // #613
  if (q.textQuery) params.set('text_query', q.textQuery);  // #624: the images of the last text search, best first
  if (q.textQuery && q.textCount) params.set('text_count', String(q.textCount));
  if (q.zeroShot) params.set('zero_shot', q.zeroShot);      // the images suggested this class, most confident first
  if (q.zeroShotDiverges) params.set('zero_shot_diverges', 'true');   // the images whose suggestion differs from their label (#1741)
  if (q.task != null) params.set('task', String(q.task));
  if (q.job != null) params.set('job', String(q.job));
  if (q.dataset) {
    params.set('dataset', String(q.dataset.n));
    if (q.dataset.fold != null) params.set('fold', String(q.dataset.fold)); else if (q.dataset.part) params.set('part', q.dataset.part);
  }
  if (q.partsOf != null) params.set('parts_of', String(q.partsOf));   // the images per part of this version, with the facets (#4583)
  if (q.sort) params.set('sort', q.sort);                          // uniqueness_desc | uniqueness_asc (#667)
  if (q.uniqueBelow != null) params.set('unique_below', String(q.uniqueBelow));
  if (q.group != null) params.set('group', String(q.group));       // a group of the similarity map; -1: no group
  if (q.drawn) params.set('drawn', q.drawn);       // a group drawn on the similarity map (#1290)
  if (q.name) params.set('name', q.name);                         // part of a file name (#1396)
  if (q.flagged) params.set('flagged', 'true');                     // flagged for review in the annotator (#4078)
  if (q.annotated) params.set('annotated', q.annotated);          // the side filters of the gallery (#863)
  if (q.classes && q.classes.length) params.set('classes', q.classes.join(','));
  if (q.tags && q.tags.length) params.set('tags', q.tags.join(','));    // the tags of Apply tag… (#2520)
  if (q.size && q.size.length) params.set('size', q.size.join(','));
  if (q.objectsMin != null) params.set('objects_min', String(q.objectsMin));
  if (q.objectsMax != null) params.set('objects_max', String(q.objectsMax));
  if (q.facets) params.set('facets', 'true');                     // images per value of each side filter
  return params;
}


/**
 * A regression value as people read it: up to four decimals, in the decimal sign of the language (#619).
 * @param {number} value The value.
 * @returns {string} The text.
 */
export const shown = (value) => nf4.format(value);

/**
 * Accepts (`accept` true) or rejects the value a model suggested for one target of one image (#712): `img.values` and
 * `img.suggested` are updated when the server agrees. Returns whether it did.
 * @param {number} projectId The project.
 * @param {*} img The image.
 * @param {string} target The target the suggestion is for.
 * @param {boolean} accept True to accept the suggestion, false to reject it.
 * @returns {Promise<boolean>} Whether the server agreed.
 */
async function reviewValue(projectId, img, target, accept) {
  const suggestion = (img.suggested || {})[target];
  if (!suggestion) return false;
  try {
    await api('POST', `/projects/${projectId}/preannotations/${accept ? 'accept' : 'reject'}`, { json: { images: [img.id], classes: [target] } });
    img.revision = (await api('GET', `/projects/${projectId}/images/${encodeURIComponent(img.id)}/labels`)).revision;   // the accept changed it
  } catch (err) { toastError(err); return false; }
  const rest = { ...img.suggested };
  delete rest[target];
  img.suggested = rest;
  if (accept) img.values = { ...(img.values || {}), [target]: suggestion.value };
  img.suggestions = Object.keys(rest).length;
  img.labels = Object.keys(img.values || {}).length;
  return true;
}

/** Writes the two counts of a card again after one of its values was accepted or rejected (#1811): the values it has (#3424) and
 *  the suggestions that still wait.
 *  @param {HTMLElement} cell A value cell of the card.
 *  @param {*} img The image, with its up to date `labels` and `suggestions`. */
function updateCounts(cell, img) {
  const info = cell.closest('li')?.querySelector('.thumb-info');
  if (!info) return;
  if (info.classList.contains('is-none') && (img.labels || img.suggestions)) { info.classList.remove('is-none'); info.textContent = ''; }   // the "No annotation" badge makes way for the counts
  for (const [suggested, count, key] of [[false, img.labels, 'gal.values_n'], [true, img.suggestions, 'gal.suggestions_n']]) {
    const span = [...info.querySelectorAll('.thumb-count')].find((x) => x.classList.contains('is-suggested') === suggested);
    if (!count) { if (span) span.remove(); continue; }
    const text = tn(String(key), Number(count), { n: num(Number(count)) });
    if (span) span.textContent = text;
    else {
      const made = el('span', { class: `thumb-count${suggested ? ' is-suggested' : ''}` }, text);
      const waiting = info.querySelector('.thumb-count.is-suggested');
      if (waiting && !suggested) waiting.before(made); else info.append(made);   // the labels come before the suggestions
    }
  }
  if (!info.children.length) { info.classList.add('is-none'); info.textContent = t('gal.not_annotated'); }
}

/**
 * What one editable value of a card keeps.
 * @typedef {object} ValueCell
 * @property {number} projectId The project.
 * @property {*} img The image (its `values` and `suggested` are kept up to date).
 * @property {string} target The target the value is for.
 * @property {(() => void)|undefined} saved Called after a value is saved.
 * @property {HTMLElement} cell The cell.
 * @property {boolean} leaving Whether the field was already settled (the blur that follows does nothing).
 */

/**
 * One value of a regression image on its card: a button that becomes a number field when clicked (Enter or leaving
 * the field saves it, Escape cancels, an empty field clears the value). A value a model suggested (#712) is shown apart,
 * with its model and buttons to accept or reject it; editing it saves the person's value. `img.values` and
 * `img.suggested` are kept up to date.
 * @param {number} projectId The project.
 * @param {*} img The image.
 * @param {string} target The target the value is for.
 * @param {(() => void)|undefined} saved Called after a value is saved.
 * @returns {HTMLElement} The cell.
 */
function valueCell(projectId, img, target, saved) {
  /** @type {ValueCell} */
  const entry = {
    projectId, img, target, saved,
    cell: el('span', { class: 'value-cell' }),
    leaving: false, // Enter, Escape or a failed save already settled the field: the blur that follows does nothing
  };
  show(entry);
  return entry.cell;
}

/**
 * Accepts or rejects the suggestion of the cell and draws the cell again.
 * @param {ValueCell} entry
 * @param {boolean} accept True to accept the suggestion, false to reject it.
 */
async function review(entry, accept) {
  if (!(await reviewValue(entry.projectId, entry.img, entry.target, accept))) return;
  show(entry);
  updateCounts(entry.cell, entry.img);
  entry.cell.querySelector('button').focus();
  if (entry.saved) entry.saved();
}
/** @param {ValueCell} entry */
function show(entry) {
  const found = (entry.img.values || {})[entry.target];
  const suggestion = found == null ? (entry.img.suggested || {})[entry.target] : null;
  if (suggestion) {
    entry.cell.classList.add('is-suggested');
    fill(entry.cell,
      el('button', { type: 'button', class: 'value-btn', title: t('grid.value_suggested', { target: entry.target, model: suggestion.model || '' }), onclick: () => edit(entry) },
        el('span', { class: 'muted' }, `${entry.target} `), shown(suggestion.value), el('span', { class: 'value-model' }, suggestion.model || '')),
      el('button', { type: 'button', class: 'value-act', 'data-act': 'accept', 'aria-label': t('grid.value_accept', { target: entry.target }), title: t('grid.value_accept', { target: entry.target }), onclick: () => review(entry, true) }, icon('check', 14)),
      el('button', { type: 'button', class: 'value-act', 'data-act': 'reject', 'aria-label': t('grid.value_reject', { target: entry.target }), title: t('grid.value_reject', { target: entry.target }), onclick: () => review(entry, false) }, icon('close', 14)));
    return;
  }
  entry.cell.classList.remove('is-suggested');
  /* a target without a value reads as a field to fill in ("Enter brightness"), not as a grey dash (#3573) */
  fill(entry.cell, found == null
    ? el('button', { type: 'button', class: 'value-btn is-empty', title: t('grid.value_edit', { target: entry.target }), onclick: () => edit(entry) }, t('grid.value_enter', { target: entry.target }))
    : el('button', { type: 'button', class: 'value-btn', title: t('grid.value_edit', { target: entry.target }), onclick: () => edit(entry) },
      el('span', { class: 'muted' }, `${entry.target} `), shown(found)));
}
/**
 * Saves what was typed in the field of a value.
 * @param {ValueCell} entry
 * @param {string} text What was typed ('' clears the value).
 * @returns {Promise<boolean>} False when the text is not a number (the field stays open), true otherwise.
 */
async function save(entry, text) {
  const clear = !text.trim();
  const number = clear ? null : parseNumber(text);
  if (!clear && !Number.isFinite(number)) { toastError(t('grid.value_invalid', { target: entry.target })); return false; }
  try {
    const reply = await api('PUT', `/projects/${entry.projectId}/images/${entry.img.id}/values`, { json: { values: { [entry.target]: number }, revision: entry.img.revision } });
    entry.img.values = reply.values;
    entry.img.revision = reply.revision;
    entry.img.suggested = reply.suggested || {};
    if (entry.saved) entry.saved();
  } catch (err) { toastError(err); }
  return true;
}
/** @param {ValueCell} entry */
function edit(entry) {
  entry.leaving = false;
  const suggestion = (entry.img.suggested || {})[entry.target];
  const found = (entry.img.values || {})[entry.target] ?? (suggestion ? suggestion.value : null);   // a suggestion is edited from its value
  const field = el('input', { type: 'text', inputmode: 'decimal', class: 'value-input', 'aria-label': t('grid.value_edit', { target: entry.target }),
    value: found == null ? '' : nfExact.format(found), autocomplete: 'off' });
  const finish = async (keep) => {
    if (entry.leaving) return;
    entry.leaving = true;
    if (keep && !(await save(entry, field.value))) { entry.leaving = false; field.focus(); return; }
    show(entry);
    entry.cell.querySelector('button').focus();
  };
  field.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  /* leaving a field unchanged saves nothing: a suggestion stays a suggestion until accepted or typed over (#712) */
  const typed = field.value;
  field.addEventListener('blur', () => {
    if (entry.leaving) return;
    entry.leaving = true;
    if (field.value === typed) show(entry); else save(entry, field.value).then(() => show(entry));
  });
  fill(entry.cell, el('span', { class: 'muted' }, `${entry.target} `), field);
  field.focus();
  field.select();
}

/**
 * The values of a regression image on its card, one editable cell per target (nothing for other project types).
 * @param {number} projectId The project.
 * @param {*} img The image.
 * @param {string[]|null|undefined} targets The targets of the project.
 * @param {(() => void)|undefined} saved Called after a value is saved.
 * @returns {HTMLElement|null} The values, or null when there is no target.
 */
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

/** Class dots on a card; the other classes are counted in "+N". */
export const MAX_DOTS = 8;

/**
 * The state of an image, as a badge over its thumbnail (the way the Continuous Learning grid says it): a dot in the
 * color of each class it has (the name of the class in a classification project) and how many labels it has, apart
 * how many pre-annotations wait for review, "In progress" while its shapes are not finished in the annotator (#3671),
 * and "No annotation" when it has neither. Its text for a screen reader is
 * the `.sr-only` line, outside the button of the thumbnail (#863, #2636). An image confirmed empty (`reviewed`) says "No object", as the
 * Annotated filter counts it.
 * @param {*} img The image.
 * @param {{classes: string[], class_colors: Record<string, string>, single?: boolean, values?: boolean}} project The classes of the project and their
 *   colors; `single`: one class per image (classification), where a count of labels says nothing (#1685); `values`: the
 *   labels are the values of the targets (regression), counted as values, not annotations (#3424).
 * @returns {{badge: HTMLElement, spoken: HTMLElement|null}} The badge (hidden from a screen reader) and the text a screen
 *   reader hears instead (null when the image has no class).
 */
function infoLine(img, project) {
  const names = img.classes || [];
  if (!img.labels && !img.suggestions && !names.length) {
    const text = t(img.reviewed && !project.single ? 'gal.objects_0' : 'gal.not_annotated');   // confirmed empty counts as annotated (#2720): the card says so
    return { badge: el('span', { class: 'thumb-info is-none', 'aria-hidden': 'true' }, text), spoken: el('span', { class: 'sr-only' }, text) };
  }
  const rest = names.slice(MAX_DOTS);
  const badge = el('span', { class: 'thumb-info', 'aria-hidden': 'true' },
    ...names.slice(0, MAX_DOTS).map((c) => {
      const { color, dashed } = classColour(project, c);
      return el('span', { class: `gf-dot${dashed ? ' is-repeat' : ''}`, style: `background:${color}`, title: c, translate: 'no' });
    }),
    project.single && names.length ? fullName(el('span', { class: 'thumb-class', translate: 'no' }, names.length > 1 ? `${names[0]} +${num(names.length - 1)}` : names[0]), names.join(', '), null) : null,
    rest.length ? el('span', { class: 'thumb-more', title: rest.join(', '), translate: 'no' }, t('gal.more_classes', { n: num(rest.length) })) : null,   // an image with 160 boxes keeps one line (#1957)
    img.labels && !project.single ? el('span', { class: 'thumb-count' }, tn(project.values ? 'gal.values_n' : 'gal.labels_n', img.labels, { n: num(img.labels) })) : null,
    img.suggestions ? el('span', { class: 'thumb-count is-suggested' }, tn('gal.suggestions_n', img.suggestions, { n: num(img.suggestions) })) : null,   // waiting for review, apart (#1806)
    img.in_progress ? el('span', { class: 'thumb-count is-progress' }, t('gal.in_progress')) : null);   // not finished in the annotator: not annotated yet (#3671)
  const spoken = [...names, img.in_progress ? t('gal.in_progress') : ''].filter(Boolean).join(', ');
  return { badge, spoken: spoken ? el('span', { class: 'sr-only' }, spoken) : null };
}

/**
 * What a grid of thumbnails keeps.
 * @typedef {object} ImageGrid
 * @property {number} projectId The project.
 * @property {() => *} query The filter, the sort and the rest the grid shows.
 * @property {boolean} selectable Whether each card has a checkbox.
 * @property {((selected: Set<string>) => void)|undefined} onSelect Told the selection when it changes.
 * @property {((items: object[], index: number, opening: object) => void)|undefined} onOpen Opens an image.
 * @property {(() => string[])|null} targets The targets of a regression project.
 * @property {(() => void)|undefined} onValue Called after a value is saved.
 * @property {((total: number, facets: *) => void)|undefined} onLoad Called after a page is drawn.
 * @property {((card: HTMLElement, img: *) => void)|undefined} decorate Called for each card in the grid.
 * @property {(() => string[])|null} classes The classes of the project.
 * @property {(() => {classes: string[], class_colors: Record<string, string>, single?: boolean})|null} cardInfo The project of a grid that shows the
 *   class dots and the count of labels of each card without the rest of the gallery's cards (Explore, Curation, #2268).
 * @property {(() => boolean)|null} single Whether each image has one class (classification): then a card shows no count of labels.
 * @property {(() => Record<string, string>)|null} colors The color each class was given.
 * @property {(() => string[])|null} quiet The informative checks every image has: said once over the grid, not on each card (#2292).
 * @property {import('./grid_jump.js').GridJump|null} jumper "Go to image n of total" beside the range, when asked (#4122).
 * @property {{node: HTMLElement, draw: () => void}|null} sizer The size of the thumbnails, S | M | L, in a grid that selects (#4121).
 * @property {Set<string>} selected The ids marked.
 * @property {any[]} items The images of the page.
 * @property {number} total The images of the filter.
 * @property {*} facets Images per value of each side filter, when the query asks (#863).
 * @property {number} token The latest request: only it may draw.
 * @property {HTMLElement} list The cards.
 * @property {HTMLElement} info The line that says what the grid shows.
 * @property {HTMLElement} pager The pager.
 * @property {HTMLElement} node The grid.
 * @property {number} size The images of a page.
 * @property {number} page The page shown.
 * @property {number|null} anchor The card marked last on this page: Shift+click marks from there (#863).
 * @property {boolean} shiftNext Whether the click that changes a checkbox was made with Shift.
 */

/**
 * Paged grid of thumbnails. `query()` returns {status, issue, sort, uniqueBelow, group}. With `selectable`, every card
 * has a checkbox and `selected` (a Set of ids) is kept up to date; a click on the image selects it, Ctrl+click adds it,
 * Shift+click marks every card from the one marked last, space marks the card in focus (#863, #4118), and a double
 * click or Enter opens it (without `selectable`, a click opens it); over it the thumbnails take the size S | M | L
 * chosen (#4121). The arrow keys move between the cards. In a regression project `targets()` names its targets and
 * every card shows an editable value for each (#619); `onValue()` is called after one is saved; `onLoad(total,
 * facets)` after a page is drawn, with the number of images of the filter and its facets when the query asks (#863);
 * `decorate(card, image)` after each card is in the grid (the gallery draws the labels over it). Given the classes of
 * the project (the gallery) and the color each was given (`colors`), a card also shows its labels and a flag when it has a curation issue (#863).
 * @param {object} options What the grid shows and tells.
 * @param {number} options.projectId The project.
 * @param {() => object} options.query The filter, the sort and the rest the grid shows.
 * @param {boolean} [options.selectable] Whether each card has a checkbox.
 * @param {(selected: Set<string>) => void} [options.onSelect] Told the selection when it changes.
 * @param {(items: object[], index: number, opening: object) => void} [options.onOpen] Opens an image.
 * @param {(() => string[])|null} [options.targets] The targets of a regression project.
 * @param {() => void} [options.onValue] Called after a value is saved.
 * @param {(total: number, facets: *) => void} [options.onLoad] Called after a page is drawn.
 * @param {(card: HTMLElement, img: *) => void} [options.decorate] Called for each card in the grid.
 * @param {(() => string[])|null} [options.classes] The classes of the project.
 * @param {(() => Record<string, string>)|null} [options.colors] The color each class was given.
 * @param {(() => boolean)|null} [options.single] Whether each image has one class (classification).
 * @param {(() => string[])|null} [options.quiet] The informative checks every image has, said once over the grid.
 * @param {(() => {classes: string[], class_colors: Record<string, string>, single?: boolean})|null} [options.cardInfo] The project
 *   of a grid that shows the class dots without the rest of the gallery's cards.
 * @param {boolean} [options.jump] Whether a field beside the range goes to the image at a position (#4122).
 * @returns {*} The grid: its `node`, `selected`, `reload(page)` (the first page, or the one an address names; a page past the end
 *   shows the last), `refresh()` (the same page after an action, the selection kept to the images the filter still has), `facets()` (the facets read again without drawing the page), `page()`, `goTo(position)` and the
 *   other handles.
 */
export function imageGrid({ projectId, query, selectable = false, onSelect, onOpen, targets = null, onValue, onLoad, decorate, classes = null, colors = null, single = null, quiet = null, cardInfo = null, jump = false }) {
  /** @type {ImageGrid} */
  const grid = /** @type {*} */ ({ projectId, query, selectable, onSelect, onOpen, targets, onValue, onLoad, decorate, classes, colors, single, quiet, cardInfo });
  grid.jumper = jump ? gridJump((position) => goTo(grid, position)) : null;
  buildGrid(grid);
  return { node: grid.node, reload: (page = 0) => load(grid, true, page), refresh: () => refresh(grid), facets: () => readFacets(grid), page: () => grid.page, selected: grid.selected, allIds: () => allIds(grid), setSelected: (ids) => setSelected(grid, ids), items: () => grid.items, open: (index) => openCard(grid, index), goTo: (position) => goTo(grid, position) };
}

/** the list, its line of facts and its pager, the page size remembered, and the keys of the cards
 *  @param {ImageGrid} grid */
function buildGrid(grid) {
  grid.selected = new Set();
  grid.items = [];
  grid.total = 0;
  grid.facets = null; // images per value of each side filter, when the query asks (#863)
  grid.token = 0; // only the latest request may draw: a filter change while one is in flight wins
  grid.list = el('ul', { class: `thumb-grid${grid.selectable ? ' can-select' : ''}` });
  grid.info = el('p', { class: 'muted grid-info', 'aria-live': 'polite' });
  grid.pager = el('div', { class: 'grid-pager' });
  grid.sizer = grid.selectable ? sizeControl(grid.list) : null;   // the gallery and Curation: the same size for both (#4121)
  const tools = [grid.jumper && grid.jumper.node, grid.sizer && grid.sizer.node].filter(Boolean);
  const head = tools.length ? el('div', { class: 'grid-head' }, grid.info, el('div', { class: 'grid-head-tools' }, tools)) : grid.info;
  grid.node = el('div', { class: 'grid-wrap' }, head, grid.list, grid.pager);
  onLanguage(grid.node, () => { drawInfo(grid); renderPager(grid); if (grid.sizer) grid.sizer.draw(); });   // the total and the page numbers are joined with words: drawn again, not swapped
  /* pages of a fixed size: the page never grows without limit, even with thousands of images */
  grid.size = SIZES[0];
  const savedSize = Number(readItem('al-page-size'));
  if (SIZES.includes(savedSize)) grid.size = savedSize;
  grid.page = 0;
  grid.anchor = null; // the card marked last on this page: Shift+click marks from there (#863)
  grid.shiftNext = false; // the click that changes a checkbox was made with Shift
  /* the arrow keys move between the cards; space marks the card in focus, Enter opens it (#4118: a click selects); Ctrl+A
     marks every image of the filter, Esc clears the selection (#3569) */
  grid.list.addEventListener('keydown', (e) => {
    if (grid.selectable && (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a' && !typing(e.target)) {
      e.preventDefault();
      selectEvery(grid);
      return;
    }
    if (grid.selectable && e.key === 'Escape' && grid.selected.size && !typing(e.target)) {
      e.preventDefault();
      setSelected(grid, []);
      return;
    }
    const target = /** @type {HTMLElement} */ (e.target);
    const button = target && target.closest ? target.closest('.thumb-btn') : null;
    if (!button) return;
    const cards = [...grid.list.children];
    const index = cards.indexOf(button.closest('.thumb'));
    if (e.key === 'Enter') {
      e.preventDefault();   // the button would turn Enter into a click, which selects
      openCard(grid, index);
      return;
    }
    if (e.key === ' ' && grid.selectable) {
      e.preventDefault();
      pick(grid, index, !grid.selected.has(/** @type {HTMLElement} */ (cards[index]).dataset.id), e.shiftKey);
      return;
    }
    const next = neighbour(index, e.key, cards.length, columnsOf(grid.list));
    if (next === null) return;
    e.preventDefault();
    /** @type {HTMLElement} */ (cards[next].querySelector('.thumb-btn')).focus();
  });
}

/**
 * The value on the card only when it is what the grid is about.
 * @param {ImageGrid} grid
 * @returns {boolean} Whether the cards show the uniqueness.
 */
function showUniqueness(grid) {
  return String(grid.query().sort || '').startsWith('uniqueness') || grid.query().uniqueBelow != null;
} // the value on the card only when it is what the grid is about
/**
 * The zero-shot class on the card while the grid shows one class (#624).
 * @param {ImageGrid} grid
 * @returns {boolean} Whether the cards show the suggested class.
 */
function showSuggestion(grid) {
  return !!(grid.query().zeroShot || grid.query().zeroShotDiverges);
} // the zero-shot class on the card while the grid shows one class (#624)
/**
 * Tells the owner of the grid what is selected.
 * @param {ImageGrid} grid
 * @returns {*} What `onSelect` returns, or undefined without one.
 */
function fire(grid) {
  return grid.onSelect && grid.onSelect(grid.selected);
}
/**
 * Marks the card at `index` as `on`; with `range`, every card from the one marked last too.
 * @param {ImageGrid} grid
 * @param {number} index The card.
 * @param {boolean} on True to mark it, false to unmark it.
 * @param {boolean} range Whether to go from the card marked last.
 */
function pick(grid, index, on, range) {
  const cards = [...grid.list.children];
  const from = range && grid.anchor !== null ? Math.min(grid.anchor, index) : index;
  const to = range && grid.anchor !== null ? Math.max(grid.anchor, index) : index;
  for (let i = from; i <= to; i += 1) {
    const li = /** @type {HTMLElement} */ (cards[i]);
    if (!li) continue;
    if (on) grid.selected.add(li.dataset.id); else grid.selected.delete(li.dataset.id);
    li.classList.toggle('is-selected', on);
    const cb = /** @type {HTMLInputElement|null} */ (li.querySelector('input[type=checkbox]'));
    if (cb) cb.checked = on;
  }
  grid.anchor = index;
  grid.list.classList.toggle('selecting', grid.selected.size > 0);
  fire(grid);
}
/**
 * Opens the image of a card in the lightbox.
 * @param {ImageGrid} grid
 * @param {number} index The card.
 * @returns {*} What `onOpen` returns, or undefined without one.
 */
function openCard(grid, index) {
  return grid.onOpen && grid.onOpen(grid.items, index, openingAt(grid));
}
/**
 * A click on the image of a card, as in the Continuous Learning (#4118). In a grid that selects, a click selects that
 * image alone (a second click on it clears it), Ctrl or Command+click adds or removes it, Shift+click selects from the
 * card clicked last (Ctrl+Shift keeps the others); a double click or Enter opens it. A grid that does not select opens it.
 * @param {ImageGrid} grid
 * @param {number} index The card.
 * @param {MouseEvent} e The click.
 */
function clickCard(grid, index, e) {
  if (!grid.selectable) { openCard(grid, index); return; }
  if (e.detail > 1) return;   // the second click of a double click only opens the image
  const ids = /** @type {HTMLElement[]} */ ([...grid.list.children]).map((li) => li.dataset.id || '');
  const id = ids[index];
  const add = e.ctrlKey || e.metaKey;
  if (e.shiftKey) {
    const from = grid.anchor ?? index;
    if (!add) grid.selected.clear();
    ids.slice(Math.min(from, index), Math.max(from, index) + 1).forEach((one) => grid.selected.add(one));
  } else {
    const on = add ? !grid.selected.has(id) : !(grid.selected.size === 1 && grid.selected.has(id));
    if (!add) grid.selected.clear();
    if (on) grid.selected.add(id); else grid.selected.delete(id);
    grid.anchor = index;
  }
  paintMarks(grid);
  fire(grid);
}
/**
 * What the lightbox needs to go on past this page: where the page is, the same filter frozen as it is now (a
 * filter change meanwhile does not skip images), and what to do when it closes (#851).
 * @param {ImageGrid} grid
 * @returns {{offset: number, total: number, size: number, listStatus: string, onClose: (shown: {position: number, id: string, tagged?: boolean}) => Promise<void>, fetchPage: (offset: number) => Promise<{items: any[], total: number}>}} The opening.
 */
function openingAt(grid) {
  const q = grid.query();
  const pageSize = grid.size;
  return {
    offset: grid.page * grid.size, total: grid.total, size: pageSize, onClose: (shown) => showAt(grid, shown),
    listStatus: q.status || 'active',   // an image excluded in the window leaves this list: the next page starts one earlier (#4531)
    fetchPage: async (offset) => {
      const data = await readImages(grid.projectId, filterParams(q, offset, pageSize), q.ids);
      return { items: data.items || [], total: data.total || 0 };
    },
  };
}
/**
 * Takes the grid to the page of the image the lightbox showed last and puts focus on its thumbnail.
 * @param {ImageGrid} grid
 * @param {object} shown The image the lightbox showed last.
 * @param {number} shown.position Its position in the filter.
 * @param {string} shown.id Its id.
 * @param {boolean} [shown.tagged] The window changed tags (#4120): the page is read again, its selection kept, so the
 *   thumbnails and the Tags filter show them.
 * @returns {Promise<void>} Settles when the page is drawn.
 */
async function showAt(grid, { position, id, tagged = false }) {
  const target = Math.floor(position / grid.size);
  if (target !== grid.page || tagged) { grid.page = target; await load(grid, false); }
  const thumb = /** @type {HTMLElement[]} */ ([...grid.list.children]).find((li) => li.dataset.id === id);
  if (thumb) /** @type {HTMLElement} */ (thumb.querySelector('.thumb-btn')).focus();
}
/**
 * Opens the page of the image at a position of the filter and puts focus on its thumbnail (#4122).
 * @param {ImageGrid} grid
 * @param {number} position Its position in the filter, counted from 0.
 * @returns {Promise<void>} Settles when the page is drawn.
 */
async function goTo(grid, position) {
  const target = Math.floor(position / grid.size);
  if (target !== grid.page) { grid.page = target; await load(grid, false); }
  const thumb = /** @type {HTMLElement|undefined} */ (grid.list.children[position - grid.page * grid.size]);
  if (thumb) /** @type {HTMLElement} */ (thumb.querySelector('.thumb-btn')).focus();
}
/**
 * The state badge of a card, from the project the grid was given (`classes` or `cardInfo`). A grid with targets
 * (regression) counts values, not annotations, whichever of the two it was given.
 * @param {ImageGrid} grid The grid.
 * @param {*} img The image.
 * @returns {{badge: HTMLElement, spoken: HTMLElement|null}|null} The badge, or null for a grid without project info.
 */
function cardState(grid, img) {
  if (grid.classes) return infoLine(img, { classes: grid.classes() || [], class_colors: grid.colors ? grid.colors() : {}, single: grid.single ? grid.single() : false, values: Boolean(grid.targets?.()?.length) });
  return grid.cardInfo ? infoLine(img, { values: Boolean(grid.targets?.()?.length), ...grid.cardInfo() }) : null;   // Explore and Curation count regression values too
}
/**
 * The card of one image in the grid.
 * @param {ImageGrid} grid
 * @param {*} img The image.
 * @param {number} index The place of the card on the page.
 * @returns {HTMLElement} The card.
 */
function card(grid, img, index) {
  const box = grid.selectable
    ? el('label', { class: 'thumb-check' },
        el('input', {
          type: 'checkbox',
          'aria-label': t('grid.select', { name: img.name }),
          checked: grid.selected.has(img.id),
          onclick: (e) => { grid.shiftNext = e.shiftKey; },
          onchange: (e) => {
            pick(grid, index, e.target.checked, grid.shiftNext);
            grid.shiftNext = false;
          },
        }))
    : null;
  const info = cardState(grid, img);
  const li = el('li', { class: `thumb tip-row${grid.selected.has(img.id) ? ' is-selected' : ''}`, 'data-id': img.id },
    el('button', { type: 'button', class: 'thumb-btn', title: img.name, onclick: (e) => clickCard(grid, index, e), ondblclick: () => grid.selectable && openCard(grid, index) },
      el('img', { src: `/api/projects/${grid.projectId}/images/${img.id}/thumb`, alt: img.name, loading: 'lazy', width: '160', height: '160' }),
      grid.classes ? findingIcon(img.issues) : null,
      info && info.badge),   // the state sits on the image, the same on every page that lists images (#2268, #2636)
    box,
    userTags(img),   // on the corner of the image: a card with a tag is as tall as the others (#4593)
    fullName(cardName(img.name), img.name, null),   // over the image on hover and focus (#4121); the image button has the stop
    el('div', { class: 'thumb-meta' },
      info && info.spoken,
      valueLine(grid.projectId, img, grid.targets && grid.targets(), grid.onValue),
      tagsOf(grid, img),
      img.status === 'excluded' && img.excluded_reason
        ? el('span', { class: 'thumb-uniq thumb-reason' }, exclusionReason(img.excluded_reason))   // why it left the dataset (#1742)
        : null,
      typeof img.uniqueness === 'number' && showUniqueness(grid)
        ? explained(el('span', { class: 'thumb-uniq' }, t('uniq.value', { value: score(img.uniqueness) })), t('uniq.value_help'), false)
        : null,
      img.zero_shot && showSuggestion(grid)
        ? explained(el('span', { class: 'thumb-uniq' }, t('ts.card', { label: img.zero_shot.label, confidence: `${num(Math.round(img.zero_shot.confidence * 100))}%` })), t('ts.card_help'), false)
        : null,
      img.duplicate_of_name
        ? fullName(el('span', { class: 'thumb-dup' }, t('cur.duplicate_of', { name: img.duplicate_of_name })), t('cur.duplicate_of', { name: img.duplicate_of_name }), null)
        : null));
  return li;
}
/**
 * The tags of a card: its findings, but not the informative ones every image has (#2292), and "Kept" for the
 * problems a person kept as they are in Curation (#2939).
 * @param {ImageGrid} grid The grid.
 * @param {*} img The image (`kept`: the problems kept, when it has some).
 * @returns {HTMLElement|null} The tags, or null when none is left.
 */
function tagsOf(grid, img) {
  const quiet = grid.quiet ? grid.quiet() : [];
  const issues = (img.issues || []).filter((i) => !quiet.includes(i));
  const kept = /** @type {string[]} */ (img.kept || []);
  if (grid.classes || (!issues.length && !kept.length)) return null;
  return el('span', { class: 'thumb-tags' }, ...issues.map((i) => explained(el('span', { class: `tag tag-${i}` }, issueTag(i)), tr(`issue.${i}.help`, ''), false)),
    kept.length ? explained(el('span', { class: 'tag tag-kept' }, t('tag.kept')), t('tag.kept.help', { problems: kept.map(issueTag).join(', ') }), false) : null);
}
/**
 * The tags the person put on an image, as one chip on the top corner of its card (#4593, as the Continuous Learning's
 * components/image-tags.js paintTileTags): the first tag and "+n"; the whole list in its title and for a screen reader.
 * @param {*} img The image.
 * @returns {HTMLElement|null} The chip, or null without tags.
 */
function userTags(img) {
  const tags = img.tags || [];
  if (!tags.length) return null;
  const all = tags.join(', ');
  return el('span', { class: 'thumb-user-tags', title: `${t('lightbox.tags')}: ${all}`, translate: 'no' },
    icon('tag', 12),
    el('span', { class: 'thumb-user-tags-name', 'aria-hidden': 'true' }, tags[0]),
    tags.length > 1 ? el('span', { class: 'thumb-user-tags-more', 'aria-hidden': 'true' }, `+${num(tags.length - 1)}`) : null,
    el('span', { class: 'sr-only' }, `${t('lightbox.tags')}: ${all}`));
}
/**
 * The name of a card, shown over the top of its image on hover and focus: on two lines, cut in the middle (#4592).
 * @param {string} name The image name.
 * @returns {HTMLElement} The name.
 */
function cardName(name) {
  const { head, tail } = nameParts(name);
  return el('span', { class: 'thumb-name' }, head ? el('span', { class: 'thumb-name-head' }, head) : null, el('span', { class: 'thumb-name-tail' }, tail));
}
/**
 * The line over the grid: the range ("1–60 of 1,100"), for a screen reader only when the pager shows it (#4598), in the
 * language and number format of the page, with the name of the filter the query names (`label`, #3590) and the informative checks every image of the project has, said once here
 * instead of on each card (#2292).
 * @param {ImageGrid} grid
 */
function drawInfo(grid) {
  const from = grid.page * grid.size + 1;
  const quiet = grid.items.length && grid.quiet ? grid.quiet() : [];
  const range = grid.items.length
    ? t('grid.range', { from: num(from), to: num(from + grid.items.length - 1), total: num(grid.total) })
    : (grid.query().emptyText || t('grid.empty'));
  const label = grid.items.length ? grid.query().label || '' : '';
  const everywhere = quiet.length ? t('grid.everywhere', { names: quiet.map((i) => t('cur.chip_info', { name: issueName(i) })).join(', ') }) : '';
  /* a pager says the range under the grid (#4598, one count as in the Continuous Learning): here it is only read out */
  const paged = grid.total > grid.size || grid.total > SIZES[0];   // as shell/pager.js: one page and no "per page", no pager
  const shown = [label, everywhere].filter(Boolean).join(' · ');
  if (grid.items.length && paged) fill(grid.info, el('span', { class: 'sr-only' }, shown ? `${range} · ` : range), shown);
  else grid.info.textContent = [range, shown].filter(Boolean).join(' · ');
  if (grid.jumper) grid.jumper.draw(grid.total, grid.size);
}
/**
 * Draws the pager of the app (shell/pager.js, #3688): the range, the page buttons and the size of the page.
 * @param {ImageGrid} grid
 */
function renderPager(grid) {
  const go = (p) => { grid.page = p; load(grid, false); grid.node.scrollIntoView({ block: 'start' }); };
  const resize = (n) => {
    grid.size = n;
    writeItem('al-page-size', String(n));
    grid.page = 0;
    load(grid, false);
  };
  fill(grid.pager, grid.total ? pager({ page: grid.page, size: grid.size, total: grid.total, onGo: go, sizes: SIZES, onSize: resize }) : null);
}
/**
 * Reads the facets of the filter again, without drawing the page: what a card changed (a value accepted or rejected)
 * moves the counts of the side filter, but the cards on the screen stay where they are (#3137).
 * @param {ImageGrid} grid
 * @returns {Promise<*>} The facets (images per value of each side filter), or null when the query asks for none or the
 *   filter changed meanwhile.
 */
async function readFacets(grid) {
  const q = grid.query();
  if (!q.facets) return null;
  const mine = grid.token;
  try {
    const data = await readImages(grid.projectId, filterParams(q, 0, 1), q.ids);
    return mine === grid.token ? data.facets || null : null;
  } catch {
    return null;   // the counts stay as they were; the next page read draws them again
  }
}
/**
 * The thumbnails of the cards on screen that finished loading, by image id.
 * @param {HTMLElement} list The list of cards.
 * @returns {Map<string, HTMLImageElement>} The `<img>` of each loaded card.
 */
export function loadedThumbs(list) {
  const shown = new Map();
  list.querySelectorAll(':scope > .thumb > .thumb-btn.is-loaded > img').forEach((img) => {
    const id = /** @type {HTMLElement} */ (img.closest('.thumb')).dataset.id;
    if (id) shown.set(id, /** @type {HTMLImageElement} */ (img));
  });
  return shown;
}
/**
 * Puts the thumbnail already on screen into the new card of the same image (same file), so it shows at once instead
 * of a placeholder that loads again (#4595; the Continuous Learning's components/image-grid.js refresh repaints its
 * tiles in place).
 * @param {HTMLElement} li The new card.
 * @param {HTMLImageElement|undefined} old The loaded thumbnail of the same image, when the page had it.
 */
export function keepThumb(li, old) {
  const fresh = /** @type {HTMLImageElement|null} */ (li.querySelector(':scope > .thumb-btn > img'));
  if (!old || !fresh || old.getAttribute('src') !== fresh.getAttribute('src')) return;
  old.alt = fresh.alt;
  fresh.replaceWith(old);
  old.parentElement.classList.add('is-loaded');
}
/**
 * Reads a page of the filter and draws its cards.
 * @param {ImageGrid} grid
 * @param {boolean} reset Whether to start again: the selection is cleared and `page` is shown.
 * @param {number} [page] The page to show when resetting.
 * @returns {Promise<void>} Settles when the page is drawn.
 */
async function load(grid, reset, page = 0) {
  const mine = ++grid.token;
  if (reset) { grid.page = page; grid.selected.clear(); fire(grid); }
  const q = grid.query();
  const params = filterParams(q, grid.page * grid.size, grid.size);
  try {
    const data = await readImages(grid.projectId, params, q.ids);   // a list of ids goes in the body (#4533)
    if (mine !== grid.token) return;
    grid.total = data.total || 0;
    grid.facets = data.facets || null;
    if (grid.page > 0 && grid.page * grid.size >= grid.total) { grid.page = Math.max(0, Math.ceil(grid.total / grid.size) - 1); return await load(grid, false); }
    grid.items.length = 0;
    const shown = loadedThumbs(grid.list);   // the thumbnails on screen are kept: a page read again does not blink (#4595)
    fill(grid.list);
    grid.anchor = null;
    grid.list.classList.toggle('selecting', grid.selected.size > 0);
    grid.list.classList.toggle('finding-filtered', !!q.issue);   // #1335: the finding icon shows on every card
    (data.items || []).forEach((img, i) => {
      grid.items.push(img);
      const li = card(grid, img, i);
      keepThumb(li, shown.get(img.id));
      grid.list.appendChild(li);
      if (grid.decorate) grid.decorate(li, img);
    });
  } catch (err) {
    if (mine === grid.token) toastError(err);
    return;
  }
  drawInfo(grid);
  renderPager(grid);
  if (grid.onLoad) grid.onLoad(grid.total, grid.facets);
}
/**
 * Reads the page shown again after an action (#4531): the same page (the last one when it got shorter), and the
 * selection kept to the images the filter still has, so an image that left it is never acted on unseen.
 * @param {ImageGrid} grid
 * @returns {Promise<void>} Settles when the page is drawn and the selection is set.
 */
async function refresh(grid) {
  const keep = [...grid.selected];
  await load(grid, true, grid.page);
  if (!keep.length) return;
  const mine = grid.token;
  let still = null;
  try { still = await allIds(grid); } catch (err) { toastError(err); }
  if (!still || mine !== grid.token) return;   // the filter changed meanwhile: the selection of the old one is not applied
  const shown = new Set(still);
  setSelected(grid, keep.filter((id) => shown.has(id)));
}
/**
 * Ids of every image of the current filter, in one request that answers only the ids (#855); null when the
 * filter changed while it was on its way, so the selection of an old filter is never applied.
 * @param {ImageGrid} grid
 * @returns {Promise<string[]|null>} The ids, or null.
 */
async function allIds(grid) {
  const mine = grid.token;
  const q = grid.query();
  const params = filterParams(q, 0, 1);
  params.set('ids_only', 'true');
  const data = await readImages(grid.projectId, params, q.ids);
  return mine === grid.token ? (data.ids || []) : null;
}
/**
 * Whether a key goes to a field where text is typed (the value of a card): Ctrl+A there selects the text.
 * @param {EventTarget|null} target Where the key was pressed.
 * @returns {boolean} True in a text field.
 */
function typing(target) {
  const node = /** @type {HTMLElement|null} */ (target);
  if (!node || !node.tagName) return false;
  if (node.tagName === 'TEXTAREA' || node.isContentEditable) return true;
  return node.tagName === 'INPUT' && !['checkbox', 'radio', 'button'].includes(/** @type {HTMLInputElement} */ (node).type);
}
/**
 * Ctrl+A: marks every image of the filter, on every page (one request for the ids, as Select all).
 * @param {ImageGrid} grid
 * @returns {Promise<void>} Once the images are marked.
 */
export async function selectEvery(grid) {
  try {
    const ids = await allIds(grid);
    if (ids) setSelected(grid, ids);
  } catch (err) { toastError(err); }
}
/**
 * Marks exactly these images.
 * @param {ImageGrid} grid
 * @param {string[]} ids The ids to mark.
 */
function setSelected(grid, ids) {
  grid.selected.clear();
  ids.forEach((id) => grid.selected.add(id));
  grid.anchor = null;
  paintMarks(grid);
  fire(grid);
}
/**
 * Shows on the cards of the page which images are marked.
 * @param {ImageGrid} grid
 */
function paintMarks(grid) {
  grid.list.classList.toggle('selecting', grid.selected.size > 0);
  /** @type {NodeListOf<HTMLElement>} */ (grid.list.querySelectorAll('.thumb')).forEach((li) => {
    const on = grid.selected.has(li.dataset.id);
    li.classList.toggle('is-selected', on);
    const cb = /** @type {HTMLInputElement|null} */ (li.querySelector('input[type=checkbox]'));
    if (cb) cb.checked = on;
  });
}
