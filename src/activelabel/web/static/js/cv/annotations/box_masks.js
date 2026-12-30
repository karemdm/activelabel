// @ts-check
/* Masks from boxes (#626), under the pre-annotation of an instance segmentation project (a semantic one paints
 * regions by class and has no boxes to start from, #986): SAM 2.1 draws the outline of every
 * box that has none yet (drawn by a person or suggested by a model); the outlines are suggestions to review like
 * any pre-annotation. In a Task made from a video, SAM 2.1 follows the boxes of the key frames through the next
 * frames of a range instead. */
import { segModeOf } from '../common/seg_mode.js';
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';


/**
 * The line that says where the last job is (empty when there is nothing to say).
 * @param {*} job The last job as the server reports it (status, phase, counts, result), or null.
 * @returns {string} The sentence to show.
 */
export function statusText(job) {
  if (!job || !job.status) return '';
  if (job.status === 'queued') return queuedText(job);
  if (job.status === 'running') {
    if (job.message && job.message.startsWith('train_env_install:')) return t('md.installing', { pkg: job.message.split(':')[1] });
    if (job.phase === 'masks' && job.total) return job.video ? t('bm.running_video', { done: num(job.done || 0), total: num(job.total) }) : tn('bm.running', job.total, { done: num(job.done || 0) });
    return job.phase === 'saving' ? t('bm.saving') : t('bm.preparing');
  }
  if (job.status === 'failed') return job.error === 'interrupted' ? t('bm.interrupted') : t('bm.failed', { error: job.error || '' });
  if (job.status === 'cancelled') return t('bm.cancelled');
  const r = job.result || {};
  const left = (r.empty || 0) + (r.changed || 0);
  return [tn(job.video ? 'bm.done_video' : 'bm.done', r.objects || 0, { images: num(r.images || 0) }), left ? tn('bm.left', left) : '',
    r.kept ? tn('bm.kept', r.kept) : '', r.unreadable ? tn('bm.unreadable', r.unreadable) : '']
    .filter(Boolean).join(' ');
}

/**
 * The text of a SAM model in the list: its name, the license of its weights and their download size.
 * @param {{label: string, licence: string, size_mb: number}} m The model as the server lists it.
 * @returns {string} The text of the option.
 */
export const modelOptionText = (m) => t('bm.model_option', { label: m.label, licence: m.licence, size: num(m.size_mb) });

/**
 * The state of the Masks from boxes block.
 * @typedef {object} BoxMasksState
 * @property {{projectId: number, ctx?: {project?: object}}} page The project page: its id and its context.
 * @property {{changed: () => void}} hooks `changed` runs when a job wrote masks.
 * @property {number} projectId The project.
 * @property {HTMLElement} node The section of the block.
 * @property {HTMLElement} live The polite live region that says a job started.
 * @property {{task: number|null, model: string|null, first: number, frames: number|null}} form The choices of the form.
 * @property {*} data The last answer of the server (tasks, models, job, ...); null before the first read.
 * @property {boolean} wasActive Whether the job was going at the previous read.
 * @property {boolean} waiting Whether the project was not read yet at the last read (it is asked again soon).
 * @property {ReturnType<typeof poll>|null} poller Reads the state while a job goes.
 */

/**
 * The block, shown in instance segmentation projects only.
 * @param {{projectId: number, ctx?: {project?: object}}} page The project page: its id and its context.
 * @param {{changed: () => void}} hooks `changed` runs when a job wrote masks.
 * @returns {{node: HTMLElement, load: () => Promise<void>}} The section and the function that reads the state.
 */
export function boxMasksBlock(page, hooks) {
  const node = el('section', { class: 'pre-section', 'aria-labelledby': 'bm-h', hidden: true });
  /** @type {BoxMasksState} */
  const block = {
    page, hooks, projectId: page.projectId, node,
    live: el('p', { class: 'sr-only', 'aria-live': 'polite' }),
    form: { task: null, model: null, first: 1, frames: null },
    data: null,
    wasActive: false,
    waiting: false,
    poller: null,
  };
  block.poller = poll(() => read(block), { every: () => (block.waiting ? 300 : 2000), node });
  return { node, load: () => load(block) };
}

/** @param {BoxMasksState} block */
function segmentation(block) {
  return segModeOf(block.page.ctx && block.page.ctx.project) === 'instance';
}
/** @param {BoxMasksState} block */
async function read(block) {
  block.waiting = !block.page.ctx || !block.page.ctx.project;   // opened by its address: the project is still being read, ask again soon
  if (block.waiting) return true;
  block.node.hidden = !segmentation(block);
  if (block.node.hidden) return false;
  try {
    block.data = await api('GET', `/projects/${block.projectId}/box-masks`);
  } catch (err) { toastError(err); return false; }
  const active = isActiveJob(block.data.job);
  if (block.wasActive && !active && block.data.job.status === 'done') block.hooks.changed();
  block.wasActive = active;
  draw(block);
  return active;
}
/** @param {BoxMasksState} block */
function load(block) {
  return block.poller.start();
}
/**
 * the weights come down only now, and the first use installs the packages: both are said before it starts
 * @param {BoxMasksState} block
 * @param {{label: string, size_mb: number, licence: string}} model The chosen SAM model.
 * @returns {Promise<boolean>} True when the person confirms.
 */
