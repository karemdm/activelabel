// @ts-check
/* What the project page shows until the project is read (#1379): the shape of the header and of a step, only after
 * 150 ms (a fast answer never flashes it), and after 8 s a line that says it is still loading, with Try again. */
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

export const SKELETON_DELAY_MS = 150;
export const SKELETON_SLOW_MS = 8000;

/**
 * The loading placeholder of the project page.
 * @param {() => unknown} retry Reads the project again (the Try again button).
 * @returns {HTMLElement} The node to put in the page and remove when the project arrives; it stops its own timers
 *   when it is no longer in the document.
 */
export function projectSkeleton(retry) {
  const bar = (cls) => el('span', { class: `skeleton ${cls}` });
  const shape = el('div', { class: 'proj-skeleton', hidden: true, 'aria-hidden': 'true' },
    el('div', { class: 'proj-skeleton-head' }, bar('proj-skeleton-title')),
    el('div', { class: 'proj-skeleton-tabs' }, bar('proj-skeleton-tab'), bar('proj-skeleton-tab'), bar('proj-skeleton-tab')),
    bar('proj-skeleton-body'));
  const slow = el('p', { class: 'muted proj-skeleton-slow', hidden: true }, t('project.loading_slow'), ' · ',
    el('button', { type: 'button', class: 'btn small', onclick: () => retry() }, t('project.retry')));
  const root = el('div', { class: 'proj-loading', role: 'status' }, el('span', { class: 'sr-only' }, t('common.loading')), shape, slow);
  const alive = () => root.isConnected;
  setTimeout(() => { if (alive()) shape.hidden = false; }, SKELETON_DELAY_MS);
  setTimeout(() => { if (alive()) slow.hidden = false; }, SKELETON_SLOW_MS);
  return root;
}
