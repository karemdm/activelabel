// @ts-check
/* Models: predict a batch of images with a saved model and download a CSV (#970). The images (files or .zip
 * archives) are sent to the server but never added to the project; the prediction runs on the queue with the same
 * settings as the pre-annotation, and the uploaded images are deleted when it ends. A batch canceled or cut by closing the
 * app keeps its images and the rows already made: Retomar goes on with the images left (#3437). One batch at a time per project. */
import { api, jobFailure } from '../../shell/api.js';
import { filePicker } from '../../shell/file_picker.js';
import { openModal } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { resumeButton } from '../../shell/resume_button.js';
import { num, t, tn } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { cancelById } from '../../shell/job_cancel.js';
import { isStoppedJob } from '../../shell/job_status.js';
import { queuedText } from '../../shell/queued.js';

/** Files sent per request (the server takes them in chunks). */
export const CHUNK = 20;
/** Kinds whose objects are kept above a confidence the person chooses. */
export const OBJECT_KINDS = ['detection', 'instance', 'keypoints', 'obb'];

/**
 * The line that says where the batch is.
 * @param {object|null} s The state the server answered.
 * @returns {string} The text (empty when there is nothing to say).
 */
export function statusText(s) {
  if (!s || !s.status) return s && s.waiting ? tn('bp.waiting', s.waiting, { n: num(s.waiting) }) : '';
  if (s.status === 'queued') return queuedText(s);
  if (s.status === 'running') {
    if (s.message && s.message.startsWith('train_env_install:')) return t('md.installing', { pkg: s.message.split(':')[1] });
    return t('bp.running', { done: num(s.done || 0), total: num(s.total || s.images || 0) });
  }
  if (s.status === 'failed' && s.error !== 'interrupted') return t('bp.failed', { error: jobFailure(s) || '' });
  if (isStoppedJob(s)) {
    if (s.status === 'cancelled') return t(s.left ? 'bp.cancelled_kept' : 'bp.cancelled');
    return t(s.left ? 'bp.interrupted_kept' : 'bp.interrupted');
  }
  return [tn('bp.done', s.images || 0, { n: num(s.images || 0), rows: num(s.rows || 0) }), s.unreadable ? tn('bp.unreadable', s.unreadable, { n: num(s.unreadable) }) : '']
    .filter(Boolean).join(' ');
}

/**
 * The files of a list, in chunks of `size`.
 * @param {Array<File>} files The chosen files.
 * @param {number} size Files per chunk.
 * @returns {Array<Array<File>>} The chunks.
 */
export function chunks(files, size = CHUNK) {
  const out = [];
  for (let i = 0; i < files.length; i += size) out.push(files.slice(i, i + size));
  return out;
}

/**
 * Open the dialog of a model.
 * @param {object} args What the dialog needs.
 * @param {number} args.projectId The project.
 * @param {object} args.model The saved model (its `suggested_threshold`, when it has one, is what an empty confidence uses).
 * @param {HTMLElement} [args.trigger] The button that opened the dialog (focused again when it closes).
 * @returns {object} The state of the dialog (for the tests).
 */
export function openBatchPredict({ projectId, model, trigger }) {
  const bx = { projectId, model, trigger, state: null, sending: false, error: '', rejected: [] };
  bx.path = `/projects/${projectId}/batch-predict`;
  bx.picker = filePicker({ id: 'bp-files', multiple: true, accept: 'image/*,.zip' });
  bx.file = bx.picker.input;
  const suggested = Number(model.suggested_threshold);   // what the field leaves empty uses: the field says which value that is
  bx.confidence = el('input', { type: 'number', id: 'bp-confidence', min: '0.01', max: '1', step: '0.01',
    placeholder: Number.isFinite(suggested) && model.suggested_threshold != null ? t('bp.confidence_suggested', { value: num(Math.round(suggested * 1000) / 1000) }) : t('bp.confidence_auto') });
  bx.status = el('p', { class: 'hint', role: 'status', 'data-testid': 'bp-status' });
  bx.actions = el('div', { class: 'form-actions' });
  bx.dlg = el('dialog', { class: 'dialog bp-dialog', 'aria-labelledby': 'bp-t', 'data-testid': 'bp-dialog' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'bp-t' }, t('bp.title', { n: model.number })),
      el('p', { class: 'muted' }, t('bp.help')),
      el('div', { class: 'field' }, el('label', { for: 'bp-files' }, t('bp.files')), bx.picker.node),
      OBJECT_KINDS.includes(model.task_kind)
        ? el('div', { class: 'field' }, el('label', { for: 'bp-confidence' }, t('bp.confidence'), el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), bx.confidence)
        : null,
      bx.status, bx.actions));
  bx.poller = poll(() => read(bx), { every: 2000, node: bx.dlg });
  bx.dlg.addEventListener('close', () => close(bx));
  document.body.appendChild(bx.dlg);
  openModal(bx.dlg);
  draw(bx);
  bx.poller.start();
  return bx;
}

/**
 * Read the state from the server and draw it; the polling stops when nothing runs.
 * @param {object} bx The state of the dialog.
 * @returns {Promise<void>} Resolves when drawn.
 */
export async function read(bx) {
  bx.state = await api('GET', bx.path);
  draw(bx);
  if (!isActiveJob(bx.state)) bx.poller.stop();
}

