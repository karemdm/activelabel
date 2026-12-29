// @ts-check
/* The title of the project page follows the step and the tab shown ("Curation · Labels · Cats · ActiveLabel") and a
 * change of step or tab is said once in a live region, because the focus stays on the button that was pressed (#2062). */
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { setPageTitle } from '../../shell/language.js';

/** @type {HTMLElement | null} */
let live = null;

/**
 * The one line that sums the project up beside its title, on every step (as Continuous Learning does): its active
 * images, its tasks, how many images are annotated (marked as having no objects included, as the coverage of the
 * overview counts them) and how many are in progress in the annotator, apart (#3671). Nothing while the project has no
 * image: the overview's checklist says what to do.
 * @param {import('../../shell/types').Project} project The project (its `counts`: active, tasks, annotated, empty, in_progress).
 * @returns {string} For example "92 images · 2 tasks · 81 annotated", or ''.
 */
export function projectSummary(project) {
  const c = /** @type {{active?: number, tasks?: number, annotated?: number, empty?: number, in_progress?: number}} */ (project.counts || {});
  const active = c.active || 0;
  if (!active) return '';
  const annotated = Math.min(active, c.annotated || 0);   // includes the ones marked without objects (#2720)
  const drawing = c.in_progress ? tn('head.in_progress', c.in_progress) : '';
  return [tn('head.images', active), c.tasks ? tn('head.tasks', c.tasks) : '', tn('head.annotated', annotated), drawing].filter(Boolean).join(' · ');
}

/**
 * The text that names where the person is in the project: the step, then its tab.
 * @param {string} step The step shown (`overview`, `images`, ..., `settings`).
 * @param {string | null} tab The label of the open tab of the step, if the step has tabs.
 * @returns {string} For example "Curation, Label check".
 */
export function placeName(step, tab) {
  return [t(`step.${step}`), tab].filter(Boolean).join(', ');
}

/**
 * The title of the page for the step and tab shown.
 * @param {string} project The name of the project (empty until it is read).
 * @param {string} step The step shown.
 * @param {string | null} tab The label of the open tab of the step, if any.
 * @returns {string} For example "Curation · Label check · Cats · ActiveLabel".
 */
export function pageTitle(project, step, tab) {
  return [t(`step.${step}`), tab, project, t('app.name')].filter(Boolean).join(' · ');
}

/**
 * Writes the title of the page and, when asked, says where the person is in a live region.
 * @param {{project?: {name: string} | null, tab: string, subtabs: Record<string, {currentLabel?: () => string}>}} ctx The project page state.
 * @param {boolean} [announce] Say the step and tab (a step or tab the person opened, not a redraw).
 * @returns {void}
 */
export function syncPageTitle(ctx, announce = false) {
  const openTab = () => {
    const sub = ctx.subtabs[ctx.tab];
    return sub && sub.currentLabel ? sub.currentLabel() : null;
  };
  setPageTitle(() => pageTitle(ctx.project ? ctx.project.name : '', ctx.tab, openTab()));
  const tab = openTab();
  if (!announce) return;
  if (!live || !live.isConnected) {
    live = el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite', 'data-page-live': '' });
    document.body.append(live);
  }
  live.textContent = placeName(ctx.tab, tab);
}
