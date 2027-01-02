// @ts-check
/* Step 5, Training: what a person does with a run: pause or resume it, cancel it, repeat it, save it as a model, delete it. */
import { REPLICAS } from './new_run_replicas.js';
import { MAX_MODEL_NOTE } from '../common/limits.js';
import { api } from '../../shell/api.js';
import { confirmDialog, dialogCancelButton, once, openModal } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { isStoppedJob } from '../../shell/job_status.js';
import { toast, toastError } from '../../shell/toast.js';
import { isComposite } from './run_format.js';
import { discardRun } from './run_detail.js';

/** @typedef {import('./training_state.js').TrainingState} TrainingState */

/**
 * Goes on with a paused, failed or canceled run from its checkpoint, at once as Pause (#4624, as the CL's Resume in
 * run-list.js): nothing is lost, so there is no question first; the toast and the button's tooltip say where it goes on from.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run.
 * @param {() => void} [onDone] Called after the answer (the detail dialog reads the run again).
 */
export async function resumeRun(state, r, onDone = null) {
  try {
    await api('POST', `/projects/${state.projectId}/runs/${r.number}/resume`);
    toast(r.checkpoint_epoch ? t('tr.resumed', { n: r.number, epoch: num(r.checkpoint_epoch) }) : t('tr.resumed_start', { n: r.number }), 'success', 4000);
  } catch (err) { toastError(err); }
  if (onDone) onDone();
  await state.load(true);
}

/**
 * Where a resumed run goes on from: after the last epoch it finished, or from the beginning for a run paused before its
 * first epoch ended (#3435).
 *
 * @param {object} r The run.
 * @returns {string} The words.
 */
export function resumeText(r) {
  return r.checkpoint_epoch ? t('tr.resume_from', { epoch: num(r.checkpoint_epoch) }) : t('tr.resume_start');
}

/**
 * Whether a run can be paused (#3435): a single run that is training now and not pausing already; a grid or all-folds
 * run cannot resume.
 *
 * @param {object} r The run.
 * @returns {boolean} True for a running single run.
 */
export const pausable = (r) => r.status === 'running' && !isComposite(r) && !r.paused;   // a Pause under way is not offered again (#4161)

/**
 * Pauses a running run (#3435): it stops now and keeps its last checkpoint, so Resume goes on from there. Nothing is
 * lost, so there is no question first.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run.
 * @param {() => void} [onDone] Called after the answer (the detail dialog reads the run again).
 */
export async function pauseRun(state, r, onDone = null) {
  r.paused = true;   // the row says Pausing… while its process stops (#4161)
  if (state.redraw) state.redraw();
  try {
    await api('POST', `/projects/${state.projectId}/runs/${r.number}/pause`);
    toast(t('tr.paused', { n: r.number }), 'success', 4000);
  } catch (err) { toastError(err); }
  if (onDone) onDone();
  await state.load(true);
}

/**
 * "Pause" in the detail dialog of a running single run (#3435).
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run.
 * @param {() => void} onDone Called after the answer.
 * @returns {HTMLElement|null} The button; null for a run that cannot be paused.
 */
export function pauseButton(state, r, onDone) {
  if (!pausable(r)) return null;
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'pause', title: t('tr.pause_hint') }, icon('pause', 14), t('tr.pause'));
  button.addEventListener('click', () => {
    button.disabled = true;   // a Pause under way says so (#4161, as the CL's Pausing…), and is not asked twice
    fill(button, icon('pause', 14), t('tr.ph_pausing'));
    pauseRun(state, r, onDone);
  });
  return button;
}

/**
 * "Resume" in the detail of a paused, failed or canceled run that has a checkpoint: it goes on at once, as in the row's menu.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run.
 * @param {() => void} onDone Called after the answer.
 * @returns {HTMLElement|null} The button; null for a run that cannot be resumed.
 */
export function resumeButton(state, r, onDone) {
  if (!state.resumable(r)) return null;
  return el('button', { type: 'button', class: 'btn small primary', 'data-act': 'resume', title: resumeText(r), onclick: () => resumeRun(state, r, onDone) }, t('tr.resume'));
}

/**
 * Asks, then cancels a queued or running run.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run.
 * @param {() => void} [onDone] Called after the answer (the detail dialog reads the run again).
 */
export async function cancelRun(state, r, onDone = null) {
  const text = t(isComposite(r) ? 'tr.cancel_text_composite' : 'tr.cancel_text');   // a grid is never resumed (#1934)
  const ok = await confirmDialog({ title: t('tr.cancel_title', { n: r.number }), text, confirmLabel: t('tr.cancel'), cancelLabel: t('tr.keep_back') });
  if (!ok) return;
  try {
    await api('POST', `/projects/${state.projectId}/runs/${r.number}/cancel`);
    toast(t('tr.cancelled', { n: r.number }), 'success', 3000);
  } catch (err) { toastError(err); }
  if (onDone) onDone();
  await state.load(true);
}

