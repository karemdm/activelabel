// @ts-check
/* The drawn groups of an older map (#1290): after the map is computed again, a group drawn on the old one is
 * `outdated` (its outline is of the old map). An alert above the bar of the map says how many there are and keeps
 * them all by their images (`ids_only`, no outline); each row can also draw the group again or keep its images. */
import { api } from '../shell/api.js';
import { el, icon } from '../shell/dom.js';
import { t, tn } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/** @typedef {import('./cluster_scope.js').DrawnInfo} DrawnGroup */

/**
 * The groups whose outline is of an older map.
 * @param {DrawnGroup[]} groups The groups of the project.
 * @returns {DrawnGroup[]} The outdated ones.
 */
export const outdatedGroups = (groups) => groups.filter((g) => g.status === 'outdated');

/**
 * The images to ring on the map for a group without an outline on it (outdated or kept by its images).
 * @param {DrawnGroup|null} group The group picked (null: none).
 * @returns {Set<string>|null} Its images, or null when it has an outline on this map.
 */
export function staleRing(group) {
  return group && group.status !== 'ok' ? new Set(group.ids || []) : null;
}

/**
 * Keeps every outdated group by its images, on the server.
 * @param {number} projectId The project.
 * @returns {Promise<number>} How many groups changed.
 */
export async function keepAll(projectId) {
  const answer = await api('POST', `/projects/${projectId}/curation/groups/keep-all`);
  return (answer && answer.changed) || 0;
}

/**
 * The alert of the outdated groups (none without them): what happened and "Keep all by their images".
 * @param {{groups: DrawnGroup[], projectId: number, onDone: () => void}} o The groups of the project, the project and
 *   what follows the groups kept.
 * @returns {HTMLElement|null} The alert.
 */
export function staleAlert(o) {
  const n = outdatedGroups(o.groups).length;
  if (!n) return null;
  const button = el('button', { type: 'button', class: 'btn', onclick: async () => {
    button.disabled = true;
    try {
      toast(tn('groups.kept_all', await keepAll(o.projectId)), 'success', 4000);
    } catch (err) {
      button.disabled = false;
      toastError(err);
      return;
    }
    o.onDone();
  } }, t('groups.keep_all'));
  return el('div', { class: 'sim-alert', role: 'status' },
    icon('warning', 16),
    el('p', null, tn('groups.outdated_alert', n)),
    button);
}
