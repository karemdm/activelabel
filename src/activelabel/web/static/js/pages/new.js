// @ts-check
/* The New project dialog, over the list of projects (#4063), as Continuous Learning `components/project-dialogs.js`
 * (newProjectDialog): Project name, Description (optional) and the annotation type in cards, none chosen; Enter with no
 * type says so and moves to the cards; each error stays beside its field; Close then Create project in the foot;
 * creating opens the project. ActiveLabel adds what its types need: the classes (or the targets of a regression),
 * the points of a keypoints project and the mode of a segmentation project. "Start from" (#4060, CL `template-start.js`)
 * takes the type and the classes from a template or another project. `/projects/new` opens the list with it. */
import { parseNames } from '../cv/common/keypoints.js';
import { taskPicker } from '../cv/common/names.js';
import { segModePicker } from '../cv/common/seg_mode.js';
import { api } from '../shell/api.js';
import { can } from '../shell/capabilities.js';
import { fieldsChanged, openModal, requestClose } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { lengthCounter } from '../shell/length_counter.js';
import { readJson, removeItem, writeJson } from '../shell/storage.js';
import { toastError } from '../shell/toast.js';
import { chipsInput, fieldError } from '../shell/widgets.js';
import { readSources, startFromField } from './project_templates.js';

/** @typedef {HTMLFormElement & {elements: HTMLFormControlsCollection & {name: HTMLInputElement, description: HTMLTextAreaElement, keypoint_names: HTMLTextAreaElement}}} NewForm */

/** The address of the dialog: a reload (a language switch) or a link opens the list with it open. */
export const NEW_PATH = '/projects/new';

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

/** The red star of a required field. @returns {HTMLElement} The mark. */
const req = () => el('span', { class: 'req' }, '*');

/**
 * The fields of a new project, in the order of Continuous Learning (name, description, type), then the fields of
 * ActiveLabel types; the foot has Close and Create project, the primary last.
 * @param {() => void} close Closes the dialog (asking first when something was typed).
 * @returns {NewForm} The form.
 */
export function newProjectForm(close) {
  return /** @type {NewForm} */ (el('form', { id: 'new-form', class: 'dialog-body form new-project', novalidate: true },
    el('h2', null, t('new.title')),
    el('div', { class: 'field' }, el('label', { for: 'f-name' }, t('new.name_label'), ' ', req()),
      el('input', { id: 'f-name', name: 'name', type: 'text', maxlength: '100', required: true, autocomplete: 'off', placeholder: t('new.name_ph') })),
    el('div', { class: 'field' }, el('label', { for: 'f-desc' }, t('new.description_label')),
      el('textarea', { id: 'f-desc', name: 'description', rows: '3', maxlength: '2000', placeholder: t('new.description_ph') })),
    el('fieldset', { class: 'field field-task np-types', id: 'np-types', 'aria-describedby': 'np-types-hint' },
      el('legend', null, t('new.type_label'), ' ', req()),
      el('p', { class: 'hint', id: 'np-types-hint' }, t('new.type_hint')),
      el('div', { id: 'task-picker' }),
      el('p', { class: 'field-error', id: 'np-types-error', role: 'alert', hidden: true })),
    el('fieldset', { class: 'field field-task np-types', id: 'seg-mode-field', hidden: true },
      el('legend', null, t('segmode.field')), el('p', { class: 'hint' }, t('segmode.hint')), el('div', { id: 'seg-mode-picker' })),
    el('div', { class: 'field', id: 'classes-field-row' }, el('label', { for: 'classes-input', id: 'classes-label' }, t('field.classes')),
      el('div', { id: 'classes-field' }), el('p', { class: 'hint', id: 'classes-hint' }, t('new.classes_hint'))),
    el('div', { class: 'field', id: 'kp-names-row', hidden: true }, el('label', { for: 'kp-names' }, t('kp.names'), ' ', req()),
      el('textarea', { id: 'kp-names', name: 'keypoint_names', rows: '6', spellcheck: 'false', 'aria-describedby': 'kp-names-hint', placeholder: t('kp.names_ph') }),
      el('p', { class: 'hint', id: 'kp-names-hint' }, t('kp.names_hint'))),
    el('div', { class: 'form-actions' },
      el('button', { type: 'button', class: 'btn', 'data-leave': 'close', onclick: close }, t('common.close')),
      el('button', { type: 'submit', class: 'btn primary', id: 'create-btn' }, t('new.create')))));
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
  const label = form.querySelector('#classes-label');
  const hint = form.querySelector('#classes-hint');
  const pointsRow = /** @type {HTMLElement} */ (form.querySelector('#kp-names-row'));
  const points = form.elements.keypoint_names;
  if (typeof draft.keypoint_names === 'string') points.value = draft.keypoint_names;
  const wording = () => {
    const targets = has('numeric_targets');
    pointsRow.hidden = !has('keypoint_schema');
    /* the targets of a regression project are required, marked like the name (#2358); classes are optional */
    if (label) fill(label, t(targets ? 'field.targets' : 'field.classes'), ...(targets ? [' ', req()] : []));
    if (hint) hint.textContent = t(targets ? 'new.targets_hint' : 'new.classes_hint');
    chips.setPlaceholder(t(targets ? 'targets.placeholder' : 'classes.placeholder'));
    chips.setHelp(t(targets ? 'targets.help' : 'classes.help'));
  };
  picker.node.addEventListener('change', wording);
  wording();
  /* a segmentation project says at once whether it separates each object or paints regions by class (#986) */
  const modes = segModePicker('segmentation_mode', draft.segmentation_mode);
  const modeField = /** @type {HTMLElement} */ (form.querySelector('#seg-mode-field'));
  form.querySelector('#seg-mode-picker').replaceWith(modes.node);
  const syncMode = () => { modeField.hidden = !has('segmentation_mode'); picker.setMode(modes.get()); };
  picker.node.addEventListener('change', syncMode);
  modes.node.addEventListener('segmode', syncMode);
  syncMode();
  return { points, modes };
}

