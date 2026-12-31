// @ts-check
/* Step 3, Curation: the groups of near duplicates to decide (#865), as the group cards of the Continuous Learning
 * (curation-groups.js `drawGroups`, `moreGroups`; curation-text.js `roleLabel`, #3982): the role of each image (its
 * part of the latest split version, else annotated, waiting for review or not annotated), the image that stays and
 * why, "Keep this one" for the others, Select group and Exclude all but one (with Undo). The groups come a page at
 * a time; the next page is read when the end of the list scrolls near. The grid under them shows what is selected. */
import { keepReason } from './curation_tiles.js';
import { analyzed } from './curation_summary.js';
import { leakPartName } from '../datasets/leaks.js';
import { excludeIds } from '../images/bulk_exclude.js';
import { api } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { el, icon, redraw } from '../../shell/dom.js';
import { LOCALE, num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** @typedef {import('./curation.js').CurationState} CurationState */
/** One image of a group, as the server sends it.
 *  @typedef {{id: string, name: string, role: string}} DupImage */
/** One group: the image kept (its first image), why, and its images.
 *  @typedef {{id: string, kept: string, reason: string, images: DupImage[]}} DupGroup */
/** The groups read for one answer of the analysis.
 *  @typedef {{summary: object|null, groups: DupGroup[], total: number|null, copies: number, loading: boolean, failed: boolean}} DupList */

export const GROUPS_PAGE = 20; // the groups read at a time
const ANNOTATION_ROLES = ['annotated', 'review', 'unlabeled'];

/**
 * The label of the role of an image: its part of the split, or its annotation state.
 * @param {string} role `train`, `val`, `test`, `fold<N>`, `annotated`, `review` or `unlabeled`.
 * @returns {string} The label.
 */
export function roleLabel(role) {
  return ANNOTATION_ROLES.includes(role) ? t(`cur.role.${role}`) : leakPartName(role);
}

/**
 * The images of a group that "Exclude all but one" excludes: every one but the image kept.
 * @param {DupGroup} group The group.
 * @returns {string[]} The ids.
 */
export function restOf(group) {
  return group.images.map((x) => x.id).filter((id) => id !== group.kept);
}

/**
 * Draws the groups (shown while the grid shows the near duplicates); a new answer of the analysis reads them again.
 * @param {CurationState} state The step.
 */
export function drawGroups(state) {
  const count = ((state.summary && state.summary.duplicate_groups) || []).length;
  state.groupsBox.hidden = !(analyzed(state) && state.view === 'active' && state.issue === 'near_duplicate' && count);
  if (state.groupsBox.hidden) { stopWatching(state); return; }
  const list = state.dupList;
  if (!list || list.summary !== state.summary) { moreGroups(state, list ? list.groups.length : 0); return; }
  const left = (list.total || 0) - list.groups.length;
  const active = document.activeElement;
  const refocus = !!active && active.id === 'h-cur-groups' && state.groupsBox.contains(active);   // kept after "Keep this one"
  redraw(state.groupsBox,
    el('div', { class: 'cur-groups-head' },
      el('h3', { id: 'h-cur-groups', tabindex: '-1' }, t('cur.groups')),
      el('span', { class: 'muted' }, tn('cur.groups_count', list.total || 0)),
      list.copies ? el('button', { type: 'button', class: 'btn small', 'data-act': 'groups-select-copies', onclick: once(() => selectCopies(state)) }, t('cur.dup.select_copies', { n: num(list.copies) })) : null),
    state.dupShown ? null : el('p', { class: 'muted cur-dup-pick' }, t('cur.dup.pick')),
    el('ol', { class: 'cur-dup-cards' }, ...list.groups.map((g) => groupItem(state, g))),
    left > 0 && !list.failed
      ? el('button', { type: 'button', class: 'btn small', 'data-act': 'groups-more', onclick: once(() => moreGroups(state)) }, t('cur.groups_more', { n: num(Math.min(GROUPS_PAGE, left)) }))
      : null);
  watchEnd(state, left > 0 && !list.failed);
  const head = refocus ? state.groupsBox.querySelector('h3') : null;
  if (head) head.focus();
}

/**
 * Reads the next page of groups (the first ones again for a new answer of the analysis, as many as were shown).
 * @param {CurationState} state The step.
 * @param {number} [had] For a new answer: how many groups were shown before, read again at once.
 * @returns {Promise<void>}
 */
export async function moreGroups(state, had) {
  const summary = state.summary;
  const fresh = state.dupList && state.dupList.summary === summary ? state.dupList : null;
  /** @type {DupList} */
  const list = fresh || { summary, groups: [], total: null, copies: 0, loading: false, failed: false };
  if (list.loading || list.failed || (list.total != null && list.groups.length >= list.total)) return;
  list.loading = true;
  state.dupList = list;
  const params = new URLSearchParams({ offset: String(list.groups.length), limit: String(Math.max(GROUPS_PAGE, had || 0)) });
  if (state.task != null) params.set('task', String(state.task));
  try {
    const page = await api('GET', `/projects/${state.projectId}/curation/duplicates?${params}`);
    if (state.dupList !== list) return;   // another answer meanwhile: its own reading draws
    list.groups.push(...page.groups);
    list.total = page.groups_total;
    list.copies = page.copies_total || 0;
  } catch (err) {
    list.failed = true;
    list.total = list.groups.length;
    toastError(err);
  } finally { list.loading = false; }
  if (state.dupList === list) drawGroups(state);
}

/**
 * "Select the copies of every group" (#3982): every image but the one each group keeps goes to the grid, selected, so
 * the bar offers its actions (Exclude N with the reason, Keep N, tags).
 * @param {CurationState} state The step.
 * @returns {Promise<void>}
 */
export async function selectCopies(state) {
  const params = state.task != null ? `?task=${state.task}` : '';
  try {
    const { ids } = await api('GET', `/projects/${state.projectId}/curation/duplicates/copies${params}`);
    await showInGrid(state, ids);
  } catch (err) { toastError(err); }
}

/**
 * The grid of the near duplicates shows the selection, as in the Continuous Learning (#3982): a group or the copies
 * of every group go to it, selected; before, it waits empty with a line that says so.
 * @param {CurationState} state The step.
 * @param {string[]} ids The images.
 * @returns {Promise<void>}
 */
export async function showInGrid(state, ids) {
  state.explore.clearSource();   // what the map part sent gives way to the group
  state.dupShown = ids;
  state.syncBrowse();
  drawGroups(state);
  await state.grid.reload();
  state.grid.setSelected(ids);
  if (typeof state.toolbar.scrollIntoView === 'function') state.toolbar.scrollIntoView({ block: 'nearest' });
}

/**
 * Follows the end of the list: when it scrolls near, the next page is read.
 * @param {CurationState} state The step.
 * @param {boolean} more Whether there are more groups to read.
 */
function watchEnd(state, more) {
  stopWatching(state);
  if (!more || typeof IntersectionObserver === 'undefined') return;
  const end = el('div', { class: 'cur-groups-end', 'aria-hidden': 'true' });
  state.groupsBox.append(end);
  state.groupsWatch = new IntersectionObserver((seen) => { if (seen.some((x) => x.isIntersecting)) moreGroups(state); }, { rootMargin: '400px' });
  state.groupsWatch.observe(end);
}

/**
 * Stops following the end of the list.
 * @param {CurationState} state The step.
 */
function stopWatching(state) {
  if (state.groupsWatch) state.groupsWatch.disconnect();
  state.groupsWatch = null;
}

/**
 * One group: how many images, the images with their role, why the kept one stays, and the buttons of the group.
 * @param {CurationState} state The step.
 * @param {DupGroup} group The group.
 * @returns {HTMLElement} The item.
 */
function groupItem(state, group) {
  const ids = group.images.map((x) => x.id);
  const exclude = () => excludeIds({ projectId: state.projectId, ids: restOf(group), reason: 'near_duplicate', done: () => state.after() });
  return el('li', { class: 'cur-group cur-dup-group', 'data-group': group.id },
    el('p', { class: 'cur-group-head' }, tn('cur.dup.head', group.images.length, { n: num(group.images.length) })),
    el('div', { class: 'cur-group-images' }, ...group.images.map((x, i) => groupImage(state, group, x, i))),
    el('p', { class: 'cur-group-reason' }, icon('check', 14), t('cur.kept_reason', { reason: keepReason(state.summary, group.reason, LOCALE) })),
    el('div', { class: 'cur-group-actions' },
      el('button', { type: 'button', class: 'btn small', 'data-act': 'group-select', onclick: once(() => showInGrid(state, ids)) }, t('cur.leaks.select_group')),
      el('button', { type: 'button', class: 'btn small', 'data-act': 'group-exclude-rest', title: t('cur.dup.exclude_rest_hint'), onclick: once(exclude) }, t('cur.leaks.exclude_rest'))));
}

/**
 * One image of a group: the picture, its role, its name, and the mark of the image kept or the button that keeps it.
 * @param {CurationState} state The step.
 * @param {DupGroup} group The group.
 * @param {DupImage} image The image.
 * @param {number} i Its position in the group.
 * @returns {HTMLElement} The figure.
 */
function groupImage(state, group, image, i) {
  const kept = image.id === group.kept;
  const name = image.name || '';
  const label = name || t('cur.group_image', { n: i + 1 });
  return el('figure', { class: `cur-group-image${kept ? ' is-kept' : ''}`, 'data-image': image.id },
    el('img', { src: `/api/projects/${state.projectId}/images/${image.id}/thumb`, alt: label, loading: 'lazy', width: '120', height: '120' }),
    el('span', { class: `cur-role cur-role-${image.role}` }, roleLabel(image.role)),
    name ? el('span', { class: 'cur-group-name', translate: 'no', title: name }, name) : null,
    kept
      ? el('figcaption', { class: 'cur-kept-badge' }, t('cur.kept'))
      : el('button', { type: 'button', class: 'btn small', 'data-act': 'group-keep', 'aria-label': name ? `${t('cur.keep_this')}: ${name}` : t('cur.keep_this_label', { n: i + 1 }), onclick: once(() => keepImage(state, image.id)) }, t('cur.keep_this')));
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
