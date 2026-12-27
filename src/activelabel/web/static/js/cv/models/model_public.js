// @ts-check
/* Step 6, Models: adding a public model (#728): the facts and license of each one, and the mapping of its categories to the
 * classes of the project. */
import { mappingEditor } from './class_mapping.js';
import { MAX_MODEL_NOTE } from '../common/limits.js';
import { api } from '../../shell/api.js';
import { fieldsChanged, openModal, dialogCancelButton } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { nf3, num, t, tn, tr } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** The facts of a public model: its accuracy (mask or box mAP on COCO, top-1 on ImageNet, mIoU, when known) and download.
 *  @param {object} m The public model.
 *  @returns {string} The text. */
export function publicStats(m) {
  if (m.mask_map != null) return t('md.public_stats_mask', { mask: nf3.format(m.mask_map), map: nf3.format(m.box_map), mb: num(m.size_mb) });
  if (m.box_map != null) return t('md.public_stats', { map: nf3.format(m.box_map), mb: num(m.size_mb) });
  if (m.top1 != null) return t('md.public_stats_top1', { acc: num(Math.round(m.top1 * 10) / 10), mb: num(m.size_mb) });
  if (m.miou != null) return t('md.public_stats_miou', { miou: num(m.miou), mb: num(m.size_mb) });
  return t('md.public_size', { mb: num(m.size_mb) });
}

/** The text key of the license of a public model that needs none accepted (an ImageNet network says its family).
 *  @param {object} m The public model.
 *  @returns {string} The key. */
export function publicLicenceKey(m) {
  if (m.task_kind === 'semantic') return 'md.public_license_voc';  // torchvision weights on COCO with the VOC categories
  if (m.family) return `md.public_license_${m.family}`;
  return m.open_vocabulary ? 'md.public_license_open' : 'md.public_license';
}

/**
 * What one dialog that adds a public model keeps.
 *
 * @typedef {object} PublicState
 * @property {number|string} projectId The project.
 * @property {HTMLElement|null} trigger The button that opened the dialog (the focus returns to it).
 * @property {() => unknown} onAdded Called once the model is added.
 * @property {{models: any[], project_classes: string[]}} data The public models the project can add, and its classes.
 * @property {{id: string}} st The public model chosen.
 * @property {() => unknown} showClashFn Says when a category goes to two classes.
 * @property {HTMLElement} choices The public models, one radio each.
 * @property {HTMLTextAreaElement} note The note of the model.
 * @property {HTMLButtonElement} save The submit button.
 * @property {HTMLElement} err The error of the form.
 * @property {ReturnType<typeof mappingEditor>} editor The mapping of the categories to the classes.
 * @property {HTMLElement} mapField The field of the mapping.
 * @property {HTMLElement} licence The license of the model chosen.
 * @property {HTMLDialogElement} dlg The dialog.
 */

/**
 * Reads the public models of the catalog and opens the dialog that adds one.
 *
 * @param {object} o
 * @param {number|string} o.projectId The project.
 * @param {HTMLElement|null} o.trigger The button that opened the dialog (the focus returns to it).
 * @param {() => unknown} o.onAdded Called once the model is added.
 * @returns {Promise<void>} Resolves once the dialog is open (or the reason it cannot open is shown).
 */
export async function openAddPublic({ projectId, trigger, onAdded }) {
  let data;
  try { data = await api('GET', `/projects/${projectId}/models/public-catalog`); } catch (err) { toastError(err); return; }
  if (!(data.models || []).length) { toast(t('md.public_none'), 'info', 5000); return; }
  /** @type {PublicState} */
  const state = {
    projectId, trigger, onAdded, data, st: { id: data.models[0].id }, showClashFn: () => showClash(state),
    choices: el('div', { class: 'md-public-list', role: 'radiogroup', 'aria-label': t('md.public_model') }),
    note: el('textarea', { id: 'md-public-note', rows: '2', maxlength: String(MAX_MODEL_NOTE) }),
    save: el('button', { type: 'submit', class: 'btn primary' }, t('md.public_add')),
    err: el('p', { class: 'tr-form-error', role: 'alert', hidden: true }),
    editor: null, mapField: el('fieldset', { class: 'field' }), licence: el('p', { class: 'hint' }), dlg: null,
  };
  state.editor = mappingEditor({ categories: modelOf(state).classes, projectClasses: data.project_classes, initial: modelOf(state).suggested, onChange: state.showClashFn });
  drawChoices(state);
  drawMapping(state);
  buildDialog(state);
  state.dlg.addEventListener('close', () => { state.dlg.remove(); if (state.trigger) state.trigger.focus(); });
  document.body.appendChild(state.dlg);
  openModal(state.dlg, { dirty: fieldsChanged(state.dlg, () => (openVocab(state) ? null : state.editor.mapping())) });
}

