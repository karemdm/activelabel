// @ts-check
/* The dialog the "Evaluate" button of a model opens (#1762): which data version and which part of it (with the
 * number of images of each) the model is evaluated on, and test-time augmentation (#325), explained. A fold model
 * on its own K-fold version is offered only its fold's validation part, a model trained on every fold only the
 * test part, as the server allows. "A task" (#4204) evaluates instead on the images of a task a person labeled or
 * reviewed. */
import { partName } from '../common/names.js';
import { api } from '../../shell/api.js';
import { openModal, dialogCancelButton } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/**
 * What the dialog keeps.
 *
 * @typedef {object} EvaluateDialog
 * @property {any} model The model.
 * @property {any[]} versions The dataset versions of the project, newest first.
 * @property {HTMLSelectElement} version The choice of version.
 * @property {HTMLElement} parts The choices of part.
 * @property {HTMLElement} note What the chosen version means for this model.
 * @property {any[]} tasks The tasks with images a person annotated (#4204).
 * @property {HTMLElement} where The choice between a version and a task.
 * @property {HTMLElement} versionBox Holds the choice of version, its note and its parts.
 * @property {HTMLElement} taskBox Holds the choice of task and what it means.
 * @property {HTMLSelectElement} task The choice of task.
 * @property {HTMLInputElement} tta The test-time augmentation choice.
 * @property {HTMLButtonElement} go The button that starts.
 */

/**
 * The parts of a version a model can be evaluated on, with their images.
 * @param {any} version The version (`version`, `sizes`; `sizes.folds` for a K-fold one).
 * @param {any} model The model (`dataset` and `fold` it was trained on).
 * @returns {{part: string, fold: number|null, images: number}[]} The choices (an empty part is left out).
 */
export function partChoices(version, model) {
  const sizes = version.sizes || {};
  const own = version.version === model.dataset;
  if (Array.isArray(sizes.folds)) {
    if (own && typeof model.fold === 'number') return [{ part: 'val', fold: model.fold, images: sizes.folds[model.fold] || 0 }];
    const test = sizes.test ? [{ part: 'test', fold: null, images: sizes.test }] : [];
    if (own && model.fold === 'all') return test;
    return [...test, ...sizes.folds.map((n, i) => ({ part: 'val', fold: i, images: n })).filter((c) => c.images)];
  }
  return ['test', 'val'].map((part) => ({ part, fold: null, images: sizes[part] || 0 })).filter((c) => c.images);
}

/**
 * The version a model is evaluated on first: the one it was trained on, else the newest (an imported model, #1764,
 * or a version deleted since).
 * @param {any[]} versions The versions, newest first.
 * @param {any} model The model.
 * @returns {number|null} The version, or null without any.
 */
export function defaultVersion(versions, model) {
  const own = versions.find((v) => v.version === model.dataset);
  return own ? own.version : versions.length ? versions[0].version : null;
}

/**
 * What evaluating on a version means for this model: nothing on its own version, a warning on another one.
 * @param {any} model The model.
 * @param {number} version The version chosen.
 * @param {boolean} imported Whether the model came from another project.
 * @returns {string} The note, or ''.
 */
export function versionNote(model, version, imported) {
  if (imported) return t('md.eval_imported_note');
  return model.dataset != null && version !== model.dataset ? t('md.eval_other_version', { n: model.dataset }) : '';
}

/**
 * The name of a version in the choice: the training one is marked, also when it was deleted (#1827).
 * @param {any} version The version (`deleted` for the model's own kept one).
 * @param {any} model The model.
 * @param {boolean} imported Whether the model came from another project.
 * @returns {string} The text.
 */
function versionLabel(version, model, imported) {
  if (imported || version.version !== model.dataset) return t('tr.dataset_short', { n: version.version });
  return t(version.deleted ? 'md.eval_version_trained_deleted' : 'md.eval_version_trained', { n: version.version });
}

/**
 * Whether the model's version was deleted before its parts were kept: nothing tells which images it saw (#1827).
 * @param {any} model The model (`dataset_deleted`, `dataset_kept`).
 * @returns {boolean} True when it cannot be evaluated.
 */
export function legacy(model) {
  return !!model.dataset_deleted && !model.dataset_kept;
}

/**
 * The body of the start: the device, the version, the part, its fold and test-time augmentation.
 * @param {number} version The version.
 * @param {string} choice The part chosen, as `part` or `part:fold`.
 * @param {boolean} tta Whether to use test-time augmentation.
 * @returns {object} The body of POST .../evaluation.
 */