/**
 * The first field that stops the project from being sent, with its message: the name, then the type (Enter with no
 * type moves to the cards, as in Continuous Learning), then the points or the targets the type needs.
 * @param {NewForm} form The form.
 * @param {string} task The type chosen ('' for none).
 * @param {function(string): boolean} has Whether the type chosen has a capability.
 * @param {string[]} classes The classes (or targets) typed.
 * @returns {{field: string, key: string}|null} The field (`name`, `type`, `points`, `targets`) and its message key.
 */
export function firstProblem(form, task, has, classes) {
  if (!form.elements.name.value.trim()) return { field: 'name', key: 'error.project_name_empty' };
  if (!task) return { field: 'type', key: 'new.type_required' };
  if (has('keypoint_schema') && !parseNames(form.elements.keypoint_names.value).length) return { field: 'points', key: 'new.points_required' };
  if (has('numeric_targets') && !classes.length) return { field: 'targets', key: 'new.targets_required' };
  return null;
}

/**
 * The line under the type cards: it says a type is missing and moves the focus to the first card; choosing one
 * hides it.
 * @param {NewForm} form The form.
 * @param {*} picker The type picker.
 * @returns {{show: function(string): void, clear: function(): void}} Shows or hides the line.
 */
function typeError(form, picker) {
  const note = /** @type {HTMLElement} */ (form.querySelector('#np-types-error'));
  const clear = () => { note.hidden = true; };
  picker.node.addEventListener('change', clear);
  return {
    show: (message) => {
      note.textContent = message;
      note.hidden = false;
      /** @type {HTMLInputElement|null} */ (picker.node.querySelector('input'))?.focus();
    },
    clear,
  };
}

/**
 * Puts "Start from" under the description (#4060): choosing a template or another project hides the fields of the
 * type, which then come from it; an empty project shows them again. Nothing is added when there is nothing to start from.
 * @param {NewForm} form The form.
 * @param {*} picker The type picker (its `change` redraws the fields of the type chosen).
 * @param {{templates: object[], projects: object[]}} sources What a project can start from.
 * @returns {{source: () => Object<string, any>, task: () => string}|null} What to send, or null without the field.
 */
export function addStartFrom(form, picker, sources) {
  const own = ['#np-types', '#classes-field-row', '#kp-names-row', '#seg-mode-field'].map((sel) => /** @type {HTMLElement|null} */ (form.querySelector(sel)));
  const field = startFromField(sources, (chosen) => {
    if (chosen) own.forEach((node) => { if (node) node.hidden = true; });
    else {
      own.slice(0, 2).forEach((node) => { if (node) node.hidden = false; });
      picker.node.dispatchEvent(new Event('change'));   // the points and the mode follow the type chosen again
    }
  });
  if (!field) return null;
  form.querySelector('#f-desc')?.closest('.field')?.after(field.row);
  return { source: field.source, task: field.task };
}

/**
 * Makes the form work: the type cards (none chosen), the classes, the fields of the type, the errors beside their
 * field and the request that creates the project.
 * @param {NewForm} form The form, in the page.
 * @param {Record<string, Object>} types The capabilities of each type (see {@link loadTaskTypes}).
 * @param {Object<string, any>} draft What was typed before a reload ({} for none).
 * @param {(project: {id: number}) => void} onCreated Called with the new project.
 * @returns {{picker: *, chips: *, read: () => Object<string, any>, useStart: (start: {source: () => Object<string, any>, task: () => string}|null) => void}}
 *   The type picker, the classes field, what is typed, and where "Start from" is given once it is read.
 */
