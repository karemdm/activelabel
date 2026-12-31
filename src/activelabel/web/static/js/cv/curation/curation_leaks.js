// @ts-check
/* Step 3, Curation: the Leaks tile (#4117), as in the Continuous Learning (curation-groups.js): the groups of
 * near-copies that fall in different parts of a split version, each card with a few thumbnails and the part of each
 * image, Select group and Exclude all but one (with Undo). The image that stays is a suggestion (the one of the first
 * part); a click on another picture of the group keeps that one. */
import { leakPartName } from '../datasets/leaks.js';
import { excludeIds } from '../images/bulk_exclude.js';
import { api } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/** The thumbnails a card shows, as in the Continuous Learning. */
export const SHOWN = 6;
/** The groups read at a time. */
export const LEAKS_PAGE = 20;

/**
 * One image of a group, as the server sends it.
 * @typedef {{id: string, name: string, part: string, state: string}} LeakImage
 */
/**
 * One group of near-copies.
 * @typedef {{id: string, images: LeakImage[]}} LeakGroup
 */
/**
 * What the block keeps.
 * @typedef {object} LeaksState
 * @property {number} projectId The project.
 * @property {() => number|null} task The task Curation is limited to.
 * @property {(ids: string[]) => unknown} select Makes the images the selection of the grid.
 * @property {() => unknown} changed Reads Curation again after images were excluded (or brought back).
 * @property {() => void} openSplit Opens the Data split step.
 * @property {(n: number|null) => void} count Tells the tile how many groups leak (null while unknown).
 * @property {HTMLElement} node The block.
 * @property {Record<string, any>|null} data The last answer (its `groups` grow with each page).
 * @property {number|null} version The version asked for, or null for the latest.
 * @property {Map<string, string>} chosen The image chosen to stay, by group.
 * @property {number} asked The number of the last reading: an older answer is dropped.
 */

/**
 * The image a group keeps when the others are excluded: the one chosen on the card while it is active, else the
 * first active one (the groups come ordered by part: train first).
 * @param {LeakImage[]} images The images of the group.
 * @param {string} [chosen] The image chosen on the card.
 * @returns {string|null} The id kept, or null when none is active.
 */
export function keptImage(images, chosen) {
  const active = images.filter((x) => x.state === 'active');
  if (active.some((x) => x.id === chosen)) return chosen || null;
  return active.length ? active[0].id : null;
}

/**
 * The thumbnails a card shows: the first `SHOWN` images, the one kept taking the last place when it is beyond them.
 * @param {LeakImage[]} images The images of the group.
 * @param {string|null} kept The id kept.
 * @returns {LeakImage[]} At most `SHOWN` images.
 */
export function shownImages(images, kept) {
  const shown = images.slice(0, SHOWN);
  const chosen = images.find((x) => x.id === kept);
  if (chosen && !shown.includes(chosen)) shown[SHOWN - 1] = chosen;
  return shown;
}

/**
 * The head line of a card: the parts the group crosses and how many images it has ("Train × Test: 3 near-copies").
 * @param {LeakImage[]} images The images of the group.
 * @returns {string} The line.
 */
export function leakHead(images) {
  const parts = [...new Set(images.map((x) => x.part))].map(leakPartName).join(' × ');
  return tn('cur.leaks.head', images.length, { parts, n: num(images.length) });
}

/**
 * The Leaks block of Curation.
 * @param {{projectId: number, task: () => number|null, select: (ids: string[]) => unknown, changed: () => unknown,
 *   openSplit: () => void, count: (n: number|null) => void}} o What it needs from the step.
 * @returns {{node: HTMLElement, load: (version?: number|null) => Promise<void>, draw: () => void}} The block.
 */
export function leaksBlock(o) {
  /** @type {LeaksState} */
  const state = { ...o, node: el('div', { class: 'cur-leaks', 'data-testid': 'cur-leaks' }), data: null, version: null, chosen: new Map(), asked: 0 };
  return { node: state.node, load: (version) => load(state, version), draw: () => draw(state) };
}

/**
 * The address of a page of groups.
 * @param {LeaksState} state The block.
 * @param {number} offset The first group.
 * @returns {string} The address.
 */
function pageUrl(state, offset) {
  const params = new URLSearchParams({ offset: String(offset), limit: String(LEAKS_PAGE) });
  const task = state.task();
  if (task != null) params.set('task', String(task));
  if (state.version != null) params.set('version', String(state.version));
  return `/projects/${state.projectId}/curation/leaks?${params}`;
}

/**
 * Reads the first page of groups again (of another version when one is given) and draws.
 * @param {LeaksState} state The block.
 * @param {number|null} [version] The version to show; undefined keeps the one shown.
 * @returns {Promise<void>}
 */
async function load(state, version) {
  if (version !== undefined) state.version = version;
  const asked = ++state.asked;
  try {
    const data = await api('GET', pageUrl(state, 0));
    if (asked !== state.asked) return;
    state.data = data;
  } catch (err) {
    if (asked !== state.asked) return;
    state.data = null;
    toastError(err);
  }
  state.count(state.data && state.data.checked ? state.data.groups_total : null);
  draw(state);
}

/**
 * Reads the next page of groups and draws.
 * @param {LeaksState} state The block.
 * @returns {Promise<void>}
 */
