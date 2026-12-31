// @ts-check
/* The gallery over the similarity map (#1408, #1416, #3985): the images of a cluster, a drawn group or a selection as
 * tiles, all of them marked at first, on the whole screen as in the Continuous Learning. The head names the group with
 * its marks, has the chips of the annotation states with their counts (a chip shows only its images), the same
 * Annotations switch as Images, the sizes S M L (L by default) and Back; the tiles show the file name and the shapes.
 * Space unmarks (or marks again) the tile in focus, the arrows, Home, End, PgUp and PgDn move, `[` and `]` go to the
 * previous and next cluster, Esc closes it and gives the focus back; what the footer does (Annotate N, the class of a
 * classification project, Tag, Exclude) is done on the marked images only. Any part of the page opens it with
 * `openMapGallery`. */
import { bulkClassBar } from '../images/bulk_class.js';
import { excludeIds } from '../images/bulk_exclude.js';
import { gridScope } from './map_task.js';
import { neighbour } from '../images/grid.js';
import { thumbLabels } from '../images/thumb_labels.js';
import { tagDialog } from './map_actions.js';
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { readItem, writeItem } from '../../shell/storage.js';

/** The sizes of a tile (px), by density: compact, medium, large. */
export const DENSITIES = [96, 140, 200];
const DENSITY_KEY = 'al-map-gallery-density';
/** The letters of the sizes, as the grids of Images and Curation name them (`grid.size_s`...). */
const SIZE_NAMES = ['s', 'm', 'l'];
/** The annotation states the chips filter by, with their names in the filters of Images. */
export const STATES = { yes: 'gal.annotated', progress: 'gal.in_progress', no: 'gal.status_no', pre: 'gal.preannotated' };
const INFO_CHUNK = 200;
const PAGE = 300;       // tiles drawn at a time: more come as the end of the grid nears (#1743)
const PARALLEL = 4;     // pages of image info read at once

/**
 * @typedef {{projectId: number, ids: string[], title: string,
 *   step?: ((direction: number) => Promise<{ids: string[], title: string}|null>)|null, onChange?: () => void, onAnnotate?: ((ids: string[]) => void)|null,
 *   bulk?: {project: () => {task: string, classes: string[]}|null, changed: () => void}|null}} GalleryOptions
 *   What the gallery needs: the project, the images and the name shown in the header, the element the overlay covers
 *   (the body of the step) and the one it starts under (its tabs), how to move to the next (+1) or previous (-1)
 *   cluster (none: the arrows are off), what runs after images were excluded, what "Annotate N" does with the marked ones (none: no button) and, for a project that gives it (a
 *   classification one), the class bar of the footer (`project`: the project now; `changed`: runs after labels changed).
 * @typedef {{node: HTMLElement, close: () => void, marked: () => string[], items: () => {id: string}[],
 *   unmark: (ids: string[]) => void, show: (ids: string[], title: string) => void}} GalleryApi
 *   What the caller can do with an open gallery: its element, close it, the ids marked now, the images it shows, and
 *   show other images.
 */

/** The gallery open now (one at a time: opening another replaces it). */
let current = null;

/**
 * The ids of the images of a scope of the map, as the gallery of the step shows them.
 * @param {number} projectId The project.
 * @param {string} scope The scope (a cluster, the images without one or a drawn group).
 * @param {number|null} [task] The task whose images count, or null for every image.
 * @returns {Promise<string[]>} The ids of the active images, in the order of the list.
 */
export async function scopeImageIds(projectId, scope, task = null) {
  const q = gridScope(scope, task);
  const params = new URLSearchParams({ status: 'active', offset: '0', limit: '1', ids_only: 'true' });
  if (q.group != null) params.set('group', String(q.group));
  if (q.drawn) params.set('drawn', q.drawn);
  if (q.task != null) params.set('task', String(q.task));
  const data = await api('GET', `/projects/${projectId}/images?${params}`);
  return data.ids || [];
}

/**
 * What the header says about the marks.
 * @param {string} title The name of the cluster or selection ("Cluster 3").
 * @param {number} marked How many images are marked.
 * @param {number} total How many the gallery shows.
 * @returns {string} "Cluster 3 · 24 of 24 marked".
 */
export function headText(title, marked, total) {
  return `${title} · ${tn('mgal.marked', total, { marked: num(marked), total: num(total) })}`;
}

