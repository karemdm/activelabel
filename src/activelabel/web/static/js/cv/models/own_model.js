// @ts-check
/* Own models (#728): a model trained elsewhere (a weights file or a Hugging Face Hub id) sent to the Models step,
 * its settings (kind of task, architecture, categories, input, mapping, license) and its check on a few images.
 * The server keeps the card (see training/models/own_models.py); this module draws its part of the card and dialogs. */
import { mappingEditor } from './class_mapping.js';
import { api, jobFailure } from '../../shell/api.js';
import { filePicker } from '../../shell/file_picker.js';
import { openModal, dialogCancelButton } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';
import { isActiveJob, isActiveStatus } from '../../shell/job_status.js';

const OWN_ACCEPT = '.pt,.pth,.ckpt,.safetensors,.onnx,.zip';
const CHECKPOINT_FAMILIES = ['torchvision', 'timm', 'smp'];
const RESIZES = ['stretch', 'letterbox', 'center_crop'];

/**
 * Whether a model is one of the person's own (added from a file).
 * @param {any} m The model.
 * @returns {boolean} True when it is their own.
 */
export const isOwn = (m) => m.source === 'own';
/**
 * Whether the check of an own model is queued or running (the panel polls meanwhile).
 * @param {any} m The model.
 * @returns {boolean} True when it is their own and its check is queued or running.
 */
export const checking = (m) => isOwn(m) && isActiveJob(m.check);

/**
 * A text field with its label (and an optional hint under it).
 * @param {string} id The id of the input (the label points at it).
 * @param {string} label The text of the label.
 * @param {HTMLElement} input The input control.
 * @param {string|null} [hint] The hint under the input, or null.
 * @param {boolean} [optional] Whether to mark the field as optional.
 * @returns {HTMLElement} The field.
 */
function field(id, label, input, hint, optional = false) {
  return el('div', { class: 'field' },
    el('label', { for: id }, label, optional ? el('span', { class: 'optional' }, ` · ${t('step.optional')}`) : null),
    input,
    hint ? el('p', { class: 'hint', id: `${id}-hint` }, hint) : null);
}

/**
 * Three numbers typed as "0.485, 0.456, 0.406" (null when they are not three numbers).
 * @param {string} text The text typed.
 * @returns {number[]|null} The three numbers, or null.
 */
export function parseTriple(text) {
  const parts = String(text || '').split(/[,;\s]+/).filter(Boolean).map(Number);
  return parts.length === 3 && parts.every((n) => Number.isFinite(n)) ? parts : null;
}

/**
 * The categories typed one per line (empty lines dropped).
 * @param {string} text The text typed.
 * @returns {string[]} The categories.
 */
export const parseCategories = (text) => String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

/**
 * The mapping kept for new categories: the pairs whose category is still there, and a class of the same name
 * (ignoring case) for each new category.
 * @param {any} mapping The mapping so far (category to class).
 * @param {string[]} categories The new categories.
 * @param {string[]} projectClasses The classes of the project.
 * @returns {Object<string, string>} The mapping to keep.
 */
function keepOrMatch(mapping, categories, projectClasses) {
  const out = Object.fromEntries(Object.entries(mapping || {}).filter(([c]) => categories.includes(c)));
  for (const c of categories) {
    const same = projectClasses.find((cls) => cls.toLowerCase() === c.toLowerCase());
    if (!(c in out) && same) out[c] = same;
  }
  return out;
}

/**
 * The dialog that sends a weights file or a Hub id; resolves after the model was added (or the dialog closed).
 * @param {{projectId: number|string, trigger?: HTMLElement|null, onAdded?: (model: any) => *}} opts The project, the control that opened the dialog (focus returns to it) and what runs after the model was added.
 * @returns {HTMLDialogElement} The dialog, already open.
 */