export function startBody(version, choice, tta) {
  const [part, fold] = choice.split(':');
  return { device: 'auto', version, part, ...(fold != null ? { fold: Number(fold) } : {}), ...(tta ? { tta: true } : {}) };
}

/**
 * The body of the start on a task (#4204): the device, the task and test-time augmentation.
 * @param {number} task The id of the task.
 * @param {boolean} tta Whether to use test-time augmentation.
 * @returns {object} The body of POST .../evaluation.
 */
export function taskBody(task, tta) {
  return { device: 'auto', task, ...(tta ? { tta: true } : {}) };
}

/**
 * Whether the dialog evaluates on a task rather than on a part of a version.
 * @param {EvaluateDialog} dx The dialog.
 * @returns {boolean} True for a task.
 */
function onTask(dx) {
  const chosen = /** @type {HTMLInputElement|null} */ (dx.where.querySelector('input:checked'));
  return !!chosen && chosen.value === 'task';
}

/**
 * Shows the choice of version or of task, as chosen, and turns the start on when there is something to evaluate.
 * @param {EvaluateDialog} dx The dialog.
 * @param {boolean} imported Whether the model came from another project.
 */
function drawWhere(dx, imported) {
  const task = onTask(dx);
  dx.versionBox.hidden = task;
  dx.taskBox.hidden = !task;
  if (task) dx.go.disabled = !dx.tasks.length || legacy(dx.model);   // the images it saw are not known: none can be left out
  else drawParts(dx, imported);
}

/**
 * The choice between a part of a version and a task (#4204), and the choice of task.
 * @param {EvaluateDialog} dx The dialog.
 * @param {boolean} first Whether the task is chosen first (the project has no version).
 * @returns {HTMLElement} The task's box (the choice of the place is `dx.where`).
 */
function taskChoice(dx, first) {
  const radio = (value, label, checked) => el('label', { class: 'ds-check' }, el('input', { type: 'radio', name: 'md-eval-where', value, checked, 'data-act': `eval-on-${value}` }), label);
  dx.where = el('fieldset', { class: 'md-eval-where' }, el('legend', null, t('md.eval_on')),
    radio('version', t('md.eval_on_version'), !first), radio('task', t('md.eval_on_task'), first));
  return el('div', { class: 'md-eval-task', hidden: !first },
    dx.tasks.length
      ? el('div', { class: 'field' }, el('label', { for: 'md-eval-task' }, t('md.eval_task')), dx.task)
      : el('p', { class: 'muted' }, t('md.eval_no_task')),
    el('p', { class: 'hint' }, t('md.eval_task_help')));
}

/**
 * Draws the parts of the chosen version, the first one chosen.
 * @param {EvaluateDialog} dx The dialog.
 * @param {boolean} imported Whether the model came from another project.
 */
function drawParts(dx, imported) {
  const version = dx.versions.find((v) => String(v.version) === dx.version.value);
  const choices = version ? partChoices(version, dx.model) : [];
  fill(dx.parts, el('legend', null, t('md.eval_part')), ...choices.map((c, i) => {
    const value = c.fold == null ? c.part : `${c.part}:${c.fold}`;
    const name = c.fold == null ? partName(c.part) : `${partName(c.part)} · ${t('ds.fold', { n: c.fold + 1 })}`;
    return el('label', { class: 'ds-check' }, el('input', { type: 'radio', name: 'md-eval-part', value, checked: i === 0 }),
      tn('md.eval_part_images', c.images, { part: name }));
  }), choices.length ? null : el('p', { class: 'muted' }, t('md.eval_no_part')));
  dx.parts.hidden = !version; // without a version the dialog only says to create one
  dx.go.disabled = !choices.length;
  dx.note.textContent = legacy(dx.model) ? t('error.evaluation_version_deleted', { version: dx.model.dataset })
    : version ? versionNote(dx.model, version.version, imported) : '';
  dx.note.hidden = !dx.note.textContent;
}

/**
 * Opens the dialog; the evaluation starts when it is sent.
 * @param {object} opts What the dialog needs.
 * @param {number|string} opts.projectId The project.
 * @param {any} opts.model The model.
 * @param {boolean} opts.imported Whether it came from another project.
 * @param {HTMLElement|null} opts.trigger The button that opened it (it gets the focus back).
 * @param {(body: object) => unknown} opts.onStart What starts the evaluation.
 * @returns {Promise<EvaluateDialog|null>} The dialog, or null when the versions could not be read.
 */
