// @ts-check
/* The annotator inside the app shell, as in Continuous Learning (#1669): the breadcrumb says Projects / project /
 * Annotate (the project crumb goes back where the annotator was opened from, #1809) and the sidebar lists the steps of
 * the project, with Annotate current, as on the project page. The steps here are links to the project page. */
import { crumbsFor, setCrumbs } from '../../shell/crumbs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { setPageTitle } from '../../shell/language.js';
import { OVERVIEW, SETTINGS, STEP_GROUPS, STEP_ICONS } from '../project/stepper.js';

/** The step of the project the annotator belongs to. */
const CURRENT = 'annotations';

/**
 * A step of the sidebar: a link to that step of the project page.
 * @param {number|string} projectId The project.
 * @param {string} step The step.
 * @param {string} iconName Its icon.
 * @returns {HTMLElement} The link.
 */
function stepLink(projectId, step, iconName) {
  const current = step === CURRENT;
  return el('a', {
    class: `step${step === OVERVIEW ? ' step-overview' : ''}${current ? ' current' : ''}`, href: `/projects/${encodeURIComponent(String(projectId))}#${step}`,
    'aria-current': current ? 'page' : null, 'data-step': step, title: t(`step.${step}`),
  }, el('span', { class: 'step-num', 'aria-hidden': 'true' }, icon(iconName, 16)), el('span', { class: 'step-title' }, t(`step.${step}`)));
}

/**
 * The steps of the project for the sidebar, in the groups of the project page.
 * @param {number|string} projectId The project.
 * @returns {HTMLElement[]} The overview, the groups of steps and the settings.
 */
export function sideSteps(projectId) {
  return [
    stepLink(projectId, OVERVIEW, 'grid'),
    ...STEP_GROUPS.map(([group, steps]) => el('div', { class: 'step-group', role: 'group', 'aria-labelledby': `sg-${group}`, 'data-group': group },
      el('p', { class: 'step-group-title', id: `sg-${group}` }, t(`project.group_${group}`)),
      ...steps.map((step) => stepLink(projectId, step, STEP_ICONS[step])))),
    el('div', { class: 'step-settings' },
      el('a', { class: 'side-link', href: `/projects/${encodeURIComponent(String(projectId))}#${SETTINGS}` }, icon('sliders', 16), el('span', { class: 'side-label' }, t('project.settings')))),
  ];
}

/**
 * Writes the breadcrumb, the steps of the sidebar and the tab title ("Annotate · project · ActiveLabel", as the
 * breadcrumb, #3423) for the project on screen; the image shown names the tab once there is one.
 * @param {{id: number, name: string}} project The project.
 * @param {string} back Where the project crumb goes.
 * @param {Document} [doc] The document.
 */
export function showShell(project, back, doc = document) {
  setCrumbs(crumbsFor('annotate', { projectId: String(project.id), project, back }), doc.getElementById('crumbs'));
  setPageTitle(() => `${t('step.annotations')} · ${project.name} · ${t('app.name')}`);
  const side = doc.getElementById('side-project');
  if (side) fill(side, el('nav', { class: 'stepper', 'aria-label': t('project.steps') }, ...sideSteps(project.id)));
}
