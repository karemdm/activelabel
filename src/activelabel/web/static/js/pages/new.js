// @ts-check
/* The new-project form. */
import { parseNames } from '../cv/common/keypoints.js';
import { taskPicker } from '../cv/common/names.js';
import { segModePicker } from '../cv/common/seg_mode.js';
import { api } from '../shell/api.js';
import { can } from '../shell/capabilities.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { lengthCounter } from '../shell/length_counter.js';
import { readJson, removeItem, writeJson } from '../shell/storage.js';
import { toastError } from '../shell/toast.js';
import { chipsInput, fieldError } from '../shell/widgets.js';

/** @typedef {HTMLFormElement & {elements: HTMLFormControlsCollection & {name: HTMLInputElement, description: HTMLTextAreaElement, keypoint_names: HTMLTextAreaElement}}} NewForm */

const DRAFT_KEY = 'activelabel.new-project-draft';

/** The unsent form kept for this tab (switching the language reloads the page, #637); null when there is none.
 * @param {import('../shell/storage.js').Store} [storage] Where it is kept (default: this tab's session).
 * @returns {Object<string, any>|null} The form typed, or null when none is kept or the storage is blocked. */
export function readDraft(storage = 'session') {
  const draft = readJson(DRAFT_KEY, null, storage);
  return draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : null;
}

/** Keep the form for this tab, or forget it (`draft` null or with nothing typed).
 * @param {import('../shell/storage.js').Store|undefined} storage Where to keep it (undefined: this tab's session).
 * @param {Object<string, any>|null} draft The form typed. */
export function writeDraft(storage, draft) {
  const where = storage || 'session';
  const typed = draft && (draft.name || draft.description || (draft.classes || []).length || draft.keypoint_names);
  if (typed) writeJson(DRAFT_KEY, draft, where);
  else removeItem(DRAFT_KEY, where);
}

/**
 * The capabilities of every task, as the server says them (#1915): the form has no project yet to read them from.
 * @returns {Promise<Record<string, Object>>} The capabilities by task; empty when they cannot be read.
 */
export async function loadTaskTypes() {
  try {
    const listed = await api('GET', '/project-types');
    return Object.fromEntries(listed.types.map((entry) => [entry.task, entry.capabilities]));
  } catch {
    return {};
  }
}

/**
 * Fits the form to the type chosen: the targets of a regression project, the points of a keypoints project and
 * the mode of a segmentation project (#986).
 * @param {NewForm} form The form.
 * @param {*} picker The type picker.
 * @param {*} chips The classes (or targets) field.
 * @param {*} draft What was typed before a reload.
 * @param {function(string): boolean} has Whether the type chosen has a capability.
 * @returns {{points: *, modes: *}} The names of the points and the segmentation mode picker.
 */
function bindTypeFields(form, picker, chips, draft, has) {
  /* regression: the "classes" are the targets, the names of the values to predict */
  const label = document.getElementById('classes-label');
  const hint = document.getElementById('classes-hint');
  const pointsRow = document.getElementById('kp-names-row');
  const points = form.elements.keypoint_names;
  if (typeof draft.keypoint_names === 'string') points.value = draft.keypoint_names;
  const wording = () => {
    const targets = has('numeric_targets');
    pointsRow.hidden = !has('keypoint_schema');
    /* the targets of a regression project are required, marked like the name (#2358); classes are optional */
    if (label) fill(label, t(targets ? 'field.targets' : 'field.classes'), ...(targets ? [' ', el('span', { class: 'req' }, '*')] : []));
    if (hint) hint.textContent = t(targets ? 'new.targets_hint' : 'new.classes_hint');
    chips.setPlaceholder(t(targets ? 'targets.placeholder' : 'classes.placeholder'));
    chips.setHelp(t(targets ? 'targets.help' : 'classes.help'));
  };
  picker.node.addEventListener('change', wording);
  wording();
  /* a segmentation project says at once whether it separates each object or paints regions by class (#986) */
  const modes = segModePicker('segmentation_mode', draft.segmentation_mode);
  const modeField = document.getElementById('seg-mode-field');
  document.getElementById('seg-mode-picker').replaceWith(modes.node);
  const syncMode = () => { modeField.hidden = !has('segmentation_mode'); picker.setMode(modes.get()); };
  picker.node.addEventListener('change', syncMode);
  modes.node.addEventListener('segmode', syncMode);
  syncMode();
  return { points, modes };
}

/** The new-project page: the form fits the type chosen with the capabilities the server gives for it. */
export async function initNew() {
  const types = await loadTaskTypes();
  const form = /** @type {NewForm} */ (document.getElementById('new-form'));
  const draft = readDraft() || {};
  const picker = taskPicker('task', 'detection');
  if ([...picker.node.querySelectorAll('input')].some((input) => input.value === draft.task)) picker.set(draft.task);
  document.getElementById('task-picker').replaceWith(picker.node);
  const chips = chipsInput('classes-input', Array.isArray(draft.classes) ? draft.classes.map(String) : []);
  document.getElementById('classes-field').replaceWith(chips.node);
  const has = (/** @type {string} */ name) => can({ capabilities: types[picker.get()] }, /** @type {*} */ (name));
  const { points, modes } = bindTypeFields(form, picker, chips, draft, has);
  if (typeof draft.name === 'string') form.elements.name.value = draft.name;
  if (typeof draft.description === 'string') form.elements.description.value = draft.description;
  const btn = /** @type {HTMLButtonElement} */ (document.getElementById('create-btn'));
  let created = false;
  /* the language links reload the page: keep what was typed until the project is created */
  window.addEventListener('pagehide', () => {
    if (created) return;
    writeDraft(undefined, {
      name: form.elements.name.value, description: form.elements.description.value, task: picker.get(), classes: chips.get(), keypoint_names: points.value,
      segmentation_mode: modes.get(),
    });
  });
  /* a name that is empty or taken stays marked on its field (not only in a toast that fades) until it changes (#637) */
  const nameField = form.elements.name;
  nameField.insertAdjacentElement('afterend', lengthCounter(nameField, 'f-name-count'));   // the field stops at 100 characters (#2966)
  const nameError = fieldError(nameField, 'f-name-error');
  const targetsInput = chips.node.querySelector('input');
  const targetsError = fieldError(targetsInput, 'f-targets-error', chips.node.firstElementChild);
  const pointsError = fieldError(points, 'f-points-error');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = form.elements.name.value.trim();
    if (!name) {
      nameError.show(t('error.project_name_empty'));
      return;
    }
    const task = picker.get();
    const missing = has('keypoint_schema') && !parseNames(points.value).length ? 'new.points_required'
      : has('numeric_targets') && !chips.get().length ? 'new.targets_required' : null;
    if (missing === 'new.targets_required') {
      targetsError.show(t(missing));
      return;
    }
    if (missing) {
      pointsError.show(t(missing));   // beside the field, until the names change: not a toast that outlives the fix
      return;
    }
    nameError.clear();
    targetsError.clear();
    pointsError.clear();
    btn.disabled = true;
    try {
      const project = await api('POST', '/projects', {
        json: {
          name, description: form.elements.description.value.trim(), task, classes: chips.get(),
          ...(has('keypoint_schema') ? { keypoint_names: parseNames(points.value) } : {}),
          ...(has('segmentation_mode') ? { segmentation_mode: modes.get() } : {}),
        },
      });
      created = true;
      writeDraft(undefined, null);
      location.href = `/projects/${project.id}`;
    } catch (err) {
      btn.disabled = false;
      if (err && err.code === 'project_name_taken') nameError.show(err.message);
      else toastError(err);
    }
  });
  form.elements.name.focus();
}
