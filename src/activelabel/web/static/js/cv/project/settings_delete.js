// @ts-check
/* The Delete section of the project settings (#1392): a panel with a danger border and the button that deletes the
 * project; the confirmation asks to type the name of the project, and only that name sends the request. */
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/**
 * Asks to type the name of the project and deletes it; the person goes back to the list of projects when it is done.
 * @param {{ctx: any, projectId: number}} page The page object.
 * @param {HTMLElement} opener The button that opened the question (it gets the focus back on Cancel).
 * @returns {Promise<void>} Done once the question was answered (and the project deleted, if confirmed).
 */
export async function deleteProject(page, opener) {
  const p = page.ctx.project;
  try {
    const ok = await confirmDialog({
      title: t('delete.title'), text: t('delete.text', { name: p.name }), confirmLabel: t('delete.confirm'), requireText: p.name,
      work: () => api('DELETE', `/projects/${page.projectId}`, { json: { confirm_name: p.name } }),
    });
    if (!ok) { opener.focus(); return; }
    location.href = '/';
  } catch (err) {
    toastError(err);
  }
}

/**
 * The Delete section.
 * @param {{ctx: any, projectId: number}} page The page object.
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @returns {HTMLElement} The section.
 */
export function deleteSection(page, id) {
  const button = el('button', { type: 'button', class: 'btn danger-outline', id: 'ps-delete', 'data-act': 'delete-project', onclick: () => deleteProject(page, button) }, t('ps.nav_delete'));
  return el('section', { class: 'settings-section ps-section', id, 'aria-labelledby': `${id}-title` },
    el('h2', { id: `${id}-title` }, t('ps.nav_delete')),
    el('div', { class: 'danger-zone ps-danger' },
      el('p', { class: 'hint' }, t('project.danger_text')),
      button));
}
