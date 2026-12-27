// @ts-check
/* The groups of similar images in Explore (#1324, #1738): images that are alike on the similarity map but are not
 * copies of each other. The cut-off follows the network of the map (a percentile of the nearest-neighbor distances)
 * and can be moved, with the count of groups at once. Each group has a center image and only the images close to that
 * center (no chains); its card tells its size and distance and offers to show it in the grid or to keep one image
 * and exclude the others. The groups come a page at a time. Without the map's embeddings the block offers to
 * compute them. */
import { excludeIds } from '../images/bulk_exclude.js';
import { api } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { nf4, num, t, tn } from '../../shell/i18n.js';
import { pager } from '../../shell/pager.js';

/** Groups per page. */
export const PAGE = 12;
/** The pause, in milliseconds, after the last move of the cut-off before the groups are asked again. */
const CUTOFF_PAUSE_MS = 300;
/** Steps of the cut-off slider between its lowest and highest value. */
const STEPS = 100;

/**
 * One group of similar images, as the server sends it.
 * @typedef {{ids: string[], distance: number}} SimilarGroup
 */

/**
 * What the block asks of the Explore step.
 * @typedef {object} SimilarBandPage
 * @property {number} projectId The project.
 * @property {(button: HTMLElement) => void} compute Starts the similarity map.
 * @property {(items: {id: string, name: string}[], index: number) => void} [onOpen] Shows an image of a group.
 * @property {(ids: string[]) => void} [show] Shows the images of a group in the grid, selected.
 * @property {() => unknown} [changed] Runs after images were excluded (the step reads itself again).
 * @property {(total: number|null) => void} [onCount] Tells how many groups there are (null: not known).
 * @property {boolean} [deferred] The block starts hidden (a tab not open): the groups are counted, but their cards and
 *  thumbnails are drawn only once `show` is called.
 */

/**
 * What the block keeps between drawings.
 * @typedef {object} SimilarBandState
 * @property {SimilarBandPage} page What the step gives the block.
 * @property {HTMLElement} node The block's section.
 * @property {any} data The last answer of the server (null before it).
 * @property {boolean|null} ready Whether the map is ready (null: not read yet).
 * @property {number|null} distance The cut-off chosen (null: the map's default).
 * @property {number} offset The first group of the page.
 * @property {number} turn The number of the last request (an older answer is dropped).
 * @property {number} timer The pending request after a move of the cut-off.
 * @property {Map<string, {id: string, name: string}>} images The names of the images of the groups, once asked.
 * @property {Map<string, string>} keep The image to keep of each group, by the group's center.
 * @property {boolean} shown Whether the block was shown (before it, the cards and their thumbnails are not drawn).
 */

/** What the block says in place of the groups: the loading state (`ready` null, nothing is known yet #1358), the
 *  "not computed" state (with its button) or the empty state; `null` when there are groups to list.
 * @param {boolean|null} ready Whether the map is ready.
 * @param {any} data The answer of the server, or null before it.
 * @returns {'loading'|'not_computed'|'none'|null} The state. */
export function emptyKind(ready, data) {
  if (ready == null || (ready && !data)) return 'loading';
  if (!ready || !data.ready) return 'not_computed';
  return data.groups.length ? null : 'none';
}

/** The query of a page of groups.
 * @param {number|null} distance The cut-off (null: the default).
 * @param {number} offset The first group.
 * @returns {string} The query string. */
export function groupsQuery(distance, offset) {
  const q = new URLSearchParams({ offset: String(offset), limit: String(PAGE) });
  if (distance != null) q.set('distance', String(distance));
  return q.toString();
}

/** The images of a group that "keep one, exclude the others" excludes.
 * @param {SimilarGroup} group The group.
 * @param {string|undefined} kept The image chosen to stay (the center when none was chosen).
 * @returns {string[]} The others. */
export function othersOf(group, kept) {
  const stays = kept && group.ids.includes(kept) ? kept : group.ids[0];
  return group.ids.filter((id) => id !== stays);
}

/** The block. Returns {node, set(ready), reload(), show()}: `set` tells whether the map is ready (null: not read yet,
 *  the block shows that it is loading) and reads the groups when it is; `reload` reads them again (images were
 *  excluded); `show` draws the cards of a deferred block, when its tab opens.
 * @param {SimilarBandPage} page What the step gives the block.
 *  @returns {{node: HTMLElement, set: function(*): void, reload: function(): void, show: function(): void}} The block. */
