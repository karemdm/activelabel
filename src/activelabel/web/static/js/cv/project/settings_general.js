// @ts-check
/* The General section of the project settings (#1391): the name, the description across, for a segmentation
 * project its mode (the type is in the title of the page, not repeated here, #3699) (#986, #1392) and whether the
 * suggestions accepted in a batch train the models (#4072). It has no Save button: the page's one Save (project_settings.js) calls
 * `save()`; an error shows under the fields with what was typed still in them. */
import { segModeOf, segModePicker } from '../common/seg_mode.js';
import { api } from '../../shell/api.js';
import { el, icon } from '../../shell/dom.js';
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
  const node = el('div', { class: 'field ps-wide' },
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
  const node = el('fieldset', { class: 'field ps-wide' }, el('legend', null, t('segmode.field')), picker.node, note, error);
  return { node, get: picker.get, set: picker.set, fail: (message) => { error.textContent = message; error.hidden = false; } };
}

/**
 * The General section.
 * @param {any} page The page object (`ctx`, `refreshProject`).
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @returns {{node: HTMLElement, reset: () => void, dirty: () => boolean, save: (quiet?: boolean) => Promise<boolean>}} The section; `reset` takes the saved values again, `dirty` says whether something is typed and not saved (a `ps-dirty` event tells when it changes) and `save` sends it (true when it went through).
 */
export function generalSection(page, id) {
  const { ctx } = page;
  const p0 = ctx.project;
  const name = /** @type {HTMLInputElement} */ (el('input', { id: 'ps-name', type: 'text', maxlength: '100', required: true, value: p0.name }));
  const linked = (ctx.links || []).some((l) => l.tool === 'cvat');   // the new name reaches CVAT on the next comparison (#587)
  if (linked) name.setAttribute('aria-describedby', 'ps-name-hint');
  const nameCount = lengthCounter(name, 'ps-name-count');   // the field stops at 100 characters (#2966); before the error, which keeps what the field is described by
  const nameError = fieldError(name, 'ps-name-error');
  const desc = /** @type {HTMLTextAreaElement} */ (el('textarea', { id: 'ps-desc', rows: '3', maxlength: '2000' }, p0.description || ''));
  const failure = el('p', { class: 'field-error', role: 'alert', hidden: true });
  const savedMark = el('span', { class: 'ps-saved', role: 'status', hidden: true }, icon('check', 14), t('ps.saved_inline'));   // beside the name once it was saved on its own (#3586)
  const mode = can(p0, 'segmentation_mode') ? modeField(p0, () => sync()) : null;
  const batch = batchField(p0);
  const form = el('form', { class: 'ps-general', novalidate: true },
    el('div', { class: 'field' }, el('label', { for: 'ps-name' }, t('field.name')), name, savedMark, nameCount, linked ? el('p', { class: 'hint', id: 'ps-name-hint' }, t('project.rename_cvat')) : null),
    el('div', { class: 'field ps-wide' }, el('label', { for: 'ps-desc' }, t('field.description')), desc),
    mode ? mode.node : null,
    batch.node,
    el('div', { class: 'ps-wide' }, failure));
  const values = () => ({ name: name.value, description: desc.value, mode: mode ? mode.get() : null, batch: batch.box.checked });
  let changed = false;
  const sync = () => { changed = generalChanged(ctx.project, values()); form.dispatchEvent(new Event('ps-dirty', { bubbles: true })); };
  const reset = () => { name.value = ctx.project.name; desc.value = ctx.project.description || ''; if (mode) mode.set(segModeOf(ctx.project) || 'instance'); batch.box.checked = Boolean(ctx.project.batch_teaches); sync(); };
  let flashing = 0;
  const flash = () => { savedMark.hidden = false; clearTimeout(flashing); flashing = setTimeout(() => { savedMark.hidden = true; }, 3000); };
  name.addEventListener('input', () => { savedMark.hidden = true; sync(); });
  desc.addEventListener('input', () => { failure.hidden = true; sync(); });
  batch.box.addEventListener('change', () => { failure.hidden = true; sync(); });
  const save = async (quiet = false) => {
    if (!name.value.trim()) { nameError.show(t('error.project_name_empty')); return false; }
    failure.hidden = true;
    try {
      const taught = batch.box.checked !== Boolean(ctx.project.batch_teaches) ? { batch_teaches: batch.box.checked } : {};   // sent only when changed
      const body = { name: name.value.trim(), description: desc.value.trim(), ...(mode ? { segmentation_mode: mode.get() } : {}), ...taught };
      const updated = await api('PATCH', `/projects/${ctx.project.id}`, { json: body });
      ctx.project = { ...ctx.project, ...updated };
      changed = false;
      if (!quiet) toast(t('project.saved'), 'success', 3000);   // the name saved on its own says "Saved" beside the field instead
      (updated.warnings || []).forEach((w) => toast(tr(`error.${w.code}`, w.message || w.code, w.params || {}), 'warning', 8000));
      await page.refreshProject();
      return true;
    } catch (err) {
      if (err && err.code === 'segmentation_mode_has_instance_models' && mode) mode.fail(err.message);
      else if (err && err.code === 'project_name_taken') nameError.show(err.message);
      else { failure.textContent = (err && err.message) || ''; failure.hidden = false; }   // under the fields, with what was typed still in them; no toast
      sync();
      return false;
    }
  };
  let busy = false;
  /* the name saves by itself when the field is left (or Enter) and says so beside it; Esc puts the saved name back first, as in Continuous Learning (#3586) */
  name.addEventListener('change', async () => {
    if (busy || name.value.trim() === ctx.project.name || !name.value.trim()) return;
    busy = true;
    try { if (await save(true)) flash(); } finally { busy = false; }
  });
  name.addEventListener('keydown', (e) => { if (e.key === 'Escape' && name.value !== ctx.project.name) { name.value = ctx.project.name; savedMark.hidden = true; sync(); } });
  form.addEventListener('submit', (e) => { e.preventDefault(); if (!busy) save(); });   // Enter in the name field (its change already saves it)
  const node = el('section', { class: 'settings-section ps-section', id, 'aria-labelledby': `${id}-title` },
    el('h2', { id: `${id}-title` }, t('ps.general')), form);
  return { node, reset, dirty: () => changed, save };
}