/**
 * Send the chosen files in chunks, then queue the prediction.
 * @param {object} bx The state of the dialog.
 * @returns {Promise<void>} Resolves when queued (or when it failed, with the error shown).
 */
export async function send(bx) {
  const files = [...(bx.file.files || [])];
  if (!files.length) { bx.error = t('bp.need_files'); draw(bx); return; }
  bx.sending = true;
  bx.error = '';
  bx.rejected = [];
  draw(bx);
  try {
    if (bx.state && bx.state.left) bx.state = await api('DELETE', bx.path);   // new images replace those a stopped batch kept
    for (const part of chunks(files)) {
      const form = new FormData();
      for (const f of part) form.append('files', f, f.name);
      const answer = await api('POST', `${bx.path}/files`, { body: form });
      bx.rejected.push(...(answer.rejected || []));
      bx.state = { ...(bx.state || {}), waiting: answer.files };  // deleted on close if the start fails
    }
    const confidence = parseFloat(String(bx.confidence.value).replace(',', '.'));
    const body = { model: bx.model.number, ...(Number.isFinite(confidence) ? { confidence } : {}) };
    bx.state = await api('POST', bx.path, { json: body });
    bx.picker.reset();
  } catch (err) {
    bx.error = String((err && err.message) || '');
  }
  bx.sending = false;
  draw(bx);
  if (isActiveJob(bx.state)) bx.poller.start(2000);
}

/**
 * Whether the batch shown is a stopped one of this model that can go on with the images it did not reach.
 * @param {object} bx The state of the dialog.
 * @returns {boolean} True when Retomar is offered.
 */
export function resumable(bx) {
  const s = bx.state;
  return !!(s && s.left && !isActiveJob(s) && s.model === bx.model.number);
}

/**
 * Go on with the stopped batch: only the images it did not reach are predicted (#3437).
 * @param {object} bx The state of the dialog.
 * @returns {Promise<void>} Resolves when queued (or when it failed, with the error shown).
 */
export async function resume(bx) {
  bx.error = '';
  try {
    bx.state = await api('POST', `${bx.path}/resume`);
  } catch (err) {
    bx.error = String((err && err.message) || '');
  }
  draw(bx);
  if (isActiveJob(bx.state)) bx.poller.start(2000);
}

/**
 * Cancel the batch.
 * @param {object} bx The state of the dialog.
 * @returns {Promise<void>} Resolves when drawn.
 */
export async function cancel(bx) {
  await cancelById(bx.state && bx.state.job);
  bx.state = await api('GET', bx.path);
  draw(bx);
}

/**
 * Delete the last result (and images waiting).
 * @param {object} bx The state of the dialog.
 * @returns {Promise<void>} Resolves when drawn.
 */
export async function discard(bx) {
  bx.state = await api('DELETE', bx.path);
  draw(bx);
}

/**
 * The dialog closes: the polling stops, and images sent but never started are deleted.
 * @param {object} bx The state of the dialog.
 */
export function close(bx) {
  bx.poller.stop();
  if (bx.state && bx.state.waiting && !bx.state.left && !isActiveJob(bx.state)) api('DELETE', bx.path).catch(() => {});   // a stopped batch keeps them for Retomar
  bx.dlg.remove();
  if (bx.trigger) bx.trigger.focus();
}

/**
 * Draw the status line and the buttons of what can be done now.
 * @param {object} bx The state of the dialog.
 */
export function draw(bx) {
  const s = bx.state;
  const active = isActiveJob(s);
  const rejected = bx.rejected.length ? tn('bp.rejected', bx.rejected.length, { n: num(bx.rejected.length), list: bx.rejected.slice(0, 5).join(', ') }) : '';
  bx.status.textContent = [bx.sending ? t('bp.sending') : statusText(s), rejected, bx.error].filter(Boolean).join(' ');
  bx.status.classList.toggle('warn', !!bx.error);
  bx.picker.setDisabled(active || bx.sending);
  const otherModel = active && s && s.model !== bx.model.number ? t('bp.other_model', { n: s.model }) : '';
  fill(bx.actions,
    otherModel ? el('span', { class: 'muted' }, otherModel) : null,
    s && s.result && !active ? el('a', { class: 'btn', href: `/api${bx.path}/csv`, download: '', 'data-act': 'csv' }, icon('download', 14), t('bp.download')) : null,
    s && (s.result || s.left) && !active ? el('button', { type: 'button', class: 'btn', 'data-act': 'discard', onclick: () => discard(bx) }, t(s.left && !s.result ? 'bp.discard_kept' : 'bp.discard')) : null,
    active ? el('button', { type: 'button', class: 'btn', 'data-act': 'cancel', onclick: () => cancel(bx) }, t('bp.cancel')) : null,
    el('button', { type: 'button', class: 'btn', onclick: () => bx.dlg.close() }, t('common.close')),
    active ? null : el('button', { type: 'button', class: resumable(bx) ? 'btn' : 'btn primary', 'data-act': 'start', disabled: bx.sending, onclick: () => send(bx) }, t('bp.start')),
    resumable(bx) ? resumeButton(tn('bp.resume', s.left, { n: num(s.left) }), { 'data-act': 'resume', disabled: bx.sending, onclick: () => resume(bx) }) : null);
}