/**
 * The counts of the annotation states of the images shown, added up from the pages of their info.
 * @param {Record<string, number>|null} sum The counts so far (null: none yet).
 * @param {{facets?: {annotated?: Record<string, number>}}} page A page of the image list read with its facets.
 * @returns {Record<string, number>} The counts with those of the page.
 */
export function addStates(sum, page) {
  const counts = (page.facets && page.facets.annotated) || {};
  const out = { ...(sum || {}) };
  for (const state of Object.keys(STATES)) out[state] = (out[state] || 0) + (counts[state] || 0);
  return out;
}

/**
 * Opens the gallery.
 * @param {GalleryOptions} o See {@link GalleryOptions}.
 * @returns {GalleryApi} The gallery.
 */
export function openMapGallery(o) {
  if (current) current.close();
  const g = {
    o, ids: [...o.ids], all: [...o.ids], title: o.title, marked: new Set(o.ids), at: 0, tiles: new Map(),
    role: /** @type {string|null} */ (null), states: /** @type {Record<string, number>|null} */ (null), byId: new Map(),
    labels: thumbLabels({ projectId: o.projectId }), chips: el('div', { class: 'mgal-chips', role: 'group', 'aria-label': t('gal.status') }),
    density: savedDensity(), opener: document.activeElement, token: 0,
    head: el('h2', { id: 'mgal-title', class: 'mgal-title', 'aria-live': 'polite' }),
    grid: el('div', { class: 'mgal-grid', role: 'group', 'aria-labelledby': 'mgal-title' }),
    empty: el('p', { class: 'mgal-empty muted', hidden: true }, t('mgal.empty')),
    more: el('div', { class: 'mgal-more', 'aria-hidden': 'true' }), shown: 0, observer: /** @type {IntersectionObserver|null} */ (null),
    /** @type {Record<string, HTMLButtonElement>} */ buttons: {},
    info: /** @type {object[]} */ ([]), infoToken: 0, bulk: null,
  };
  g.bulk = o.bulk ? classBar(g) : null;
  g.node = el('section', { class: 'map-gallery', id: 'map-gallery', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'mgal-title' },
    header(g), g.chips, el('div', { class: 'mgal-body' }, g.grid, g.more, g.empty), g.bulk ? g.bulk.notice : null, footer(g));
  g.node.addEventListener('keydown', (e) => keydown(g, e));
  document.body.appendChild(g.node);
  g.release = holdPage(g.node);
  g.observer = watchEnd(g);
  g.grid.classList.toggle('no-labels', !g.labels.on());
  draw(g);
  loadInfo(g);
  focusTile(g, 0);
  g.api = {
    node: g.node, close: () => close(g), marked: () => [...g.marked], items: () => g.ids.map((id) => ({ id })),
    unmark: (ids) => { ids.forEach((id) => g.marked.delete(id)); refresh(g); },
    show: (ids, title) => show(g, ids, title),
  };
  current = g.api;
  return g.api;
}

/**
 * Makes the rest of the page inert while the gallery is open, as it says it is a modal dialog (`aria-modal`): the top
 * bar, the menu and the tabs cannot be reached by Tab, by a click or by a screen reader. What tells the person
 * something (the toasts, the live regions) is left out, and so is anything that was inert already.
 * @param {HTMLElement} node The gallery.
 * @returns {() => void} Gives the page back as it was.
 */
function holdPage(node) {
  const held = [...document.body.children].filter((child) => child !== node
    && !child.hasAttribute('inert') && !/^(SCRIPT|LINK|STYLE)$/.test(child.tagName) && child.id !== 'toasts'
    && !child.matches('[aria-live], [role="status"], [role="alert"], dialog[open]'));
  for (const child of held) child.setAttribute('inert', '');
  return () => { for (const child of held) child.removeAttribute('inert'); };
}

/** The size the person chose last (an index of DENSITIES; the large one by default, as in the Continuous Learning). */
function savedDensity() {
  const kept = readItem(DENSITY_KEY);
  const n = Number(kept);
  return kept != null && kept !== '' && n >= 0 && n < DENSITIES.length ? n : DENSITIES.length - 1;
}