export function ownUploadDialog({ projectId, trigger, onAdded }) {
  const picker = filePicker({ id: 'md-own-file', accept: OWN_ACCEPT });
  const file = picker.input;
  const hub = el('input', { type: 'text', id: 'md-own-hub', placeholder: 'organisation/model', autocomplete: 'off', spellcheck: 'false' });
  const label = el('input', { type: 'text', id: 'md-own-label', maxlength: '500' });
  const licence = el('input', { type: 'text', id: 'md-own-licence', maxlength: '500', required: true, placeholder: 'Apache-2.0, MIT, AGPL-3.0…' });
  const origin = el('input', { type: 'text', id: 'md-own-origin', maxlength: '500' });
  const err = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const save = el('button', { type: 'submit', class: 'btn primary' }, t('md.own_add'));
  const fromFile = el('input', { type: 'radio', name: 'md-own-way', id: 'md-own-way-file', value: 'file', checked: true });
  const fromHub = el('input', { type: 'radio', name: 'md-own-way', id: 'md-own-way-hub', value: 'hub' });
  const fileBox = field('md-own-file', t('md.own_file'), picker.node, t('md.own_file_hint'));
  const hubBox = field('md-own-hub', t('md.own_hub'), hub, t('md.own_hub_hint'));
  const showWay = () => { fileBox.hidden = !fromFile.checked; hubBox.hidden = fromFile.checked; };
  fromFile.addEventListener('change', showWay);
  fromHub.addEventListener('change', showWay);
  showWay();
  const dlg = el('dialog', { class: 'dialog wide', 'aria-labelledby': 'md-own-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-own-t' }, t('md.own_title')),
      el('p', { class: 'muted' }, t('md.own_intro')),
      el('fieldset', { class: 'field' }, el('legend', null, t('md.own_way')),
        el('div', { class: 'md-own-ways' },
          el('label', { for: 'md-own-way-file', class: 'check' }, fromFile, ` ${t('md.own_way_file')}`),
          el('label', { for: 'md-own-way-hub', class: 'check' }, fromHub, ` ${t('md.own_way_hub')}`))),
      fileBox, hubBox,
      field('md-own-label', t('md.own_label'), label, null, true),
      field('md-own-licence', t('md.own_licence'), licence, t('md.own_licence_hint')),
      field('md-own-origin', t('md.own_origin'), origin, t('md.own_origin_hint'), true),
      el('p', { class: 'hint' }, icon('info', 14), ` ${t('md.own_safety')}`),
      err,
      el('div', { class: 'form-actions' }, dialogCancelButton(), save)));
  const fail = (text) => { err.textContent = text; err.hidden = false; };
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    const form = new FormData();
    if (fromFile.checked) {
      if (!file.files || !file.files.length) { fail(t('md.own_need_file')); picker.button.focus(); return; }
      form.append('file', file.files[0]);
    } else {
      if (!hub.value.trim()) { fail(t('md.own_need_hub')); hub.focus(); return; }
      form.append('hub', hub.value.trim());
    }
    if (!licence.value.trim()) { fail(t('md.own_need_licence')); licence.focus(); return; }
    form.append('label', label.value);
    form.append('licence', licence.value);
    form.append('origin', origin.value);
    save.disabled = true;
    save.textContent = t('md.own_sending');
    try {
      const m = await api('POST', `/projects/${projectId}/models/own`, { body: form });
      dlg.close();
      toast(t('md.own_added', { n: m.number }), 'success', 5000);
      if (onAdded) await onAdded(m);
    } catch (e2) {
      save.disabled = false;
      save.textContent = t('md.own_add');
      fail(e2.message);
    }
  });
  dlg.addEventListener('close', () => { dlg.remove(); if (trigger) trigger.focus(); });
  document.body.appendChild(dlg);
  openModal(dlg, { dirty: true });   // Esc, X or Back with a file or fields chosen ask first (#852)
  picker.button.focus();   // the visible button, not the native input kept out of sight
  return dlg;
}

/**
 * One line on the check of an own model: what it found, what it needs, or why it failed.
 * @param {any} m The model.
 * @returns {HTMLElement} The line.
 */
export function checkLine(m) {
  const c = m.check || {};
  const status = c.status || 'pending';
  if (isActiveStatus(status)) {
    const text = c.message && c.message.startsWith('train_env_install:') ? t('md.installing', { pkg: c.message.split(':')[1] }) : status === 'queued' ? queuedText(c) : t(`md.own_check_${status}`);
    return el('p', { class: 'md-own-check busy', 'data-status': status }, el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), text);
  }
  if (status === 'done') {
    const found = Object.entries(c.found || {}).map(([k, v]) => `${k} ${num(v)}`).join(', ');
    return el('p', { class: 'md-own-check done', 'data-status': status }, icon('check', 14),
      ` ${tn('md.own_check_done', c.images || 0, { objects: num(c.objects || 0) })}`, found ? el('span', { class: 'muted' }, ` · ${found}`) : null);
  }
  if (status === 'failed') {
    return el('p', { class: 'md-own-check tr-fail', 'data-status': status }, icon('error', 14), ` ${c.error === 'interrupted' ? t('md.interrupted') : t('md.own_check_failed', { error: jobFailure(c) || '' })}`);
  }
  if (status === 'needs') {
    return el('p', { class: 'md-own-check', 'data-status': status }, icon('info', 14), ` ${t('md.own_check_needs', { list: (c.needs || []).map((n) => t(`md.own_need_${n}`)).join(', ') })}`);
  }
  return el('p', { class: 'md-own-check muted', 'data-status': status }, t(m.blocker === 'settings' ? 'md.own_blocker_settings' : 'md.own_check_pending'));
}

