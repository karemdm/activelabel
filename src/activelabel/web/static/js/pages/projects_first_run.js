// @ts-check
/* The first run of the projects page (#4064), as Continuous Learning `templates/index.html` (#onboarding) and
 * `css/projects.css` (.steps): "Get started in 3 steps", one sentence and three cards side by side (stacked on a
 * phone). The first, Create a project, is the next step, with Create my first project and Example project; the other
 * two (Add images, Annotate a few) are dashed and say they come later. */
import { el, icon } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { openNewProject } from './new.js';
import { exampleButton } from './new_project_menu.js';

/**
 * One step card.
 * @param {number} n The number of the step.
 * @param {[string, string]} texts Its title and its sentence.
 * @param {boolean} current Whether it is the next step (the others come later).
 * @param {...Node} actions The buttons of the next step.
 * @returns {HTMLElement} The card.
 */
function stepCard(n, [title, body], current, ...actions) {
  return el('li', { class: `ob-step${current ? ' is-current' : ' is-upcoming'}`, 'aria-current': current ? 'step' : null },
    el('span', { class: 'ob-step-number', 'aria-hidden': 'true' }, String(n)),
    el('h3', null, title),
    el('p', null, body),
    el('span', { class: 'ob-step-chip' }, t(current ? 'onboarding.next' : 'onboarding.upcoming')),
    ...actions);
}

/**
 * The three steps of a workspace with no project.
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests).
 * @returns {HTMLElement} The section.
 */
export function firstRun(go = (url) => { location.href = url; }) {
  const create = el('button', { type: 'button', class: 'btn primary', 'data-act': 'new-project', onclick: () => openNewProject(go) },
    icon('plus', 16), el('span', null, t('onboarding.create')));
  return el('section', { class: 'onboarding', 'aria-labelledby': 'onboarding-title' },
    el('h2', { id: 'onboarding-title' }, t('onboarding.title')),
    el('p', { class: 'muted' }, t('projects.empty_text')),
    el('ol', { class: 'ob-steps' },
      stepCard(1, [t('onboarding.create_step.title'), t('onboarding.create_step.body')], true, create, exampleButton(go)),
      stepCard(2, [t('onboarding.images_step.title'), t('onboarding.images_step.body')], false),
      stepCard(3, [t('onboarding.annotate_step.title'), t('onboarding.annotate_step.body')], false)));
}
