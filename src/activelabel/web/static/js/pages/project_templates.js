// @ts-check
/* Project templates (#4060), as Continuous Learning `components/template-preview.js`, `template-dialogs.js`,
 * `template-start.js` and `template-list.js`: what a template holds (the type and the classes with their colors, the
 * attributes and the points), Save as template from the ⋯ menu of a project, "Start from" in New project (an empty
 * project, a template or the classes of another project) and the Templates section of App settings, which lists
 * and deletes them. A template never holds images, annotations, versions or models. */
import { classColour } from '../cv/common/class_colors.js';
import { api } from '../shell/api.js';
import { confirmDialog, openModal } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { t, tn } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { fieldError } from '../shell/widgets.js';

/** Classes a line of the Templates section shows as color squares before it only counts them. */
const MAX_SWATCHES = 6;

/**
 * The color square and name of a class of a template.
 * @param {{classes: string[], class_colors?: Record<string, string>}} template The template (or the draft of a project).
 * @param {string} name The class.
 * @returns {HTMLElement} The chip.
 */
function classChip(template, name) {
  const { color, dashed } = classColour(template, name);
  return el('li', { class: 'tpl-class' }, el('span', { class: `tpl-swatch${dashed ? ' is-dashed' : ''}`, style: `--c:${color}`, 'aria-hidden': 'true' }), name);
}

/**
 * What a template (or the classes of another project) holds, shown before anything is created or saved.
 * @param {{task: string, classes: string[], class_colors?: Record<string, string>, attributes?: object[], keypoint_names?: string[], description?: string}} template
 *   The template, or the draft of a project, as the API gives it.
 * @returns {HTMLElement} The preview.
 */
export function templatePreview(template) {
  const facts = [t(`task.${template.task}`)];
  if ((template.keypoint_names || []).length) facts.push(tn('templates.points', template.keypoint_names.length));
  if ((template.attributes || []).length) facts.push(tn('templates.attributes', template.attributes.length));
  return el('div', { class: 'tpl-preview', 'data-template-preview': template.task },
    template.description ? el('p', { class: 'muted' }, template.description) : null,
    el('p', { class: 'tpl-facts' }, facts.join(' · ')),
    template.classes.length
      ? el('ul', { class: 'tpl-classes' }, ...template.classes.map((name) => classChip(template, name)))
      : el('p', { class: 'muted' }, t('templates.no_classes')));
}

/**
 * Opens Save as template: what is kept (as New project will show it), the name of the template and its description.
 * @param {{id: number, name: string}} p The project.
 * @returns {Promise<boolean>} True when the template was saved.
 */
export async function saveTemplateDialog(p) {
  let draft;
  try { draft = await api('GET', `/projects/${p.id}/template-draft`); } catch (err) { toastError(err); return false; }
  return new Promise((resolve) => {
    const name = /** @type {HTMLInputElement} */ (el('input', { id: 'tpl-name', type: 'text', maxlength: '100', value: p.name, autocomplete: 'off' }));
    const description = /** @type {HTMLTextAreaElement} */ (el('textarea', { id: 'tpl-description', rows: '3', maxlength: '2000' }));
    const error = fieldError(name, 'tpl-name-error');
    const okBtn = /** @type {HTMLButtonElement} */ (el('button', { type: 'submit', class: 'btn primary' }, t('templates.save_confirm')));
    const title = t('templates.save_title', { name: p.name });
    const form = el('form', { class: 'dialog-body form', novalidate: true },
      el('h2', null, title),
      el('p', { class: 'muted' }, t('templates.save_body')),
      templatePreview(draft),
      el('div', { class: 'field' }, el('label', { for: 'tpl-name' }, t('templates.name')), name),
      el('div', { class: 'field' }, el('label', { for: 'tpl-description' }, t('new.description_label')), description),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')), okBtn));
    const dlg = el('dialog', { class: 'dialog', 'aria-label': title }, form);
    let saved = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      error.clear();
      if (!name.value.trim()) { error.show(t('error.template_name_empty')); return; }
      okBtn.disabled = true;
      try {
        const made = await api('POST', '/templates', { json: { project: p.id, name: name.value.trim(), description: description.value.trim() } });
        saved = true;
        dlg.close();
        toast(t('templates.saved', { name: made.name }), 'success');
      } catch (err) {
        okBtn.disabled = false;
        error.show((err && err.message) || '');
      }
    });
    dlg.addEventListener('close', () => { dlg.remove(); resolve(saved); });
    document.body.appendChild(dlg);
    openModal(dlg);
    name.select();
  });
}

/**
 * One group of choices of "Start from".
 * @param {string} label The title of the group.
 * @param {string} kind `template` or `project`, the start of each value.
 * @param {Array<{id: string|number, name: string}>} items The choices.
 * @returns {HTMLElement[]} The group, or nothing when there is no choice.
 */
function sourceGroup(label, kind, items) {
  return items.length ? [el('optgroup', { label }, ...items.map((item) => el('option', { value: `${kind}:${item.id}` }, item.name)))] : [];
}

/**
 * Reads the templates and the projects a new project can start from (empty lists when the server cannot be asked).
 * @returns {Promise<{templates: object[], projects: object[]}>} The templates by name and the projects, last changed first.
 */