/**
 * What still keeps an own model from pre-annotating, as a sentence (null when nothing).
 * @param {any} m The model.
 * @returns {string|null} The sentence, or null.
 */
export function blockerText(m) {
  if (!m.blocker || m.blocker === 'check' || m.blocker === 'settings') return null;
  return t(`md.own_blocker_${m.blocker}`);
}

/**
 * Queue the check (again).
 * @param {number|string} projectId The project.
 * @param {any} m The model.
 * @returns {Promise<void>} Resolves when the request was sent (a failure is shown as a toast).
 */
export async function startCheck(projectId, m) {
  try { await api('POST', `/projects/${projectId}/models/${m.number}/check`); } catch (err) { toastError(err); }
}

/**
 * Cancel a queued or running check.
 * @param {number|string} projectId The project.
 * @param {any} m The model.
 * @returns {Promise<void>} Resolves when the job was asked to stop (a failure is shown as a toast).
 */
export async function cancelCheck(projectId, m) {
  try { await cancelById(m.check && m.check.job); } catch (err) { toastError(err); }
}

/**
 * The controls of the input an own model reads: size, mean, deviation and how the image is resized.
 *
 * @param {{size?: number, mean?: number[], std?: number[], resize?: string}} input The input settings saved, if any.
 * @returns {{size: HTMLInputElement, mean: HTMLInputElement, std: HTMLInputElement, resize: HTMLSelectElement}} The controls.
 */
function inputControls(input) {
  const size = el('input', { type: 'number', id: 'md-own-size', min: '16', max: '4096', step: '1', value: input.size || '' });
  const mean = el('input', { type: 'text', id: 'md-own-mean', value: (input.mean || []).join(', ') });
  const std = el('input', { type: 'text', id: 'md-own-std', value: (input.std || []).join(', ') });
  const resize = el('select', { id: 'md-own-resize', class: 'tr-select' },
    ...RESIZES.map((r) => el('option', { value: r, selected: r === (input.resize || 'stretch') }, tr(`md.own_resize_${r}`, r))));
  return { size, mean, std, resize };
}

/**
 * The fieldset that holds the input controls, with the hint of the model's format.
 *
 * @param {string} format The format of the model.
 * @param {ReturnType<typeof inputControls>} controls The controls.
 * @returns {HTMLElement} The fieldset.
 */
function inputFieldset(format, { size, mean, std, resize }) {
  return el('fieldset', { class: 'field md-own-input' }, el('legend', null, t('md.own_input')),
    el('p', { class: 'hint' }, t(`md.own_input_hint_${format}`)),
    el('div', { class: 'md-own-grid' },
      field('md-own-size', t('md.own_size'), size), field('md-own-resize', t('md.own_resize'), resize),
      field('md-own-mean', t('md.own_mean'), mean), field('md-own-std', t('md.own_std'), std)));
}

/**
 * The settings dialog of an own model.
 * @param {object} opts The options.
 * @param {number|string} opts.projectId The project.
 * @param {any} opts.model The own model.
 * @param {any[]} [opts.catalog] The training catalog entries of the project's type.
 * @param {string[]} opts.projectClasses The classes of the project.
 * @param {(entry: any) => string} opts.archName The name of an architecture of the catalog.
 * @param {HTMLElement|null} [opts.trigger] The control that opened the dialog (focus returns to it).
 * @param {(model: any) => *} [opts.onSaved] Called after the settings were saved.
 * @returns {HTMLDialogElement} The dialog, already open.
 */