/**
 * Builds the dialog and makes its form add the model.
 *
 * @param {PublicState} state The dialog's state.
 */
function buildDialog(state) {
  state.dlg = el('dialog', { class: 'dialog wide', 'aria-labelledby': 'md-pub-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-pub-t' }, t('md.public_title')),
      el('p', { class: 'muted' }, t('md.public_intro')),
      el('fieldset', { class: 'field' }, el('legend', null, t('md.public_model')), state.choices),
      state.mapField,
      el('div', { class: 'field' }, el('label', { for: 'md-public-note' }, t('md.note'), el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), state.note),
      state.licence,
      state.err,
      el('div', { class: 'form-actions' }, dialogCancelButton(), state.save)));
  state.dlg.querySelector('form').addEventListener('submit', (e) => submit(state, e));
}

/**
 * Checks the mapping and adds the model.
 *
 * @param {PublicState} state The dialog's state.
 * @param {Event} e The submit event.
 * @returns {Promise<void>} Resolves once the model is added or the reason it was not is shown.
 */
async function submit(state, e) {
  e.preventDefault();
  if (!openVocab(state) && showClash(state)) return;
  const mapping = openVocab(state) ? {} : state.editor.mapping();
  if (!openVocab(state) && !Object.keys(mapping).length) { state.err.textContent = t('md.mapping_empty'); state.err.hidden = false; return; }
  state.save.disabled = true;
  try {
    const m = await api('POST', `/projects/${state.projectId}/models/public`, { json: { public: state.st.id, mapping, note: state.note.value } });
    state.dlg.close();
    toast(t('md.public_added', { n: m.number }), 'success', 4000);
    await state.onAdded();
  } catch (e2) { state.save.disabled = false; state.err.textContent = e2.message; state.err.hidden = false; }
}

/**
 * The public model chosen.
 * @param {PublicState} state The dialog's state.
 */
function modelOf(state) {
  return state.data.models.find((x) => x.id === state.st.id);
}
/**
 * Whether the model looks for the classes by name, so that it needs no mapping (#625).
 * @param {PublicState} state The dialog's state.
 */
function openVocab(state) {
  return !!modelOf(state).open_vocabulary;
} // looks for the classes by name: no mapping (#625)
/**
 * a category goes to one class only: the first one chosen for two classes is said
 * @param {PublicState} state The dialog's state.
 */
function showClash(state) {
  const c = state.editor.clash();
  state.err.textContent = c ? t('md.mapping_duplicate', { category: c.category, classes: c.classes.join(', ') }) : '';
  state.err.hidden = !c;
  return !!c;
}
/**
 * Draws the public models as radios, with their notes and facts.
 * @param {PublicState} state The dialog's state.
 */
function drawChoices(state) {
  fill(state.choices, ...state.data.models.map((m) => {
    const id = `md-pub-${m.id}`;
    const input = el('input', { type: 'radio', name: 'md-pub', id, value: m.id, checked: m.id === state.st.id, onchange: () => { state.st.id = m.id; drawChoices(state); state.editor.reset(m.classes, m.suggested); drawMapping(state); showClash(state); } });
    return el('label', { class: `md-public-choice${m.id === state.st.id ? ' selected' : ''}`, for: id }, input,
      el('span', { class: 'md-public-text' }, el('strong', null, m.label),
        el('span', { class: 'muted' }, `${tr(`md.pub.${m.id}`, m.note)} · ${publicStats(m)}`)));
  }));
}
/**
 * Draws the mapping of the categories (or the note of an open-vocabulary model) and the license of the model chosen.
 * @param {PublicState} state The dialog's state.
 */
function drawMapping(state) {
  fill(state.mapField, el('legend', null, t('md.mapping')), openVocab(state) ? el('p', { class: 'hint md-open-vocab' }, tn('md.public_open_vocab', state.data.project_classes.length)) : state.editor.node);
  state.licence.textContent = t(publicLicenceKey(modelOf(state)));
}