/**
 * One of the arrows to the previous (-1) or next (+1) cluster: its name, with its key in the tip.
 * @param {any} g The state of the gallery.
 * @param {string} key The key that does the same.
 * @param {number} direction -1 or +1.
 * @param {string} label The name of the button.
 * @returns {HTMLButtonElement} The button.
 */
function arrow(g, key, direction, label) {
  const b = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn small mgal-step', title: `${label} (${key})`, 'aria-keyshortcuts': key, onclick: () => go(g, direction) },
    direction < 0 ? el('span', { 'aria-hidden': 'true' }, '‹') : null, label, direction > 0 ? el('span', { 'aria-hidden': 'true' }, '›') : null));
  g.buttons[`step${direction}`] = b;
  return b;
}

/**
 * The sizes S M L of the tiles, a segmented control as over the grids of Images and Curation.
 * @param {any} g The state of the gallery.
 * @returns {HTMLElement} The control.
 */
function sizes(g) {
  return el('div', { class: 'seg grid-size mgal-sizes', role: 'radiogroup', 'aria-label': t('grid.size') }, SIZE_NAMES.map((size, i) => el('label', { class: 'seg-opt', title: t(`grid.size_${size}_help`) },
    el('input', { type: 'radio', name: 'mgal-size', value: String(i), class: 'sr-only', checked: i === g.density, 'aria-label': t(`grid.size_${size}_help`), onchange: () => { g.density = i; save(g); sizeTiles(g); } }),
    el('span', { 'aria-hidden': 'true' }, t(`grid.size_${size}`)))));
}

/**
 * The switch of the shapes on the tiles: the one of Images (the same choice, kept in this browser).
 * @param {any} g The state of the gallery.
 * @returns {HTMLButtonElement} The switch.
 */
function labelsSwitch(g) {
  const on = g.labels.on();
  const b = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: on ? 'chip-btn active' : 'chip-btn', id: 'mgal-labels', 'aria-pressed': String(on) }, t('gal.labels')));
  b.addEventListener('click', () => {
    const next = !g.labels.on();
    g.labels.setOn(next);
    b.setAttribute('aria-pressed', String(next));
    b.classList.toggle('active', next);
    g.grid.classList.toggle('no-labels', !next);
  });
  return b;
}

/** The header: the name with the marks, the arrows, the shapes, the sizes and Back. */
function header(g) {
  return el('div', { class: 'mgal-head' }, g.head,
    el('div', { class: 'mgal-head-end' }, arrow(g, '[', -1, t('mgal.prev')), arrow(g, ']', 1, t('mgal.next')), labelsSwitch(g), sizes(g),
      el('button', { type: 'button', class: 'btn small', id: 'mgal-close', title: `${t('mgal.close')} (Esc)`, 'aria-keyshortcuts': 'Escape', onclick: () => close(g) }, t('mgal.close'))));
}

/** The footer: mark all or none on the left, the actions on the marked images on the right (Annotate N first). */
function footer(g) {
  const all = el('button', { type: 'button', class: 'btn small ghost', id: 'mgal-all', onclick: () => markAll(g, g.marked.size < g.ids.length) });
  const tag = el('button', { type: 'button', class: 'btn small', id: 'mgal-tag', onclick: () => tagMarked(g) }, t('mgal.tag'));
  const exclude = el('button', { type: 'button', class: 'btn small', id: 'mgal-exclude', onclick: () => excludeMarked(g) }, t('mgal.exclude'));
  const annotate = g.o.onAnnotate ? el('button', { type: 'button', class: 'btn small primary', id: 'mgal-annotate', onclick: () => g.o.onAnnotate([...g.marked]) }) : null;
  Object.assign(g.buttons, { all, tag, exclude });
  if (annotate) g.buttons.annotate = /** @type {HTMLButtonElement} */ (annotate);
  return el('div', { class: 'mgal-foot' }, el('div', { class: 'mgal-foot-start' }, all, el('span', { class: 'muted mgal-hint' }, t('mgal.hint'))),
    el('div', { class: 'mgal-foot-end', id: 'mgal-actions' }, annotate, g.bulk ? g.bulk.node : null, tag, exclude));
}

/**
 * The chips of the annotation states of the images of the group, with their counts (#3985): one shows only its images,
 * pressed again all of them; a state no image has gets no chip.
 * @param {any} g The state of the gallery.
 */
