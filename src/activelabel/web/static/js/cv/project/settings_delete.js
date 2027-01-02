// @ts-check
/* The Danger zone of the project settings (#1392), last on the page and out of the subnavigation, as in the Continuous
 * Learning (#4066): a panel with a danger border and "Delete project…"; the question asks to type the name of the project,
 * and the project goes to the Trash, with Undo on the next page. */
import { confirmDeleteProject } from '../../shell/project_delete.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';
import { forgetThresholds } from '../annotator/review_queue.js';

/**
 * Asks to type the name of the project and deletes it; the person goes back to the list of projects when it is done.
 * @param {{ctx: any, projectId: number}} page The page object.
 * @param {HTMLElement} opener The button that opened the question (it gets the focus back on Cancel).
 * @returns {Promise<void>} Done once the question was answered (and the project deleted, if confirmed).
 */
export async function deleteProject(page, opener) {
  const p = page.ctx.project;
  try {
    const ok = await confirmDeleteProject({ id: page.projectId, name: p.name }, { typeName: true });
    if (!ok) { opener.focus(); return; }
    forgetThresholds(page.projectId);   // what the review screen kept for it (#4441)
    location.href = '/';
  } catch (err) {
    toastError(err);
  }
}

/**
 * The Danger zone.
 * @param {{ctx: any, projectId: number}} page The page object.
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @returns {HTMLElement} The section.
 */
export function deleteSection(page, id) {
  const button = el('button', { type: 'button', class: 'btn danger-outline', id: 'ps-delete', 'data-act': 'delete-project', 'aria-haspopup': 'dialog', onclick: () => deleteProject(page, button) }, t('ps.danger_button'));
  return el('section', { class: 'settings-section ps-section', id, 'aria-labelledby': `${id}-title` },
    el('h2', { id: `${id}-title` }, t('ps.danger_title')),
    el('div', { class: 'danger-zone ps-danger' },
      el('p', { class: 'hint' }, t('project.danger_text')),
      button));
}