export async function readSources() {
  const [templates, projects] = await Promise.all([
    api('GET', '/templates').then((r) => r.templates || []).catch(() => []),
    api('GET', '/projects').then((r) => (Array.isArray(r) ? r : r.projects || [])).catch(() => []),
  ]);
  const newest = [...projects].sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')) || b.id - a.id);
  return { templates, projects: newest };
}

/**
 * The "Start from" field of New project: an empty project (the default), a template or the classes of another
 * project. Choosing one shows what it holds; the type then comes from it, so the page hides its own type fields.
 * @param {{templates: object[], projects: object[]}} sources What there is (see {@link readSources}).
 * @param {(chosen: boolean) => void} onChange Called with true when a template or a project is chosen.
 * @returns {{row: HTMLElement, source: () => Object<string, any>, task: () => string}|null} The field, what to add to
 *   the body of `POST /projects`, and the type of the source; null when there is nothing to start from.
 */
export function startFromField(sources, onChange) {
  if (!sources.templates.length && !sources.projects.length) return null;
  const select = /** @type {HTMLSelectElement} */ (el('select', { id: 'np-source', name: 'source' },
    el('option', { value: '' }, t('templates.start_empty')),
    ...sourceGroup(t('templates.start_templates'), 'template', sources.templates),
    ...sourceGroup(t('templates.start_projects'), 'project', sources.projects)));
  const preview = el('div', { id: 'np-source-preview', 'aria-live': 'polite' });
  let shown = null;
  const show = async () => {
    const value = select.value;
    const [kind, id] = value.split(':');
    shown = null;
    fill(preview);
    onChange(value !== '');
    if (kind === 'template') shown = sources.templates.find((item) => item.id === id) || null;
    else if (kind === 'project') shown = await api('GET', `/projects/${id}/template-draft`).catch(() => null);
    if (shown && select.value === value) fill(preview, templatePreview({ ...shown, description: kind === 'template' ? shown.description : '' }));
  };
  select.addEventListener('change', show);
  const row = el('div', { class: 'field', id: 'np-source-row' },
    el('label', { for: 'np-source' }, t('templates.start_label')), select,
    el('p', { class: 'hint' }, t('templates.start_hint')), preview);
  const source = () => {
    const [kind, id] = select.value.split(':');
    if (kind === 'template') return { template: id };
    return kind === 'project' ? { classes_from: Number(id) } : {};
  };
  return { row, source, task: () => (select.value && shown ? shown.task : '') };
}

/**
 * The line of a template in App settings: its name, its type, color squares and the count of its classes, and Delete.
 * @param {object} template The template, as `GET /api/templates` gives it.
 * @param {() => void} reload Reads the list again.
 * @returns {HTMLElement} The `<li>`.
 */
export function templateRow(template, reload) {
  const swatches = el('span', { class: 'tpl-swatches', 'aria-hidden': 'true' }, ...template.classes.slice(0, MAX_SWATCHES).map((name) => {
    const { color, dashed } = classColour(template, name);
    return el('span', { class: `tpl-swatch${dashed ? ' is-dashed' : ''}`, style: `--c:${color}` });
  }));
  const remove = () => confirmDialog({
    title: t('templates.delete_title', { name: template.name }), text: t('templates.delete_body'), confirmLabel: t('templates.delete_confirm'),
    work: () => api('DELETE', `/templates/${template.id}`),
  }).then((ok) => { if (ok) { toast(t('templates.deleted', { name: template.name }), 'success'); reload(); } }).catch(toastError);
  return el('li', { class: 'cache-row', 'data-template': template.id },
    el('span', { class: 'cache-name' }, template.name),
    el('span', { class: 'cache-detail' }, swatches, ` ${t(`task.${template.task}`)} · ${tn('templates.classes', template.classes.length)}`),
    el('button', { type: 'button', class: 'btn small', 'data-template-delete': template.id, 'aria-label': t('templates.delete', { name: template.name }), onclick: remove }, t('templates.delete_short')));
}

/**
 * Reads the templates and draws their list in the card.
 * @param {HTMLElement} body Where the list goes.
 * @returns {Promise<void>} Resolves when the list is shown.
 */
export async function drawTemplates(body) {
  let templates = [];
  try { templates = (await api('GET', '/templates')).templates; } catch (err) { toastError(err); }
  if (!templates.length) { fill(body, el('p', { class: 'muted cache-empty' }, t('templates.empty'))); return; }
  fill(body, el('ul', { class: 'plain cache-list' }, ...templates.map((item) => templateRow(item, () => drawTemplates(body)))));
}

/**
 * The Templates section of App settings: what a template holds, where it is made and used, and the list.
 * @returns {HTMLElement} The section.
 */
export function templatesSection() {
  const body = el('div', { 'data-templates-body': '' });
  drawTemplates(body);
  return el('section', { class: 'settings-section', id: 'templates', 'aria-label': t('settings.nav_templates') },
    el('div', { class: 'feature-cards' }, el('section', { class: 'card feature-card settings-wide', 'aria-labelledby': 'templates-title' },
      el('div', { class: 'feature-head' }, el('h2', { id: 'templates-title' }, t('settings.nav_templates'))),
      el('p', { class: 'muted' }, t('templates.intro')), body)));
}
