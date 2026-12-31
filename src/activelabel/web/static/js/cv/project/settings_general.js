// @ts-check
/* The General section of the project settings (#1391), as in the Continuous Learning (#4066): what is set shows as text
 * (the name, the description, for a segmentation project its mode, and whether the suggestions accepted in a batch train
 * the models, #4072) and "Edit…" opens a dialog with every one of those fields. The type is in the title of the page,
 * not repeated here (#3699). An error of the server shows in the dialog, with what was typed still in it. */
import { segModeOf, segModePicker } from '../common/seg_mode.js';
import { api } from '../../shell/api.js';
import { dialogCancelButton, openModal } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { t, tr } from '../../shell/i18n.js';
import { toast } from '../../shell/toast.js';
import { lengthCounter } from '../../shell/length_counter.js';
import { fieldError } from '../../shell/widgets.js';
import { can } from '../../shell/capabilities.js';

/**
 * Whether the General form differs from the saved project.
 * @param {{name: string, description?: string, task?: string, segmentation_mode?: string|null, batch_teaches?: boolean}} project The project.
 * @param {{name: string, description: string, mode?: string|null, batch?: boolean}} form What the fields hold (`mode` only for a segmentation project; `batch`: the batches teach).
 * @returns {boolean} True when the name, the description, the segmentation mode or the batch option changed.
 */
export function generalChanged(project, form) {
  const mode = form.mode != null && form.mode !== segModeOf(project);
  const batch = form.batch != null && form.batch !== Boolean(project.batch_teaches);
  return form.name.trim() !== project.name || form.description.trim() !== (project.description || '') || mode || batch;
}

/**
 * The option that lets the suggestions accepted in a batch train the models (#4072): off, they wait until someone edits them.
 * @param {{batch_teaches?: boolean}} project The project.
 * @returns {{node: HTMLElement, box: HTMLInputElement}} The field and its box.
 */
function batchField(project) {
  const box = /** @type {HTMLInputElement} */ (el('input', { type: 'checkbox', id: 'ps-batch', 'aria-describedby': 'ps-batch-hint' }));
  box.checked = Boolean(project.batch_teaches);
  const node = el('div', { class: 'field' },
    el('label', { class: 'check', for: 'ps-batch' }, box, t('ps.batch_teaches')),
    el('p', { class: 'hint', id: 'ps-batch-hint' }, t('ps.batch_teaches_hint')));
  return { node, box };
}

/**
 * The segmentation mode field: the two cards, the warning when going back to objects apart and the error of the server.
 * @param {{segmentation_mode?: string|null, task?: string}} project The project.
 * @param {() => void} onChange Called when the person chooses a mode.
 * @returns {{node: HTMLElement, get: () => string, set: (mode: string) => void, fail: (message: string) => void}} The field.
 */
function modeField(project, onChange) {
  const saved = segModeOf(project) || 'instance';
  const picker = segModePicker('ps-segmode', saved);
  const note = el('p', { class: 'hint seg-mode-note', hidden: true }, t('error.segmentation_mode_overlap'));
  const error = el('p', { class: 'field-error', role: 'alert', hidden: true });
  const show = () => { note.hidden = !(saved === 'semantic' && picker.get() === 'instance'); error.hidden = true; };
  picker.node.addEventListener('segmode', () => { show(); onChange(); });
  const node = el('fieldset', { class: 'field' }, el('legend', null, t('segmode.field')), picker.node, note, error);
  return { node, get: picker.get, set: picker.set, fail: (message) => { error.textContent = message; error.hidden = false; } };
}

/**
 * What General shows, as text: the name, the description, the segmentation mode (only for a segmentation project) and
 * the batch option.
 * @param {{name: string, description?: string, segmentation_mode?: string|null, batch_teaches?: boolean}} project The project.
 * @returns {HTMLElement} The list.
 */
export function generalFacts(project) {
  const row = (label, value) => [el('dt', null, label), el('dd', null, value)];
  const description = project.description ? project.description : el('span', { class: 'muted' }, t('ps.no_description'));
  return el('dl', { class: 'ps-facts', id: 'ps-facts' },
    ...row(t('field.name'), project.name),
    ...row(t('field.description'), description),
    ...(can(project, 'segmentation_mode') ? row(t('segmode.field'), t(`segmode.${segModeOf(project) || 'instance'}`)) : []),
    ...row(t('ps.batch_teaches'), t(project.batch_teaches ? 'ps.yes' : 'ps.no')));
}

/**
 * The fields of the Edit dialog, filled with the saved values.
 * @param {any} ctx The page context (`project`, `links`).
 * @param {() => void} onChange Called when the person changes a field.
 * @returns {{nodes: HTMLElement[], name: HTMLInputElement, desc: HTMLTextAreaElement, nameError: {show: (m: string) => void}, mode: ReturnType<typeof modeField>|null, batch: {node: HTMLElement, box: HTMLInputElement}}} The fields.
 */