function drawChips(g) {
  const counts = g.states || {};
  fill(g.chips, ...Object.keys(STATES).filter((state) => counts[state] > 0).map((state) => el('button', {
    type: 'button', class: g.role === state ? 'chip-btn active' : 'chip-btn', 'data-state': state, 'aria-pressed': String(g.role === state),
    onclick: () => filterState(g, state),
  }, `${t(STATES[state])} (${num(counts[state])})`)));
  g.chips.hidden = !g.chips.children.length;
}

/**
 * Shows only the images of an annotation state, all of them marked; the chip pressed again shows the whole group.
 * @param {any} g The state of the gallery.
 * @param {string} state One of STATES.
 */
async function filterState(g, state) {
  g.role = g.role === state ? null : state;
  const mine = ++g.token;
  let ids = g.all;
  if (g.role) {
    try {
      ids = await idsInState(g, g.role);
    } catch (err) { toastError(err); return; }
  }
  if (mine !== g.token) return;
  g.ids = [...ids];
  g.marked = new Set(g.ids);
  drawChips(g);
  draw(g);
  focusTile(g, 0);
}

/**
 * The images of the group in an annotation state, in the order of the group.
 * @param {any} g The state of the gallery.
 * @param {string} state One of STATES.
 * @returns {Promise<string[]>} Their ids.
 */
async function idsInState(g, state) {
  const parts = [];
  for (let from = 0; from < g.all.length; from += INFO_CHUNK) parts.push(g.all.slice(from, from + INFO_CHUNK));
  const kept = new Set();
  for (let k = 0; k < parts.length; k += PARALLEL) {
    const pages = await Promise.all(parts.slice(k, k + PARALLEL).map((part) => api('GET', `/projects/${g.o.projectId}/images?ids=${part.join(',')}&annotated=${state}&ids_only=true&limit=${INFO_CHUNK}`)));
    pages.forEach((data) => (data.ids || []).forEach((id) => kept.add(id)));
  }
  return g.all.filter((id) => kept.has(id));
}

/** Draws the first tiles for `g.ids`; the others come as the grid is scrolled or the focus reaches them. */
function draw(g) {
  g.tiles.clear();
  fill(g.grid);
  g.shown = 0;
  grow(g, PAGE);
  g.empty.hidden = g.ids.length > 0;
  sizeTiles(g);
  refresh(g);
}

/** Draws more tiles to the end of the grid, up to `upto` of them (all of them without an IntersectionObserver). */
function grow(g, upto) {
  const end = g.observer ? Math.min(g.ids.length, upto) : g.ids.length;
  if (end <= g.shown) return;
  const tiles = [];
  for (let i = g.shown; i < end; i++) tiles.push(tile(g, g.ids[i], i));
  g.grid.append(...tiles);
  g.shown = end;
  if (end < g.ids.length && g.observer) { g.observer.unobserve(g.more); g.observer.observe(g.more); }   // still in view: grows again
}

/** Draws more tiles when the end of the grid comes near; null where the browser cannot tell (every tile is drawn). */
function watchEnd(g) {
  if (typeof IntersectionObserver !== 'function') return null;
  const seen = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) grow(g, g.shown + PAGE); },
    { root: g.more.parentElement, rootMargin: '600px' });
  seen.observe(g.more);
  return seen;
}

/** One tile: a thumbnail that is a checkbox, named by its file once its info is read, with its shapes. */
function tile(g, id, index) {
  const on = g.marked.has(id);
  const node = el('div', {
    class: on ? 'mgal-tile is-marked' : 'mgal-tile', role: 'checkbox', 'aria-checked': String(on), tabindex: '-1', 'data-id': id,
    'aria-label': t('mgal.tile', { n: num(index + 1) }),
    onclick: () => { g.at = index; toggle(g, id); node.focus(); },
  }, el('span', { class: 'thumb-btn' }, el('img', { src: `/api/projects/${g.o.projectId}/images/${id}/thumb`, alt: '', loading: 'lazy', width: '160', height: '160' })),
  el('span', { class: 'mgal-name', 'aria-hidden': 'true' }),
  el('span', { class: 'mgal-mark', 'aria-hidden': 'true' }, icon('check', 14)));
  g.tiles.set(id, node);
  named(g, node, g.byId.get(id));
  return node;
}

/**
 * Gives a tile the name of its file and its shapes, once the info of its image is read.
 * @param {any} g The state of the gallery.
 * @param {HTMLElement} node The tile.
 * @param {Record<string, any>|undefined} img The image (`name`, `width`, `height`, `labels`), undefined before it is read.
 */