export function bindNewForm(form, types, draft, onCreated) {
  /** @type {{source: () => Object<string, any>, task: () => string}|null} */
  let start = null;
  const picker = taskPicker('task', '');
  if ([...picker.node.querySelectorAll('input')].some((input) => input.value === draft.task)) picker.set(draft.task);
  form.querySelector('#task-picker').replaceWith(picker.node);
  const chips = chipsInput('classes-input', Array.isArray(draft.classes) ? draft.classes.map(String) : []);
  form.querySelector('#classes-field').replaceWith(chips.node);
  const has = (/** @type {string} */ name) => !!picker.get() && can({ capabilities: types[picker.get()] }, /** @type {*} */ (name));
  const { points, modes } = bindTypeFields(form, picker, chips, draft, has);
  if (typeof draft.name === 'string') form.elements.name.value = draft.name;
  if (typeof draft.description === 'string') form.elements.description.value = draft.description;
  const btn = /** @type {HTMLButtonElement} */ (form.querySelector('#create-btn'));
  /* a name that is empty or taken stays marked on its field (not only in a toast that fades) until it changes (#637) */
  const nameField = form.elements.name;
  nameField.insertAdjacentElement('afterend', lengthCounter(nameField, 'f-name-count'));   // the field stops at 100 characters (#2966)
  const errors = {
    name: fieldError(nameField, 'f-name-error'),
    type: typeError(form, picker),
    targets: fieldError(chips.node.querySelector('input'), 'f-targets-error', chips.node.firstElementChild),
    points: fieldError(points, 'f-points-error'),
  };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const source = start ? start.source() : {};
    const sourced = Object.keys(source).length > 0;   // a template or another project gives the type and the classes (#4060)
    const task = sourced ? start.task() : picker.get();
    const problem = sourced ? (task ? firstProblem(form, task, () => false, []) : { field: 'name', key: 'templates.loading' }) : firstProblem(form, task, has, chips.get());
    Object.values(errors).forEach((error) => error.clear());
    if (problem) { errors[problem.field].show(t(problem.key)); return; }   // beside the field, until it changes: not a toast that outlives the fix
    btn.disabled = true;
    const typed = { name: nameField.value.trim(), description: form.elements.description.value.trim(), task };
    try {
      const project = await api('POST', '/projects', {
        json: sourced ? { ...typed, ...source } : {
          ...typed, classes: chips.get(),
          ...(has('keypoint_schema') ? { keypoint_names: parseNames(points.value) } : {}),
          ...(has('segmentation_mode') ? { segmentation_mode: modes.get() } : {}),
        },
      });
      onCreated(project);
    } catch (err) {
      btn.disabled = false;
      if (err && err.code === 'project_name_taken') errors.name.show(err.message);
      else toastError(err);
    }
  });
  const read = () => ({
    name: nameField.value, description: form.elements.description.value, task: picker.get(), classes: chips.get(), keypoint_names: points.value,
    segmentation_mode: modes.get(),
  });
  return { picker, chips, read, useStart: (given) => { start = given; } };
}

/** Puts an address in the bar without a new Back stop. @param {string} address The path and query. */
const showAddress = (address) => { if (`${location.pathname}${location.search}` !== address) history.replaceState(history.state, '', address); };

/**
 * Opens the New project dialog over the list. While it is open the address is `/projects/new`, so the reload of a
 * language switch opens it again with what was typed; closing it gives the list its address back.
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests): the new project once it is made.
 * @returns {Promise<HTMLDialogElement>} The dialog, open.
 */
export async function openNewProject(go = (url) => { location.href = url; }) {
  const types = await loadTaskTypes();
  const back = location.pathname === NEW_PATH ? '/' : `${location.pathname}${location.search}`;
  let created = false;
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog np-dialog', 'aria-label': t('new.title') }));
  const form = newProjectForm(() => requestClose(dlg));
  dlg.append(form);
  const done = (/** @type {{id: number}} */ project) => {
    created = true;
    writeDraft(undefined, null);
    dlg.close();
    go(`/projects/${project.id}`);
  };
  const { picker, chips, read, useStart } = bindNewForm(form, types, readDraft() || {}, done);
  readSources().then((sources) => { if (dlg.isConnected) useStart(addStartFrom(form, picker, sources)); });
  /* the language links reload the page: keep what was typed until the project is made or the dialog closed */
  const keep = () => { if (dlg.open && !created) writeDraft(undefined, read()); };
  window.addEventListener('pagehide', keep);
  dlg.addEventListener('close', () => {
    window.removeEventListener('pagehide', keep);
    if (!created) writeDraft(undefined, null);
    if (location.pathname === NEW_PATH) showAddress(back);
    dlg.remove();
  });
  document.body.appendChild(dlg);
  showAddress(NEW_PATH);
  openModal(dlg, { dirty: fieldsChanged(dlg, () => [read().task, chips.get()]) });
  form.elements.name.focus();
  return dlg;
}
