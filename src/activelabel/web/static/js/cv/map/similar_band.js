// @ts-check
/* The band of similar images in the Curation step (#1324): images that are alike on the similarity map but are not
 * copies of each other. Each group is listed with its images side by side, to be looked at (nothing is flagged or
 * excluded here). Groups that are too large (a chain of pairs, not a scene) are left out and counted in a note.
 * Without the similarity map's embeddings the block says it is not computed yet and offers to compute them. */
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/** The groups of an answer's `similar` part, and how many large groups were left out (0 without the part). */
export function bandOf(similar) {
  return { groups: (similar && Array.isArray(similar.groups)) ? similar.groups : [], skipped: Number(similar && similar.skipped) || 0 };
}

/** What the block says in place of the groups: the loading state (`ready` null, nothing is known yet #1358), the
 *  "not computed" state (with its button) or the empty state; `null` when there are groups to list. */
export function emptyKind(ready, groups) {
  if (ready == null) return 'loading';
  if (!ready) return 'not_computed';
  return groups.length ? null : 'none';
}

/**
 * What the block asks of the Curation step.
 * @typedef {object} SimilarBandPage
 * @property {number} projectId The project.
 * @property {(button: HTMLElement) => void} compute Starts the similarity map.
 * @property {(items: {id: number, name: string}[], index: number) => void} [onOpen] Shows an image of a group.
 */

/**
 * What the block keeps between drawings.
 * @typedef {object} SimilarBandState
 * @property {SimilarBandPage} page What the step gives the block.
 * @property {HTMLElement} node The block's section.
 * @property {any} similar The `similar` part of the curation summary, once read.
 * @property {boolean|null} ready Whether the map is ready (null: not read yet).
 * @property {Map<number, {id: number, name: string}>} images The names of the images of the groups, once asked.
 */

/** The block. `page` gives {projectId, compute(button), onOpen(items, index)}: `compute` starts the similarity map and
 *  `onOpen` shows an image of a group (the group's images are the list, #1541). Returns
 *  {node, set(similar, ready)}: `set` draws the band of the curation summary and whether the map is ready (null: not
 *  read yet, the block shows that it is loading).
 * @param {SimilarBandPage} page What the step gives the block. */
export function similarBandBlock(page) {
  /** @type {SimilarBandState} */
  const state = { page, node: el('section', { class: 'sim cur-similar', 'aria-labelledby': 'h-similar' }), similar: null, ready: null, images: new Map() };
  draw(state);
  return { node: state.node, set: (similar, ready) => { state.similar = similar; state.ready = ready == null ? null : !!ready; draw(state); } };
}

/** Reads the names the groups listed do not have yet, then draws again.
 *  @param {SimilarBandState} state */
async function loadNames(state, groups) {
  const missing = [...new Set(groups.flat())].filter((id) => !state.images.has(id));
  if (!missing.length) return;
  missing.forEach((id) => state.images.set(id, { id, name: '' }));   // asked once, even if the answer fails
  try {
    const found = await api('GET', `/projects/${state.page.projectId}/images?status=all&limit=500&ids=${encodeURIComponent(missing.join(','))}`);
    for (const item of (found && found.items) || []) state.images.set(item.id, item);
    draw(state);
  } catch { /* the images stay without names */ }
}

/** @param {SimilarBandState} state */
function groupRow(state, group, k) {
  const items = group.map((id) => state.images.get(id) || { id, name: '' });
  return el('li', { class: 'cur-group', 'data-similar-group': String(k) },
    el('div', { class: 'cur-group-images' }, ...items.map((item, i) => {
      const name = item.name || '';
      return el('figure', { class: 'cur-group-image', 'data-image': item.id },
        el('button', { type: 'button', class: 'cur-group-open', 'aria-label': name || t('cur.group_image', { n: i + 1 }), onclick: () => state.page.onOpen?.(items, i) },
          el('img', { src: `/api/projects/${state.page.projectId}/images/${item.id}/thumb`, alt: name || t('cur.group_image', { n: i + 1 }), loading: 'lazy', width: '120', height: '120' })),
        name ? el('span', { class: 'cur-group-name', title: name }, name) : null);
    })));
}

/** @param {SimilarBandState} state */
function body(state) {
  const { groups, skipped } = bandOf(state.similar);
  const kind = emptyKind(state.ready, groups);
  if (kind === 'loading') return [el('p', { class: 'hint', id: 'similar-loading', role: 'status' }, t('common.loading'))];
  if (kind === 'not_computed') {
    return [el('p', { class: 'hint', id: 'similar-not-computed' }, el('strong', null, t('sim.not_computed')), ' ', t('similar.needs_map')),
      el('div', { class: 'cur-actions' }, el('button', { type: 'button', class: 'btn', onclick: (e) => state.page.compute(e.currentTarget) }, t('sim.compute')))];
  }
  const skippedNote = skipped ? el('p', { class: 'hint', id: 'similar-skipped' }, tn('similar.skipped', skipped)) : null;
  if (kind === 'none') return [el('p', { class: 'hint', id: 'similar-none' }, t('similar.none')), skippedNote];
  loadNames(state, groups);
  return [el('p', { class: 'muted' }, tn('cur.groups_count', groups.length)), el('ol', { class: 'cur-group-list' }, ...groups.map((g, k) => groupRow(state, g, k))), skippedNote];
}

/** @param {SimilarBandState} state */
function draw(state) {
  fill(state.node,
    el('h3', { id: 'h-similar' }, t('similar.title')),
    el('p', { class: 'muted' }, t('similar.intro')),
    ...body(state));
}
