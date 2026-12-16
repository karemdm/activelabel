// @ts-check
/* The "Explore the clusters" notice of the Images step (#1400): a project with images and no annotation yet is sent to
 * the map, where similar images are grouped before any label. It goes away when there is an annotation or a map, or
 * when the person closes it (remembered for the project). The Overview has its own checklist (#1393). */
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/**
 * Whether the notice shows for a project.
 * @param {{active?: number, annotated?: number, empty?: number}} counts The project counts (images, annotated images,
 *   images marked as having no objects).
 * @param {number} mapTotal The images on the similarity map (0 without a map).
 * @param {boolean} dismissed Whether the person closed it.
 * @returns {boolean} True with images, no annotation, no map and not closed.
 */
export function showsExploreCard(counts, mapTotal, dismissed) {
  const c = counts || {};
  return !dismissed && (c.active || 0) > 0 && !(c.annotated > 0 || c.empty > 0) && !(mapTotal > 0);
}

/**
 * The notice, one line above the gallery, with "Open the map" and a close button.
 * @param {object} o The options.
 * @param {number} o.projectId The project (its close choice is kept per project).
 * @param {Storage} [o.storage] Where the close choice is kept (default: localStorage).
 * @returns {{node: HTMLElement, update: (counts: object, mapTotal: number) => void}} The notice (hidden until `update`
 *   says it applies) and `update`, called when the counts or the map change.
 */
export function exploreCard(o) {
  const key = `al-explore-card-${o.projectId}`;
  const storage = o.storage || localStorage;
  const read = () => { try { return storage.getItem(key) === 'closed'; } catch { return false; } };
  const state = { counts: {}, mapTotal: 0, closed: read() };
  const node = el('div', { class: 'callout explore-card', role: 'status', 'data-card': 'explore', hidden: true });
  const draw = () => { node.hidden = !showsExploreCard(state.counts, state.mapTotal, state.closed); };
  const close = () => {
    state.closed = true;
    try { storage.setItem(key, 'closed'); } catch { /* closed for this page only */ }
    draw();
  };
  node.append(icon('info'), el('strong', null, t('explore_card.title')),
    el('a', { class: 'btn', href: '#explore/map', 'data-act': 'open-map' }, t('explore_card.open')),
    el('button', { type: 'button', class: 'icon-btn small', 'aria-label': t('explore_card.close'), title: t('explore_card.close'), onclick: close }, icon('close', 14)));
  return { node, update: (counts, mapTotal) => { state.counts = counts || {}; state.mapTotal = mapTotal || 0; draw(); } };
}