/**
 * "Cancel run" in the detail dialog of a queued or running run (#1772): the same question as in the row's menu.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run.
 * @param {() => void} onDone Called after the answer.
 * @returns {HTMLElement} The button.
 */
export function cancelButton(state, r, onDone) {
  return el('button', { type: 'button', class: 'btn small danger-outline', 'data-act': 'cancel', onclick: () => cancelRun(state, r, onDone) }, icon('close', 14), t('tr.cancel'));
}

/**
 * "Repeat" (#327): the new run, filled with the configuration of run `r` (model, start, mode, metric, hyperparameters or grid lists, augmentation list, dataset version and fold, device), to start as it is or changed.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run to repeat.
 * @returns {HTMLElement} The button.
 */
export function repeatButton(state, r) {
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'again', title: t('tr.repeat_help'), onclick: once(() => repeatRun(state, r, button)) }, t('tr.reproduce'));
  return button;
}

/**
 * "Repeat with N seeds" (#965): the same dialog in the replicas mode, the run's seed first.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run to repeat.
 * @returns {HTMLElement|null} The button; null for a run that is not a finished single run.
 */
export function replicasButton(state, r) {
  if (r.status !== 'done' || r.config_error || r.mode !== 'single') return null;
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'replicas', title: t('tr.replicas_repeat_help'),
    onclick: once(() => repeatRun(state, r, button, { mode: 'replicas', replicas: REPLICAS.preset })) }, tn('tr.replicas_repeat', REPLICAS.preset));
  return button;
}

/**
 * Opens the new run filled with the configuration of a run, with `change` applied on top.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run to repeat.
 * @param {HTMLElement} trigger The button that asked (focus goes back to it).
 * @param {Record<string, *>} [change] What to change in the configuration (the mode, the replicas...).
 */
export async function repeatRun(state, r, trigger, change = {}) {
  let run;
  try { run = await api('GET', `/projects/${state.projectId}/runs/${r.number}`); } catch (err) {
    toastError(err);
    if (err.code === 'run_not_found') await state.load(true);   // deleted elsewhere: the row goes away
    return;
  }
  if (!run.config) { toast(t('tr.config_error'), 'error'); return; }
  await state.openNew(trigger, run.config.dataset, { ...run.config, number: r.number, device: run.device_choice || 'auto', packages: run.packages, ...change });
}

/**
 * Opens the dialog that saves a finished run as a model, optionally with the ONNX export.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The finished run.
 * @param {(() => void)|null} [onSaved] Called after the model was saved.
 */
export function saveModel(state, r, onSaved = null) {
  const spec = state.modelOf(r.model);
  const canOnnx = !!spec && (spec.export_formats || []).includes('onnx');
  const onnx = el('input', { type: 'checkbox', id: 'md-onnx', disabled: !canOnnx });
  const formats = el('fieldset', { class: 'field md-formats' },
    el('legend', null, t('md.formats')),
    el('p', { class: 'md-always' }, icon('check', 14), el('span', null, t('md.format_pt'))),
    el('label', { class: 'ds-check', for: 'md-onnx' }, onnx, el('span', null, t('md.format_onnx'))),
    el('p', { class: 'hint' }, canOnnx ? t('md.format_onnx_help') : t('md.export_none')));
  const note = el('textarea', { id: 'md-note', rows: '2', maxlength: String(MAX_MODEL_NOTE), placeholder: t('md.note_placeholder') });
  const save = el('button', { type: 'submit', class: 'btn primary' }, icon('box', 16), t('md.save'));
  const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'md-save-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-save-t' }, t('md.save_title', { n: r.number })),
      el('p', { class: 'muted' }, t('md.save_help')),
      formats,
      el('div', { class: 'field' }, el('label', { for: 'md-note' }, t('md.note'), el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), note),
      el('div', { class: 'form-actions' }, dialogCancelButton(), save)));
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const m = await api('POST', `/projects/${state.projectId}/models`, { json: { run: r.number, note: note.value } });
      let exportFailed = false;
      if (onnx.checked) {
        try { await api('POST', `/projects/${state.projectId}/models/${m.number}/export`, { json: { format: 'onnx' } }); } catch (err) { exportFailed = true; toastError(err); }
      }
      dlg.close();
      toast(t(onnx.checked && !exportFailed ? 'md.saved_onnx' : 'md.saved', { n: m.number }), 'success', 4000);
      await state.load(true);
      state.ctx.panels.models.count();
      if (onSaved) onSaved();
    } catch (err) {
      toastError(err);
      if (err.code === 'run_not_found') {   // deleted elsewhere: the row goes away
        dlg.close();
        await state.load(true);
        return;
      }
      if (err.code !== 'run_no_weights') { save.disabled = false; return; }
      state.ctx.weightless.add(r.number);  // the weights are gone: the card says so instead of offering the save again
      dlg.close();
      await state.load(true);
    }
  });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg, { dirty: true });
  note.focus();
}