function named(g, node, img) {
  if (!img || !img.name) return;
  node.setAttribute('aria-label', img.name);
  node.title = img.name;
  /** @type {HTMLElement} */ (node.querySelector('.mgal-name')).textContent = img.name;
  g.labels.decorate(node, img);
}

/** The size of the tiles for the density chosen. */
function sizeTiles(g) {
  g.grid.style.setProperty('--mg-tile', `${DENSITIES[g.density]}px`);
}

/**
 * Keeps the density of the gallery in this browser.
 * @param {any} g The state of the gallery.
 */
function save(g) {
  writeItem(DENSITY_KEY, String(g.density));
}

/** Marks or unmarks one tile. */
function toggle(g, id) {
  if (g.marked.has(id)) g.marked.delete(id); else g.marked.add(id);
  refresh(g);
}

/** Marks all the images or none. */
function markAll(g, on) {
  g.marked = new Set(on ? g.ids : []);
  refresh(g);
}

/** Redraws what depends on the marks: the tiles, the header and the buttons. */
function refresh(g) {
  g.tiles.forEach((node, id) => {
    const on = g.marked.has(id);
    node.classList.toggle('is-marked', on);
    node.setAttribute('aria-checked', String(on));
  });
  g.head.textContent = headText(g.title, g.marked.size, g.ids.length);
  g.buttons.tag.disabled = !g.marked.size;
  g.buttons.exclude.disabled = !g.marked.size;
  g.buttons.all.textContent = g.marked.size < g.ids.length ? t('mgal.mark_all') : t('mgal.unmark_all');
  g.buttons.all.disabled = !g.ids.length;
  if (g.buttons.annotate) {
    g.buttons.annotate.textContent = tn('sel.annotate', g.marked.size, { n: num(g.marked.size) });
    g.buttons.annotate.disabled = !g.marked.size;
  }
  g.buttons['step-1'].disabled = !g.o.step;
  g.buttons.step1.disabled = !g.o.step;
  if (g.bulk) g.bulk.update();
}

/** Puts the focus (and the arrow keys) on one tile. */
function focusTile(g, index) {
  const id = g.ids[Math.max(0, Math.min(index, g.ids.length - 1))];
  g.at = Math.max(0, Math.min(index, g.ids.length - 1));
  if (g.at >= g.shown) grow(g, (Math.floor(g.at / PAGE) + 1) * PAGE);
  g.tiles.forEach((node) => node.setAttribute('tabindex', '-1'));
  const node = g.tiles.get(id);
  if (node) { node.setAttribute('tabindex', '0'); node.focus({ preventScroll: false }); }
}

/** The tiles in a row, as drawn. */
function columnsOf(g) {
  const nodes = /** @type {HTMLElement[]} */ ([...g.grid.children]);
  if (!nodes.length) return 1;
  const second = nodes.findIndex((n) => n.offsetTop !== nodes[0].offsetTop);
  return second > 0 ? second : nodes.length;
}

/**
 * The tile a screen above (-1) or below (+1) the one in focus, the first or last one at the ends.
 * @param {any} g The state of the gallery.
 * @param {number} direction -1 or +1.
 * @returns {number|null} Its index, null when the focus is there already.
 */
function pageStep(g, direction) {
  const first = /** @type {HTMLElement|null} */ (g.grid.firstElementChild);
  const rows = first && first.offsetHeight ? Math.max(1, Math.floor(/** @type {HTMLElement} */ (g.grid.parentElement).clientHeight / first.offsetHeight)) : 1;
  const next = Math.max(0, Math.min(g.ids.length - 1, g.at + direction * rows * columnsOf(g)));
  return next === g.at ? null : next;
}

/** The keys of the gallery: Space, the arrows, Home, End, PgUp, PgDn, `[`, `]` and Esc. */
function keydown(g, e) {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const target = /** @type {HTMLElement} */ (e.target);
  const onTile = target.classList.contains('mgal-tile') || target === g.node;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(g); return; }
  if (e.key === '[' || e.key === ']') { e.preventDefault(); go(g, e.key === ']' ? 1 : -1); return; }
  if (!onTile || !g.ids.length) return;
  if (e.key === ' ') { e.preventDefault(); toggle(g, g.ids[g.at]); return; }
  const next = e.key === 'PageDown' || e.key === 'PageUp' ? pageStep(g, e.key === 'PageDown' ? 1 : -1) : neighbour(g.at, e.key, g.ids.length, columnsOf(g));
  if (next != null) { e.preventDefault(); focusTile(g, next); }
}

