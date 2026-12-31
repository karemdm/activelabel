// @ts-check
/* The breadcrumb of the top bar: Projects / project / step. The last crumb is the page itself (no link,
 * aria-current). On a phone only one shows (#4068, as in Continuous Learning): the project inside a project, else the
 * page itself. */
import { el, fill } from './dom.js';
import { fullName } from './explained.js';
import { t } from './i18n.js';

/** @typedef {{ label: string, href?: string, busy?: boolean, keep?: boolean }} Crumb `keep`: the crumb a phone shows. */

/**
 * The crumbs of a page.
 * @param {string} page The page the server rendered (body[data-page]).
 * @param {{ projectId?: string, project?: { name: string } | null, step?: string | null, steps?: string[], back?: string, missing?: string, section?: string }} [o] On the
 *   project page: its id, the project once read, the step shown and the steps a project has; in the annotator, also
 *   where the project crumb leads (`back`); on a page that was not found, the title the page shows (`missing`), so the
 *   crumb and the title say the same (#3535); in App settings, the section shown other than General (`section`).
 * @returns {Crumb[]} The crumbs, the current page last and without a link. On the project page the crumb of the
 *   project is `busy` (a skeleton) until the project is read; the switcher of projects is in the sidebar (#4051).
 *   The annotator leaves the project crumb out until its name is known.
 */
export function crumbsFor(page, o = {}) {
  const projects = { label: t('nav.projects'), href: '/' };
  if (page === 'new') return [projects, { label: t('new.title') }];
  if (page === 'import') return [projects, { label: t('import.title') }];
  if (page === 'activity') return [{ label: t('activity.title') }];
  if (page === 'settings') return o.section ? [{ label: t('settings.title'), href: '/settings' }, { label: o.section }] : [{ label: t('settings.title') }];   // App settings › Shortcuts (#4056)
  if (page === 'notfound') return [projects, { label: o.missing || t('notfound.title') }];
  if (page === 'project') {
    const name = o.project && o.project.name ? o.project.name : '';
    const crumb = name ? { label: name, keep: true } : { label: '', busy: true, keep: true };
    if (!o.step) return [projects, crumb];
    return [projects, name ? { label: name, href: `/projects/${encodeURIComponent(o.projectId || '')}`, keep: true } : crumb, { label: t(`step.${o.step}`) }];
  }
  if (page === 'annotate') {   // the project crumb goes back where the annotator was opened from (#1809)
    const name = o.project && o.project.name ? o.project.name : '';
    if (!name) return [projects, { label: t('step.annotations') }];   // no empty crumb while the project is read (#3166)
    return [projects, { label: name, href: o.back || `/projects/${encodeURIComponent(o.projectId || '')}`, keep: true }, { label: t('step.annotations') }];
  }
  return [{ label: t('nav.projects') }];
}

/**
 * Draws the crumbs in the top bar's breadcrumb.
 * @param {Crumb[]} crumbs The crumbs, from crumbsFor().
 * @param {HTMLElement | null} [nav] The breadcrumb; the one of the page by default.
 * @returns {void}
 */
export function setCrumbs(crumbs, nav = document.getElementById('crumbs')) {
  if (!nav) return;
  const last = crumbs.length - 1;
  const kept = crumbs.some((c) => c.keep) ? crumbs.findIndex((c) => c.keep) : last;   // the one a phone shows
  fill(nav, el('ol', null, ...crumbs.map((c, i) => el('li', { class: i === kept ? 'crumb-keep' : null },
    c.busy ? el('span', { class: 'skeleton crumb-skeleton', 'aria-busy': 'true' })
      : i === last || !c.href ? fullName(el('span', { 'aria-current': i === last ? 'page' : null }, c.label), c.label) : el('a', { href: c.href, title: c.label, class: 'tip-row' }, fullName(el('span', { class: 'crumb-text' }, c.label), c.label, null))))));
}