function editFields(ctx, onChange) {
  const p0 = ctx.project;
  const name = /** @type {HTMLInputElement} */ (el('input', { id: 'ps-name', type: 'text', maxlength: '100', required: true, value: p0.name }));
  const linked = (ctx.links || []).some((l) => l.tool === 'cvat');   // the new name reaches CVAT on the next comparison (#587)
  if (linked) name.setAttribute('aria-describedby', 'ps-name-hint');
  const nameCount = lengthCounter(name, 'ps-name-count');   // the field stops at 100 characters (#2966); before the error, which keeps what the field is described by
  const nameError = fieldError(name, 'ps-name-error');
  const desc = /** @type {HTMLTextAreaElement} */ (el('textarea', { id: 'ps-desc', rows: '3', maxlength: '2000' }, p0.description || ''));
  const mode = can(p0, 'segmentation_mode') ? modeField(p0, onChange) : null;
  const batch = batchField(p0);
  [name, desc].forEach((f) => f.addEventListener('input', onChange));
  batch.box.addEventListener('change', onChange);
  const nodes = [
    el('div', { class: 'field' }, el('label', { for: 'ps-name' }, t('field.name')), name, nameCount, linked ? el('p', { class: 'hint', id: 'ps-name-hint' }, t('project.rename_cvat')) : null),
    el('div', { class: 'field' }, el('label', { for: 'ps-desc' }, t('field.description')), desc),
    ...(mode ? [mode.node] : []),
    batch.node,
  ];
  return { nodes, name, desc, nameError, mode, batch };
}

/**
 * Sends the fields of the Edit dialog; the batch option only when it changed.
 * @param {any} page The page object (`ctx`, `refreshProject`).
 * @param {ReturnType<typeof editFields>} f The fields.
 * @param {HTMLElement} failure The line under the fields for an error that belongs to no field.
 * @returns {Promise<boolean>} True when it went through.
 */
async function sendEdit(page, f, failure) {
  const { ctx } = page;
  if (!f.name.value.trim()) { f.nameError.show(t('error.project_name_empty')); return false; }
  failure.hidden = true;
  try {
    const taught = f.batch.box.checked !== Boolean(ctx.project.batch_teaches) ? { batch_teaches: f.batch.box.checked } : {};   // sent only when changed
    const body = { name: f.name.value.trim(), description: f.desc.value.trim(), ...(f.mode ? { segmentation_mode: f.mode.get() } : {}), ...taught };
    const updated = await api('PATCH', `/projects/${ctx.project.id}`, { json: body });
    ctx.project = { ...ctx.project, ...updated };
    toast(t('project.saved'), 'success', 3000);
    (updated.warnings || []).forEach((w) => toast(tr(`error.${w.code}`, w.message || w.code, w.params || {}), 'warning', 8000));
    await page.refreshProject();
    return true;
  } catch (err) {
    if (err && err.code === 'segmentation_mode_has_instance_models' && f.mode) f.mode.fail(err.message);
    else if (err && err.code === 'project_name_taken') f.nameError.show(err.message);
    else { failure.textContent = (err && err.message) || ''; failure.hidden = false; }   // under the fields, with what was typed still in them
    return false;
  }
}

/**
 * Opens the Edit dialog of General (#4066): every field General has, Save sends them and closes; Cancel, Esc and the X
 * ask first when something was typed.
 * @param {any} page The page object (`ctx`, `refreshProject`).
 * @param {HTMLElement} opener The button that opened it (it gets the focus back).
 * @param {() => void} onSaved Redraws the section once saved.
 * @returns {HTMLDialogElement} The dialog, open.
 */
export function openGeneralEdit(page, opener, onSaved) {
  const { ctx } = page;
  const failure = el('p', { class: 'field-error', role: 'alert', hidden: true });
  const save = /** @type {HTMLButtonElement} */ (el('button', { type: 'submit', class: 'btn primary', disabled: true }, t('ps.edit_save')));
  const values = () => ({ name: f.name.value, description: f.desc.value, mode: f.mode ? f.mode.get() : null, batch: f.batch.box.checked });
  const f = editFields(ctx, () => { failure.hidden = true; save.disabled = !generalChanged(ctx.project, values()); });
  const form = el('form', { class: 'dialog-body ps-edit', novalidate: true },
    el('h2', null, t('ps.edit_title')), ...f.nodes, failure, el('div', { class: 'form-actions' }, dialogCancelButton(), save));
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog wide', 'aria-label': t('ps.edit_title') }, form));
  let busy = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    save.disabled = true;
    const ok = await sendEdit(page, f, failure);
    busy = false;
    if (ok) { dlg.close(); onSaved(); } else save.disabled = false;
  });
  dlg.addEventListener('close', () => { dlg.remove(); if (opener.isConnected) opener.focus(); });
  document.body.appendChild(dlg);
  openModal(dlg, { dirty: () => !busy && generalChanged(ctx.project, values()) });
  return dlg;
}

/**
 * The General section: the facts as text and "Edit…" (#4066).
 * @param {any} page The page object (`ctx`, `refreshProject`).
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @returns {{node: HTMLElement, draw: () => void}} The section; `draw` shows the project as it is saved now.
 */
export function generalSection(page, id) {
  const facts = el('div', { class: 'ps-facts-box' });
  const draw = () => fill(facts, generalFacts(page.ctx.project));
  const edit = el('button', { type: 'button', class: 'btn small', id: 'ps-edit', 'data-act': 'edit-general', 'aria-haspopup': 'dialog', onclick: () => openGeneralEdit(page, edit, draw) }, icon('edit', 14), t('ps.edit'));
  draw();
  const node = el('section', { class: 'settings-section ps-section', id, 'aria-labelledby': `${id}-title` },
    el('div', { class: 'ps-head ps-head-start' }, el('h2', { id: `${id}-title` }, t('ps.general')), edit), facts);   // Edit beside the title, as in the Continuous Learning
  return { node, draw };
}