/**
 * Asks, then deletes a run.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {Promise<void>} Resolves when the run was deleted or the person declined.
 */
export async function removeRun(state, r) {
  let ok = false;   // true: deleted; false: canceled; null: failed
  try {
    ok = await confirmDialog({
      title: t('tr.delete_title', { n: r.number }), text: r.model_number ? t('tr.delete_text_saved', { n: r.model_number }) : t('tr.delete_text'), confirmLabel: t('tr.delete'),
      work: () => { discardRun(r.number); return api('DELETE', `/projects/${state.projectId}/runs/${r.number}`, { json: { confirm: true } }); },
    });
  } catch (err) { toastError(err); ok = null; }   // the request failed: read the list again
  if (ok === false) return;
  state.deleting.add(r.number);   // the row says it is being deleted, without its menu, until the list is read again (#1772)
  state.redraw();
  try { await state.load(true); } finally { state.deleting.delete(r.number); }
  state.redraw();
  if (!ok) return;
  toast(t('tr.deleted', { n: r.number }), 'success', 3000);   // the row is already gone from the list
  state.lastText.delete(r.number);
  state.announcer.textContent = t('tr.deleted', { n: r.number });
}

/**
 * "Delete run" in the detail of a paused, canceled or failed run (#4624, as the head of a run card of the CL,
 * run-list.js): a stopped run can be let go from where it is read, with the same question as the row's menu.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The button; null for a run that is active or finished.
 */
export function removeButton(state, r) {
  if (!isStoppedJob(r)) return null;
  return el('button', { type: 'button', class: 'btn small danger-outline', 'data-act': 'delete', onclick: () => removeRun(state, r) }, icon('trash', 14), t('tr.delete'));
}

/**
 * Whether a run of the page was canceled or failed, and was not paused to go on later (as `is_stopped` on the server).
 *
 * @param {any} r The run.
 * @returns {boolean} True for a run the button under the list deletes.
 */
export function isStoppedRun(r) {
  return isStoppedJob(r) && !r.paused;
}

/**
 * Asks with how many runs go, then deletes every canceled and failed run of the project (#4106).
 * Ported from Continuous Learning `web/static/js/components/run-clear.js` (`deleteStoppedButton`).
 *
 * @param {TrainingState} state The panel's state.
 * @returns {Promise<void>} Resolves when the runs were deleted or the person declined.
 */
export async function removeStopped(state) {
  const n = state.info.stopped;
  /** @type {{deleted: number[], left: number[]}} */
  let answer = { deleted: [], left: [] };
  let ok = false;
  try {
    ok = await confirmDialog({
      title: tn('tr.delete_stopped_title', n), text: tn('tr.delete_stopped_text', n), confirmLabel: t('tr.delete_stopped_confirm'),
      work: async () => {
        state.runs.filter(isStoppedRun).forEach((r) => discardRun(r.number));   // an open detail of one of them closes quietly
        answer = await api('DELETE', `/projects/${state.projectId}/runs/stopped`, { json: { confirm: true } });
      },
    });
  } catch (err) { toastError(err); ok = null; }   // the request failed: read the list again
  if (ok === false) return;
  await state.load(true);
  if (!ok) return;
  const deleted = answer.deleted || [];
  const left = answer.left || [];
  const text = tn('tr.deleted_stopped', deleted.length);
  toast(text, 'success', 3000);
  deleted.forEach((number) => state.lastText.delete(number));
  state.announcer.textContent = text;
  if (left.length) toast(tn('tr.delete_stopped_left', left.length), 'warning', 6000);
}

/**
 * Draws, under the list, the button that deletes every canceled and failed run; it is off when there is none.
 *
 * @param {TrainingState} state The panel's state.
 */
export function drawStoppedButton(state) {
  const n = state.info.stopped || 0;
  fill(state.stoppedBox, el('button', {
    type: 'button', class: 'btn small', 'data-act': 'delete-stopped', disabled: !n,
    title: n ? t('tr.delete_stopped_hint') : t('tr.delete_stopped_none'), onclick: once(() => removeStopped(state)),
  }, icon('trash', 14), t('tr.delete_stopped', { n: num(n) })));
}