export function ownSettingsDialog({ projectId, model: m, catalog, projectClasses, archName, trigger, onSaved }) {
  const s = m.settings || {};
  const kinds = m.kinds || [];
  const st = { kind: s.task_kind || kinds[0] || '' };
  const kind = el('select', { id: 'md-own-kind', class: 'tr-select' },
    ...kinds.map((k) => el('option', { value: k, selected: k === st.kind }, tr(`md.own_kind_${k}`, k))));
  const archs = () => (catalog || []).filter((x) => CHECKPOINT_FAMILIES.includes(x.family) && x.task_kind === st.kind);
  const arch = el('select', { id: 'md-own-arch', class: 'tr-select' });
  const drawArchs = () => fill(arch, el('option', { value: '' }, t('md.own_arch_choose')),
    ...archs().map((x) => el('option', { value: x.id, selected: x.id === s.model }, archName(x))));
  drawArchs();
  const outputs = (m.detected || {}).outputs;
  const cats = el('textarea', { id: 'md-own-cats', rows: '5', spellcheck: 'false' }, (s.categories || []).join('\n'));
  const input = s.input || {};
  const { size, mean, std, resize } = inputControls(input);
  const points = el('input', { type: 'number', id: 'md-own-points', min: '1', max: '200', step: '1', value: s.num_keypoints || '' });
  const licence = el('input', { type: 'text', id: 'md-own-set-licence', maxlength: '500', value: m.licence || '' });
  const origin = el('input', { type: 'text', id: 'md-own-set-origin', maxlength: '500', value: m.origin || '' });
  const err = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const showClash = () => {
    const c = editor.clash();
    err.textContent = c ? t('md.mapping_duplicate', { category: c.category, classes: c.classes.join(', ') }) : '';
    err.hidden = !c;
    return !!c;
  };
  const initial = Object.keys(m.mapping || {}).length ? m.mapping : m.suggested;
  const editor = mappingEditor({ categories: s.categories || [], projectClasses, initial, onChange: showClash, idPrefix: 'md-own-map' });
  cats.addEventListener('change', () => editor.reset(parseCategories(cats.value), keepOrMatch(editor.mapping(), parseCategories(cats.value), projectClasses)));
  const archBox = field('md-own-arch', t('md.own_arch'), arch, t('md.own_arch_hint'));
  const pointsBox = field('md-own-points', t('md.own_points'), points, null, true);
  const usesInput = m.format !== 'ultralytics';
  const inputBox = inputFieldset(m.format, { size, mean, std, resize });
  const showKind = () => {
    archBox.hidden = m.format !== 'checkpoint';
    pointsBox.hidden = st.kind !== 'keypoints';
  };
  kind.addEventListener('change', () => { st.kind = kind.value; drawArchs(); showKind(); });
  showKind();
  inputBox.hidden = !usesInput;
  const save = el('button', { type: 'submit', class: 'btn primary' }, t('common.save'));
  const dlg = el('dialog', { class: 'dialog wide', 'aria-labelledby': 'md-own-set-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-own-set-t' }, t('md.own_settings_title', { n: m.number })),
      el('p', { class: 'muted' }, t('md.own_settings_intro')),
      field('md-own-kind', t('md.own_kind'), kind),
      archBox,
      field('md-own-cats', t('md.own_categories'), cats, outputs ? tn('md.own_outputs', outputs) : t('md.own_categories_hint')),
      pointsBox,
      inputBox,
      el('fieldset', { class: 'field' }, el('legend', null, t('md.mapping')), editor.node),
      field('md-own-set-licence', t('md.own_licence'), licence, t('md.own_licence_hint')),
      field('md-own-set-origin', t('md.own_origin'), origin, null, true),
      err,
      el('div', { class: 'form-actions' }, dialogCancelButton(), save)));
  const fail = (text) => { err.textContent = text; err.hidden = false; };
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (showClash()) return;
    const body = { task_kind: st.kind, categories: parseCategories(cats.value), mapping: editor.mapping(), licence: licence.value, origin: origin.value };
    if (m.format === 'checkpoint') body.model = arch.value;
    if (st.kind === 'keypoints') body.num_keypoints = points.value ? Number(points.value) : null;
    if (usesInput) {
      const triple = [parseTriple(mean.value), parseTriple(std.value)];
      if (!triple[0] || !triple[1]) { fail(t('md.own_triple')); mean.focus(); return; }
      body.input = { mean: triple[0], std: triple[1], resize: resize.value, ...(size.value ? { size: Number(size.value) } : {}) };
    }
    save.disabled = true;
    try {
      await api('PATCH', `/projects/${projectId}/models/${m.number}/own`, { json: body });
      dlg.close();
      toast(t('md.own_saved', { n: m.number }), 'success', 3000);
      if (onSaved) await onSaved();
    } catch (e2) { save.disabled = false; fail(e2.message); }
  });
  dlg.addEventListener('close', () => { dlg.remove(); if (trigger) trigger.focus(); });
  document.body.appendChild(dlg);
  openModal(dlg, { dirty: true });
  kind.focus();
  return dlg;
}