export function similarBandBlock(page) {
  /** @type {SimilarBandState} */
  const state = { page, node: el('section', { class: 'sim cur-similar', 'aria-labelledby': 'h-similar' }), data: null, ready: null, distance: null, offset: 0, turn: 0, timer: 0, images: new Map(), keep: new Map(), shown: !page.deferred };
  draw(state);
  return {
    node: state.node,
    set: (ready) => {
      const was = state.ready;
      state.ready = ready == null ? null : !!ready;
      if (state.ready && was !== true) load(state); else if (!state.ready) { state.data = null; draw(state); page.onCount?.(null); }
    },
    reload: () => { if (state.ready) load(state); },
    show: () => { if (!state.shown) { state.shown = true; draw(state); } },
  };
}

/** Reads the page of groups of the cut-off chosen, then draws them.
 *  @param {SimilarBandState} state */
async function load(state) {
  const turn = ++state.turn;
  try {
    const data = await api('GET', `/projects/${state.page.projectId}/curation/similarity/similar-groups?${groupsQuery(state.distance, state.offset)}`);
    if (turn !== state.turn) return;
    state.data = data;
    state.offset = data.offset || 0;
  } catch {
    if (turn !== state.turn) return;
    state.data = { ready: false, groups: [], total: 0, images: 0 };
  }
  draw(state);
  state.page.onCount?.(state.data.ready ? state.data.total : null);
}

/** Reads the names the groups listed do not have yet, then draws again.
 *  @param {SimilarBandState} state
 *  @param {SimilarGroup[]} groups */
async function loadNames(state, groups) {
  const missing = [...new Set(groups.flatMap((g) => g.ids))].filter((id) => !state.images.has(id));
  if (!missing.length) return;
  missing.forEach((id) => state.images.set(id, { id, name: '' }));   // asked once, even if the answer fails
  try {
    const found = await api('GET', `/projects/${state.page.projectId}/images?status=all&limit=500&ids=${encodeURIComponent(missing.join(','))}`);
    for (const item of (found && found.items) || []) state.images.set(item.id, item);
    draw(state);
  } catch { /* the images stay without names */ }
}

/** The cut-off slider with its value, the count it finds and the way back to the default.
 *  @param {SimilarBandState} state */
function cutoffControl(state) {
  const d = state.data;
  const step = d.max > d.min ? (d.max - d.min) / STEPS : 0.0001;
  const value = el('output', { for: 'similar-cutoff', class: 'sim-cutoff-value' }, nf4.format(d.distance));
  const input = /** @type {HTMLInputElement} */ (el('input', {
    id: 'similar-cutoff', type: 'range', min: String(d.min), max: String(d.max), step: String(step), value: String(d.distance),
    disabled: d.max <= d.min, 'aria-describedby': 'similar-cutoff-help',
    oninput: () => {
      value.textContent = nf4.format(Number(input.value));
      window.clearTimeout(state.timer);
      state.timer = window.setTimeout(() => { state.distance = Number(input.value); state.offset = 0; load(state); }, CUTOFF_PAUSE_MS);
    },
  }));
  const isDefault = state.distance == null || Math.abs(d.distance - d.default) < 1e-9;
  return el('div', { class: 'sim-cutoff' },
    el('label', { for: 'similar-cutoff' }, t('similar.cutoff')), input, value,
    isDefault ? null : el('button', { type: 'button', class: 'btn small', id: 'similar-default', 'data-act': 'similar-default', onclick: () => { state.distance = null; state.offset = 0; load(state); } }, t('similar.default')),
    el('span', { class: 'muted', id: 'similar-count', 'aria-live': 'polite' }, `${tn('cur.groups_count', d.total)} · ${tn('similar.images', d.images, { n: num(d.images) })}`),
    el('p', { class: 'hint', id: 'similar-cutoff-help' }, t('similar.cutoff_help', { near: nf4.format(d.near) })));
}

