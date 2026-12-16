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


/** The line that says where the last job is (empty when there is nothing to say). */
export function statusText(job) {
  if (!job || !job.status) return '';
  if (job.status === 'queued') return t('pre.queued');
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

/** The text of a SAM model in the list: its name, the licence of its weights and their download size. */
export const modelOptionText = (m) => t('bm.model_option', { label: m.label, licence: m.licence, size: num(m.size_mb) });

/** The block, shown in instance segmentation projects only. `page` has `projectId` and `ctx.project`; `hooks.changed` runs
 *  when a job wrote masks. Returns `{ node, load }`. */
export function boxMasksBlock(page, hooks) {
  const fm = { page, hooks };
  fm.readFn = () => read(fm);
  fm.cancelFn = () => cancel(fm);
  fm.loadFn = () => load(fm);

  boxMasksBlockStage1(fm);
  return { node: fm.node, load: fm.loadFn };
}

function boxMasksBlockStage1(fm) {
  fm.projectId = fm.page.projectId;
  fm.node = el('section', { class: 'pre-section', 'aria-labelledby': 'bm-h', hidden: true });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.form = { task: null, model: null, first: 1, frames: null };
  fm.data = null;
  fm.wasActive = false;
  fm.poller = poll(fm.readFn, { every: 2000, node: fm.node });
}

function segmentation(fm) {
  return segModeOf(fm.page.ctx && fm.page.ctx.project) === 'instance';
}
async function read(fm) {
  fm.node.hidden = !segmentation(fm);
  if (fm.node.hidden) return false;
  try {
    fm.data = await api('GET', `/projects/${fm.projectId}/box-masks`);
  } catch (err) { toastError(err); return false; }
  const active = isActiveJob(fm.data.job);
  if (fm.wasActive && !active && fm.data.job.status === 'done') fm.hooks.changed();
  fm.wasActive = active;
  draw(fm);
  return active;
}
function load(fm) {
  return fm.poller.start();
}
/* the weights come down only now, and the first use installs the packages: both are said before it starts */
function confirmStart(fm, model) {
  const install = fm.data.install_needed ? ` ${t('tr.packages_note', { list: (fm.data.missing || []).join(', ') })}` : '';
  return confirmDialog({
    title: t('bm.confirm_title', { model: model.label }),
    text: t('bm.confirm_text', { model: model.label, size: num(model.size_mb), licence: model.licence }) + install,
    confirmLabel: t('bm.start'),
    danger: false,
  });
}
async function start(fm, button) {
  const model = (fm.data.models || []).find((m) => m.key === fm.form.model);
  if (!model || !(await confirmStart(fm, model))) return;
  button.disabled = true;
  try {
    const task = (fm.data.tasks || []).find((x) => x.id === fm.form.task);
    const range = task && task.video ? { video: true, first: fm.form.first, frames: fm.form.frames } : {};
    fm.data.job = await api('POST', `/projects/${fm.projectId}/box-masks`, { json: { task: fm.form.task, model: fm.form.model, ...range } });
    fm.live.textContent = t('bm.started');
    toast(t('bm.started'), 'info', 3500);
  } catch (err) { toastError(err); }
  await load(fm);
}
async function cancel(fm) {
  try { fm.data.job = await api('POST', `/projects/${fm.projectId}/box-masks/cancel`); } catch (err) { toastError(err); }
  await load(fm);
}
function draw(fm) {
  const tasks = fm.data.tasks || [];
  const models = fm.data.models || [];
  if (!tasks.some((x) => x.id === fm.form.task)) fm.form.task = ((tasks.find((x) => x.boxes > 0)) || tasks[0] || {}).id ?? null;
  if (!models.some((m) => m.key === fm.form.model)) fm.form.model = fm.data.default_model || ((models[0] || {}).key ?? null);
  const task = tasks.find((x) => x.id === fm.form.task);
  const boxes = task ? task.boxes : 0;
  if (fm.form.frames === null) fm.form.frames = fm.data.video_frames || 300;
  const active = isActiveJob(fm.data.job);
  const taskSel = el('select', { id: 'bm-task', class: 'tr-select', disabled: active, onchange: (e) => { fm.form.task = Number(e.target.value); draw(fm); } },
    ...tasks.map((x) => el('option', { value: String(x.id), selected: x.id === fm.form.task }, `${x.name} · ${tn('bm.task_boxes', x.boxes)}`)));
  const modelSel = el('select', { id: 'bm-model', class: 'tr-select', disabled: active, onchange: (e) => { fm.form.model = e.target.value; } },
    ...models.map((m) => el('option', { value: m.key, selected: m.key === fm.form.model }, modelOptionText(m))));
  /* an optional help of the review, outlined: the tab's primary action stays the pre-annotation (#336) */
  const go = el('button', { type: 'button', class: 'btn', id: 'bm-start', disabled: active || !boxes, 'aria-describedby': !boxes && !active ? 'bm-none' : null, onclick: (e) => start(fm, e.currentTarget) }, t('bm.start'));
  const status = statusText(fm.data.job);
  fill(fm.node,
    el('h3', { id: 'bm-h' }, t('bm.title')),
    el('p', { class: 'muted' }, t('bm.intro')),
    el('div', { class: 'pre-form' },
      el('div', { class: 'field' }, el('label', { for: 'bm-task' }, t('pre.task')), taskSel),
      el('div', { class: 'field' }, el('label', { for: 'bm-model' }, t('pre.model')), modelSel),
      ...(task && task.video ? videoFields(fm, task, active) : [])),
    task && task.video ? el('p', { class: 'hint', id: 'bm-video-hint' }, t('bm.video_hint')) : null,
    el('div', { class: 'pre-actions' }, go,
      active ? el('button', { type: 'button', class: 'btn small danger-outline', onclick: fm.cancelFn }, t('jobs.stop')) : null,
      !boxes && !active ? el('p', { class: 'hint', id: 'bm-none' }, t('bm.none')) : null),
    status ? el('p', { class: active ? 'muted' : 'hint', role: 'status' }, status) : null,
    fm.live);
}
/* the range of a video: its first frame and how many frames SAM follows the objects through */
function videoFields(fm, task, active) {
  const number = (id, key, max) => el('input', {
    type: 'number', id, inputmode: 'numeric', min: '1', max: String(max), step: '1', value: String(fm.form[key]),
    disabled: active, 'aria-describedby': 'bm-video-hint',
    onchange: (e) => { fm.form[key] = Math.min(Math.max(Math.round(Number(e.target.value)) || 1, 1), max); e.target.value = String(fm.form[key]); },
  });
  return [
    el('div', { class: 'field' }, el('label', { for: 'bm-first' }, t('bm.first_frame')), number('bm-first', 'first', Math.max(task.frames, 1))),
    el('div', { class: 'field' }, el('label', { for: 'bm-frames' }, t('bm.frames')), number('bm-frames', 'frames', fm.data.max_frames || 20000)),
  ];
}