export async function openEvaluate({ projectId, model, imported, trigger, onStart }) {
  let versions;
  let tasks;
  try {
    [versions, tasks] = await Promise.all([api('GET', `/projects/${projectId}/datasets`).then((d) => d.versions || []),
      api('GET', `/projects/${projectId}/tasks?remote_state=false&jobs=false`).then((d) => (d.tasks || []).filter((x) => x.annotated > 0))]);
  } catch (err) { toastError(err); return null; }
  if (model.dataset_kept) versions = [{ ...model.dataset_kept, deleted: true }, ...versions]; // its own, deleted (#1827)
  const first = defaultVersion(versions, model);
  /** @type {EvaluateDialog} */
  const dx = {
    model, versions, tasks, where: null, versionBox: null, taskBox: null,
    task: /** @type {HTMLSelectElement} */ (el('select', { id: 'md-eval-task' }, ...tasks.map((x) => el('option', { value: String(x.id) }, tn('md.eval_task_images', x.annotated, { task: x.name }))))),
    version: /** @type {HTMLSelectElement} */ (el('select', { id: 'md-eval-version' }, ...versions.map((v) => el('option', { value: String(v.version), selected: v.version === first },
      versionLabel(v, model, imported))))),
    parts: el('fieldset', { class: 'md-eval-parts' }),
    note: el('p', { class: 'hint', 'data-testid': 'md-eval-note' }),
    tta: /** @type {HTMLInputElement} */ (el('input', { type: 'checkbox', id: 'md-eval-tta', 'data-act': 'eval-tta' })),
    go: /** @type {HTMLButtonElement} */ (el('button', { type: 'submit', class: 'btn primary', 'data-act': 'eval-go' }, t('md.eval_start'))),
  };
  dx.taskBox = taskChoice(dx, !versions.length && tasks.length > 0);
  dx.versionBox = el('div', { class: 'md-eval-version', hidden: dx.taskBox.hidden === false },
    versions.length
      ? el('div', { class: 'field' }, el('label', { for: 'md-eval-version' }, t('md.eval_version')), dx.version)
      : el('p', { class: 'muted' }, t('error.no_dataset_version')),
    dx.note, dx.parts);
  const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'md-eval-t', 'data-testid': 'md-eval-dialog' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-eval-t' }, t('md.eval_dialog_title', { n: model.number })),
      el('p', { class: 'muted' }, t('md.eval_help')),
      dx.where, dx.versionBox, dx.taskBox,
      /* an option of how to predict, not a part: its own group (#2360); with nothing to evaluate on there is nothing to choose */
      el('fieldset', { class: 'md-eval-tta', hidden: !versions.length && !tasks.length }, el('legend', null, t('md.eval_tta_title')),
        el('label', { class: 'ds-check', for: 'md-eval-tta' }, dx.tta, t('md.eval_tta')), el('p', { class: 'hint' }, t('md.eval_tta_help'))),
      el('div', { class: 'form-actions' }, dialogCancelButton(), dx.go)));
  dx.version.addEventListener('change', () => drawParts(dx, imported));
  dx.where.addEventListener('change', () => drawWhere(dx, imported));
  dlg.querySelector('form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (onTask(dx)) {
      if (!dx.tasks.length) return;
      dlg.close();
      onStart(taskBody(Number(dx.task.value), dx.tta.checked));
      return;
    }
    const chosen = /** @type {HTMLInputElement|null} */ (dx.parts.querySelector('input:checked'));
    if (!chosen) return;
    dlg.close();
    onStart(startBody(Number(dx.version.value), chosen.value, dx.tta.checked));
  });
  dlg.addEventListener('close', () => { dlg.remove(); if (trigger && trigger.isConnected) trigger.focus(); });
  document.body.appendChild(dlg);
  drawParts(dx, imported);
  if (!versions.length || legacy(model)) dx.go.disabled = true;
  if (!dx.taskBox.hidden) drawWhere(dx, imported);
  openModal(dlg);
  /* the keyboard starts on the part chosen: the arrows change it, Enter starts */
  const chosen = /** @type {HTMLElement|null} */ (dx.parts.querySelector('input:checked'));
  if (chosen) chosen.focus();
  return dx;
}