async function more(state) {
  const data = state.data;
  if (!data) return;
  try {
    const page = await api('GET', pageUrl(state, data.groups.length));
    if (state.data !== data) return;
    data.groups.push(...page.groups);
  } catch (err) { toastError(err); }
  draw(state);
}

/**
 * Draws the block: a line when there is nothing to show, else the total, the hint and the cards.
 * @param {LeaksState} state The block.
 */
function draw(state) {
  const d = state.data;
  if (!d) { fill(state.node, el('p', { class: 'muted' }, t('common.loading'))); return; }
  if (d.version == null) {
    fill(state.node, el('p', { class: 'muted' }, t('cur.leaks.no_version')),
      el('button', { type: 'button', class: 'btn', 'data-act': 'leaks-split', onclick: () => state.openSplit() }, t('cur.leaks.open_split')));
    return;
  }
  const version = el('p', { class: 'muted cur-leaks-version' }, t('cur.leaks.version', { n: num(d.version) }));
  if (!d.checked) { fill(state.node, version, el('p', { class: 'muted' }, t('cur.leaks.not_checked'))); return; }
  if (!d.groups_total) { fill(state.node, version, el('p', { class: 'muted', 'data-testid': 'cur-leaks-none' }, t('cur.leaks.none'))); return; }
  const left = d.groups_total - d.groups.length;
  fill(state.node,
    el('p', { class: 'muted cur-leaks-version' }, t('cur.leaks.version', { n: num(d.version) }), ' · ', tn('cur.leaks.total', d.groups_total, { n: num(d.groups_total), images: num(d.images_total) })),
    d.partial ? el('p', { class: 'muted' }, t('cur.leaks.partial')) : null,
    el('p', { class: 'muted' }, t('cur.leaks.keep_hint')),
    el('div', { class: 'cur-leak-cards' }, ...d.groups.map((g) => groupCard(state, g))),
    left > 0 ? el('button', { type: 'button', class: 'btn small', 'data-act': 'leaks-more', onclick: once(() => more(state)) }, t('cur.groups_more', { n: num(Math.min(LEAKS_PAGE, left)) })) : null);
}

/**
 * One group card: the head line, the thumbnails with their part, and its buttons.
 * @param {LeaksState} state The block.
 * @param {LeakGroup} group The group.
 * @returns {HTMLElement} The card.
 */
function groupCard(state, group) {
  const kept = keptImage(group.images, state.chosen.get(group.id));
  const rest = group.images.filter((x) => x.state === 'active' && x.id !== kept).map((x) => x.id);
  const keep = (id) => () => { state.chosen.set(group.id, id); draw(state); };
  const hidden = group.images.length - SHOWN;
  return el('article', { class: 'cur-group cur-leak-group', 'data-group': group.id },
    el('p', { class: 'cur-group-head' }, leakHead(group.images)),
    el('div', { class: 'cur-group-images' }, ...shownImages(group.images, kept).map((x) => thumbnail(state, x, x.id === kept, x.state === 'active' ? keep(x.id) : null))),
    hidden > 0 ? el('p', { class: 'muted' }, tn('cur.leaks.and_more', hidden, { n: num(hidden) })) : null,
    el('div', { class: 'cur-group-actions' },
      el('button', { type: 'button', class: 'btn small', 'data-act': 'leaks-select', onclick: () => state.select(group.images.filter((x) => x.state === 'active').map((x) => x.id)) }, t('cur.leaks.select_group')),
      el('button', { type: 'button', class: 'btn small', 'data-act': 'leaks-exclude-rest', title: t('cur.leaks.exclude_rest_hint'), disabled: !rest.length, onclick: once(() => excludeRest(state, rest)) }, t('cur.leaks.exclude_rest'))));
}

/**
 * One thumbnail: the picture (a button that keeps the image, for an active one), the mark of the image kept, the
 * part as its role and the name.
 * @param {LeaksState} state The block.
 * @param {LeakImage} image The image.
 * @param {boolean} kept Whether it is the image that stays.
 * @param {(() => void)|null} onKeep What keeps it, or null when it cannot be kept.
 * @returns {HTMLElement} The figure.
 */
function thumbnail(state, image, kept, onKeep) {
  const picture = el('img', { src: `/api/projects/${state.projectId}/images/${image.id}/thumb`, alt: '', loading: 'lazy', width: '120', height: '120' });
  const label = t('cur.leaks.keep_this', { name: image.name });
  return el('figure', { class: `cur-group-image${kept ? ' is-kept' : ''}${image.state !== 'active' ? ' is-excluded' : ''}`, 'data-image': image.id },
    onKeep ? el('button', { type: 'button', class: 'cur-group-open', 'aria-pressed': String(kept), 'aria-label': label, title: label, onclick: onKeep }, picture) : picture,
    el('span', { class: `cur-role cur-role-${image.part}` }, image.state === 'active' ? leakPartName(image.part) : `${leakPartName(image.part)} · ${t('cur.leaks.excluded')}`),
    kept ? el('span', { class: 'cur-kept-badge' }, t('cur.kept')) : null,
    el('span', { class: 'cur-group-name', translate: 'no', title: image.name }, image.name));
}

/**
 * Excludes every active image of a group but the one kept (asking first), with Undo in the toast.
 * @param {LeaksState} state The block.
 * @param {string[]} ids The images to exclude.
 * @returns {Promise<void>}
 */
async function excludeRest(state, ids) {
  await excludeIds({ projectId: state.projectId, ids, reason: 'near_duplicate', done: () => state.changed() });
}