function confirmStart(block, model) {
  const install = block.data.install_needed ? ` ${t('tr.packages_note', { list: (block.data.missing || []).join(', ') })}` : '';
  return confirmDialog({
    title: t('bm.confirm_title', { model: model.label }),
    text: t('bm.confirm_text', { model: model.label, size: num(model.size_mb), licence: model.licence }) + install,
    confirmLabel: t('bm.start'),
    danger: false,
  });
}
/**
 * Starts a job with the chosen task and model, after the confirmation.
 * @param {BoxMasksState} block
 * @param {HTMLButtonElement} button The start button, disabled while the job is asked for.
 * @returns {Promise<void>}
 */
async function start(block, button) {
  const model = (block.data.models || []).find((m) => m.key === block.form.model);
  if (!model || !(await confirmStart(block, model))) return;
  button.disabled = true;
  try {
    const task = (block.data.tasks || []).find((x) => x.id === block.form.task);
    const range = task && task.video ? { video: true, first: block.form.first, frames: block.form.frames } : {};
    block.data.job = await api('POST', `/projects/${block.projectId}/box-masks`, { json: { task: block.form.task, model: block.form.model, ...range } });
    block.live.textContent = t('bm.started');
    toast(t('bm.started'), 'info', 3500);
  } catch (err) { toastError(err); }
  await load(block);
}
/** @param {BoxMasksState} block */
async function cancel(block) {
  try { await cancelById(block.data.job && block.data.job.job); } catch (err) { toastError(err); }
  await load(block);
}
/** @param {BoxMasksState} block */
function draw(block) {
  const tasks = block.data.tasks || [];
  const models = block.data.models || [];
  if (!tasks.some((x) => x.id === block.form.task)) block.form.task = ((tasks.find((x) => x.boxes > 0)) || tasks[0] || {}).id ?? null;
  if (!models.some((m) => m.key === block.form.model)) block.form.model = block.data.default_model || ((models[0] || {}).key ?? null);
  const task = tasks.find((x) => x.id === block.form.task);
  const boxes = task ? task.boxes : 0;
  if (block.form.frames === null) block.form.frames = block.data.video_frames || 300;
  const active = isActiveJob(block.data.job);
  const taskSel = el('select', { id: 'bm-task', class: 'tr-select', disabled: active, onchange: (e) => { block.form.task = Number(e.target.value); draw(block); } },
    ...tasks.map((x) => el('option', { value: String(x.id), selected: x.id === block.form.task }, `${x.name} · ${tn('bm.task_boxes', x.boxes)}`)));
  const modelSel = el('select', { id: 'bm-model', class: 'tr-select', disabled: active, onchange: (e) => { block.form.model = e.target.value; } },
    ...models.map((m) => el('option', { value: m.key, selected: m.key === block.form.model }, modelOptionText(m))));
  /* an optional help of the review, outlined: the tab's primary action stays the pre-annotation (#336) */
  const go = el('button', { type: 'button', class: 'btn', id: 'bm-start', disabled: active || !boxes, 'aria-describedby': !boxes && !active ? 'bm-none' : null, onclick: (e) => start(block, e.currentTarget) }, t('bm.start'));
  const status = statusText(block.data.job);
  fill(block.node,
    el('h3', { id: 'bm-h' }, t('bm.title')),
    el('p', { class: 'muted' }, t('bm.intro')),
    el('div', { class: 'pre-form' },
      el('div', { class: 'field' }, el('label', { for: 'bm-task' }, t('pre.task')), taskSel),
      el('div', { class: 'field' }, el('label', { for: 'bm-model' }, t('pre.model')), modelSel),
      ...(task && task.video ? videoFields(block, task, active) : [])),
    task && task.video ? el('p', { class: 'hint', id: 'bm-video-hint' }, t('bm.video_hint')) : null,
    el('div', { class: 'pre-actions' }, go,
      active ? el('button', { type: 'button', class: 'btn small danger-outline', onclick: () => cancel(block) }, t('queue.cancel')) : null,
      !boxes && !active ? el('p', { class: 'hint', id: 'bm-none' }, t('bm.none')) : null),
    status ? el('p', { class: active ? 'muted' : 'hint', role: 'status' }, status) : null,
    block.live);
}
/**
 * the range of a video: its first frame and how many frames SAM follows the objects through
 * @param {BoxMasksState} block
 * @param {{frames: number}} task The video task.
 * @param {boolean} active Whether a job goes (the fields are disabled).
 * @returns {HTMLElement[]} The two fields.
 */
function videoFields(block, task, active) {
  const number = (id, key, max) => el('input', {
    type: 'number', id, inputmode: 'numeric', min: '1', max: String(max), step: '1', value: String(block.form[key]),
    disabled: active, 'aria-describedby': 'bm-video-hint',
    onchange: (e) => { block.form[key] = Math.min(Math.max(Math.round(Number(e.target.value)) || 1, 1), max); e.target.value = String(block.form[key]); },
  });
  return [
    el('div', { class: 'field' }, el('label', { for: 'bm-first' }, t('bm.first_frame')), number('bm-first', 'first', Math.max(task.frames, 1))),
    el('div', { class: 'field' }, el('label', { for: 'bm-frames' }, t('bm.frames')), number('bm-frames', 'frames', block.data.max_frames || 20000)),
  ];
}
