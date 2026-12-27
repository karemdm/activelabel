// @ts-check
/* Step 3, Curation: the groups of near duplicates to decide, which image of each group stays and "keep this one". */
import { keepReason } from './curation_tiles.js';
import { analyzed } from './curation_summary.js';
import { api } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { el, icon, redraw } from '../../shell/dom.js';
import { LOCALE, num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** @typedef {import('./curation.js').CurationState} CurationState */

export const GROUPS_PAGE = 8; // the groups shown before "show more"

/* the duplicate groups to decide (#865): which image of each group stays and why, and "keep this one" for the
   others; shown while the grid shows the near duplicates */
/** @param {CurationState} state The step. */
export function drawGroups(state) {
  const groups = (state.summary && state.summary.duplicate_groups) || [];
  state.groupsBox.hidden = !(analyzed(state) && state.view === 'active' && state.issue === 'near_duplicate' && groups.length);
  if (state.groupsBox.hidden) { state.groupsShown = GROUPS_PAGE; return; }
  const shown = groups.slice(0, state.groupsShown);
  redraw(state.groupsBox,
    el('div', { class: 'cur-groups-head' },
      el('h3', { id: 'h-cur-groups', tabindex: '-1' }, t('cur.groups')),
      el('span', { class: 'muted' }, tn('cur.groups_count', groups.length))),
    el('ol', { class: 'cur-group-list' }, ...shown.map((g, k) => el('li', { class: 'cur-group', 'data-group': String(k) },
      el('div', { class: 'cur-group-images' }, ...g.images.map((id, i) => groupImage(state, g, id, i))),
      el('p', { class: 'cur-group-reason' }, icon('check', 14), t('cur.kept_reason', { reason: keepReason(state.summary, g.reason, LOCALE) }))))),
    groups.length > shown.length
      ? el('button', { type: 'button', class: 'btn small', onclick: () => { state.groupsShown += GROUPS_PAGE; drawGroups(state); } }, t('cur.groups_more', { n: num(Math.min(GROUPS_PAGE, groups.length - shown.length)) }))
      : null);
  loadGroupNames(state, shown);
}
/* reads the names the groups shown do not have yet, then draws the groups again with them */
/**
 * Reads the names of the images of the groups shown, once each, and draws the groups again.
 * @param {CurationState} state The step.
 * @param {{images: string[]}[]} shown The groups shown.
 * @returns {Promise<void>}
 */
async function loadGroupNames(state, shown) {
  const missing = [...new Set(shown.flatMap((g) => g.images))].filter((id) => !state.groupNames.has(id));
  if (!missing.length) return;
  missing.forEach((id) => state.groupNames.set(id, ''));   // asked once, even if the answer fails
  try {
    const found = await api('GET', `/projects/${state.projectId}/images?status=all&limit=500&ids=${encodeURIComponent(missing.join(','))}`);
    for (const item of (found && found.items) || []) state.groupNames.set(item.id, item.name || '');
    drawGroups(state);
  } catch { /* the groups stay without names */ }
}
/**
 * One image of a group of near duplicates, with the button that keeps it.
 * @param {CurationState} state The step.
 * @param {{kept: string}} group The group.
 * @param {string} id The image.
 * @param {number} i Its position in the group.
 * @returns {HTMLElement} The figure.
 */
function groupImage(state, group, id, i) {
  const kept = id === group.kept;
  const name = state.groupNames.get(id) || '';
  const label = name || t('cur.group_image', { n: i + 1 });
  return el('figure', { class: `cur-group-image${kept ? ' is-kept' : ''}`, 'data-image': id },
    el('img', { src: `/api/projects/${state.projectId}/images/${id}/thumb`, alt: label, loading: 'lazy', width: '120', height: '120' }),
    name ? el('span', { class: 'cur-group-name', title: name, translate: 'no' }, name) : null,
    kept
      ? el('figcaption', { class: 'cur-kept-badge' }, t('cur.kept'))
      : el('button', { type: 'button', class: 'btn small', 'aria-label': name ? `${t('cur.keep_this')}: ${name}` : t('cur.keep_this_label', { n: i + 1 }), onclick: once(() => keepImage(state, id)) }, t('cur.keep_this')));
}
/**
 * Keeps one image of its group (the others of the group are excluded).
 * @param {CurationState} state The step.
 * @param {string} id The image to keep.
 * @returns {Promise<void>}
 */
async function keepImage(state, id) {
  try {
    state.summary = await api('POST', `/projects/${state.projectId}/curation/keep${state.task != null ? `?task=${state.task}` : ''}`, { json: { image: id } });
    toast(t('cur.kept_done'), 'success', 3000);
    state.draw();
    state.grid.reload();
    const head = state.groupsBox.querySelector('h3');   // the button pressed is gone: the focus stays in the groups
    if (head) head.focus();
  } catch (err) { toastError(err); }
}