/** Shows the previous (-1) or next (+1) cluster, when the page can say which it is. */
async function go(g, direction) {
  if (!g.o.step) return;
  const mine = ++g.token;
  try {
    const next = await g.o.step(direction);
    if (next && mine === g.token) show(g, next.ids, next.title);
  } catch (err) { toastError(err); }
}

/** Shows other images: all of them marked. */
function show(g, ids, title) {
  g.ids = [...ids];
  g.all = [...ids];
  g.title = title;
  g.marked = new Set(ids);
  g.role = null;
  draw(g);
  loadInfo(g);
  focusTile(g, 0);
}

/** The class bar of the footer: the marked images are its selection, and they stay marked after a change (and an undo). */
function classBar(g) {
  const bar = g.o.bulk;
  const grid = {
    get selected() { return g.marked; }, items: () => g.info, reload: () => loadInfo(g), setSelected: () => {},
  };
  return bulkClassBar({ projectId: g.o.projectId, project: bar.project, grid, origin: 'cluster', changed: bar.changed });
}

/**
 * Reads the info of the images of the group, `PARALLEL` pages at a time: their names and shapes for the tiles, the
 * counts of their annotation states for the chips and their classes for the preview of the class bar.
 * @param {any} g The state of the gallery.
 */
async function loadInfo(g) {
  const mine = ++g.infoToken;
  const parts = [];
  for (let from = 0; from < g.all.length; from += INFO_CHUNK) parts.push(g.all.slice(from, from + INFO_CHUNK));
  const found = [];
  g.info = found;
  g.states = null;
  g.byId = new Map();
  drawChips(g);
  try {
    for (let k = 0; k < parts.length; k += PARALLEL) {
      const pages = await Promise.all(parts.slice(k, k + PARALLEL).map((part) => api('GET', `/projects/${g.o.projectId}/images?ids=${part.join(',')}&limit=${INFO_CHUNK}&facets=true`)));
      if (mine !== g.infoToken) return;
      pages.forEach((data) => {
        found.push(...(data.items || []));
        g.states = addStates(g.states, data);
        (data.items || []).forEach((img) => { g.byId.set(img.id, img); const node = g.tiles.get(img.id); if (node) named(g, node, img); });
      });
      drawChips(g);
      if (g.bulk) g.bulk.update();
    }
  } catch (err) { if (mine === g.infoToken) toastError(err); }
}

/** Closes the gallery and gives the focus back to what opened it. */
function close(g) {
  if (g.observer) g.observer.disconnect();
  g.node.remove();
  g.release();   // before the focus goes back: what opened the gallery is reachable again
  if (current && current.node === g.node) current = null;
  if (g.opener && g.opener.isConnected && g.opener.focus) g.opener.focus();
}

/** Adds a tag to the marked images. */
async function tagMarked(g) {
  const ids = [...g.marked];
  const tag = await tagDialog({ scope: '', n: ids.length, name: g.title, label: '', ids });
  if (!tag) return;
  try {
    const r = await api('POST', `/projects/${g.o.projectId}/curation/scope/tag`, { json: { ids, tag } });
    toast(tn('scopeact.tagged', r.total, { tag }), 'success', 5000);
  } catch (err) { toastError(err); }
}

/** Excludes the marked images (they can be brought back) and takes them off the gallery. */
async function excludeMarked(g) {
  const ids = [...g.marked];
  let first = true;   // the gallery drops the images once; an undo only reads the step again
  await excludeIds({ projectId: g.o.projectId, ids, reason: 'manual', done: () => {
    if (first) {
      first = false;
      const gone = new Set(ids);
      g.ids = g.ids.filter((id) => !gone.has(id));
      g.all = g.all.filter((id) => !gone.has(id));
      g.marked = new Set(g.ids.filter((id) => g.marked.has(id)));
      draw(g);
      loadInfo(g);   // the counts of the chips without them
      focusTile(g, 0);
    }
    if (g.o.onChange) g.o.onChange();
  } });
}