/** @param {SimilarBandState} state @param {SimilarGroup} group @param {string} id @param {number} i */
function groupImage(state, group, id, i) {
  const items = group.ids.map((g) => state.images.get(g) || { id: g, name: '' });
  const name = items[i].name || '';
  const label = name || t('cur.group_image', { n: i + 1 });
  const kept = othersOf(group, state.keep.get(group.ids[0])).indexOf(id) < 0;
  return el('figure', { class: `cur-group-image${kept ? ' is-kept' : ''}`, 'data-image': id },
    el('button', { type: 'button', class: 'cur-group-open', 'aria-label': label, onclick: () => state.page.onOpen?.(items, i) },
      el('img', { src: `/api/projects/${state.page.projectId}/images/${id}/thumb`, alt: label, loading: 'lazy', width: '120', height: '120' })),
    name ? el('span', { class: 'cur-group-name', title: name, translate: 'no' }, name) : null,
    kept
      ? el('figcaption', { class: 'cur-kept-badge' }, t('cur.kept'))
      : el('button', { type: 'button', class: 'btn small', 'data-act': 'similar-keep', 'aria-label': `${t('cur.keep_this')}: ${label}`, onclick: () => { state.keep.set(group.ids[0], id); draw(state); } }, t('cur.keep_this')));
}

/** @param {SimilarBandState} state @param {SimilarGroup} group @param {number} k */
function groupCard(state, group, k) {
  const others = othersOf(group, state.keep.get(group.ids[0]));
  return el('li', { class: 'cur-group sim-group', 'data-similar-group': String(state.offset + k) },
    el('div', { class: 'sim-group-head' },
      el('strong', null, t('similar.group', { n: num(state.offset + k + 1) })),
      el('span', { class: 'muted' }, tn('similar.group_size', group.ids.length, { n: num(group.ids.length), d: nf4.format(group.distance) })),
      el('span', { class: 'sim-group-actions' },
        state.page.show ? el('button', { type: 'button', class: 'btn small', 'data-act': 'similar-show', title: t('similar.show_help'), onclick: () => state.page.show?.(group.ids) }, t('similar.show')) : null,
        el('button', { type: 'button', class: 'btn small', 'data-act': 'similar-exclude', onclick: once(() => excludeOthers(state, others)) }, tn('similar.exclude_others', others.length, { n: num(others.length) })))),
    el('div', { class: 'cur-group-images' }, ...group.ids.map((id, i) => groupImage(state, group, id, i))));
}

/** Excludes the images of a group but the one kept (asking first), then reads the groups again.
 *  @param {SimilarBandState} state @param {string[]} ids */
async function excludeOthers(state, ids) {
  await excludeIds({ projectId: state.page.projectId, ids, reason: 'manual', done: () => (state.page.changed ? state.page.changed() : load(state)) });
}

/** @param {SimilarBandState} state */
function body(state) {
  const kind = emptyKind(state.ready, state.data);
  if (kind === 'loading') return [el('p', { class: 'hint', id: 'similar-loading', role: 'status' }, t('common.loading'))];
  if (kind === 'not_computed') {
    return [el('p', { class: 'hint', id: 'similar-not-computed' }, el('strong', null, t('sim.not_computed')), ' ', t('similar.needs_map')),
      el('div', { class: 'cur-actions' }, el('button', { type: 'button', class: 'btn', onclick: (e) => state.page.compute(e.currentTarget) }, t('sim.compute')))];
  }
  const control = cutoffControl(state);
  if (kind === 'none') return [control, el('p', { class: 'hint', id: 'similar-none' }, t('similar.none'))];
  if (!state.shown) return [control];   // a hidden tab asks no thumbnails nor names
  const groups = /** @type {SimilarGroup[]} */ (state.data.groups);
  loadNames(state, groups);
  const pages = pager({ page: Math.floor(state.offset / PAGE), size: PAGE, total: state.data.total, id: 'similar-pager', onGo: (p) => { state.offset = p * PAGE; load(state); } });
  return [control, el('ol', { class: 'cur-group-list' }, ...groups.map((g, k) => groupCard(state, g, k))), pages];
}

/** @param {SimilarBandState} state */
function draw(state) {
  const focused = document.activeElement && state.node.contains(document.activeElement) ? document.activeElement.id : '';
  fill(state.node,
    el('h2', { id: 'h-similar' }, t('similar.title')),
    el('p', { class: 'muted' }, t('similar.intro')),
    ...body(state));
  /* the slider keeps the focus when the groups come back; "back to the default" goes away and leaves it on the slider */
  if (focused) (document.getElementById(focused) || document.getElementById('similar-cutoff'))?.focus();
}
