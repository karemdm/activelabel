// @ts-check
/* The Video tab of the New task dialog: upload a video, choose the frames to take (start, end, every n frames or
 * seconds) and follow the job that makes the task. "Skip nearly equal frames" (on by default, as in Continuous
 * Learning) has the job leave out a frame that looks like the one taken before it; only reading every frame tells how
 * many, so the plan counts them all and the end of the job says how many were skipped. */
import { fmtClock, parseFrame } from './video_time.js';
import { dropEntries } from './upload_report.js';
import { jobMessage } from '../../integrations/tools.js';
import { api, errorMessage } from '../../shell/api.js';
import { once } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { fullName } from '../../shell/explained.js';
import { nf1, num, t, tn, tr } from '../../shell/i18n.js';
import { poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { dropZone, progressBar } from '../../shell/widgets.js';
import { isActiveJob } from '../../shell/job_status.js';

/** @typedef {import('./new_task.js').NewTaskDialog} NewTaskDialog */

/** Failed polls in a row before the person is told and can leave. */
export const POLL_LOST = 3;
const VIDEO_EXT = /\.(mp4|avi|mov|mkv|webm|m4v)$/i;

/** Builds the Video tab of the dialog: the video, the frames to take and the progress of the task.
 *  @param {NewTaskDialog} dialog */
export function buildVideoForm(dialog) {
  dialog.vid = { busy: false, xhr: null, video: null, taskMade: false, plan: null, seq: 0, timer: null, unit: 'frames', jobId: null, pollFails: 0 };
  dialog.vFile = el('input', { type: 'file', class: 'sr-only', id: 'video-input', 'aria-label': t('video.choose'), accept: '.mp4,.avi,.mov,.mkv,.webm,.m4v,video/*', tabindex: '-1' });
  dialog.vDrop = dropZone({ id: 'video-dropzone', iconName: 'video', title: t('video.drop_title'), help: t('video.drop_help') },
    dropEntries((entries) => pickVideo(dialog, entries.length ? entries[0].file : null)),
    el('button', { type: 'button', class: 'btn', onclick: () => dialog.vFile.click() }, t('video.choose')));
  dialog.vSaved = el('div', { class: 'video-saved', hidden: true });   // the videos already in the project that no task was made from (#3585)
  dialog.vUp = el('div', { class: 'upload-progress', hidden: true });
  dialog.vSel = el('div', { class: 'video-sel', hidden: true });
  dialog.vRun = el('div', { class: 'video-run', hidden: true, 'aria-live': 'polite' });
  add(dialog.videoBox, dialog.vFile, dialog.vDrop, dialog.vSaved, dialog.vUp, dialog.vSel, dialog.vRun);
  dialog.vFile.addEventListener('change', () => { pickVideo(dialog, dialog.vFile.files[0] || null); dialog.vFile.value = ''; });
  dialog.vStart = el('input', { type: 'text', id: 'video-start', autocomplete: 'off', inputmode: 'text', 'aria-describedby': 'video-start-alt' });
  dialog.vStop = el('input', { type: 'text', id: 'video-stop', autocomplete: 'off', inputmode: 'text', 'aria-describedby': 'video-stop-alt' });
  dialog.vEvery = el('input', { type: 'number', id: 'video-every', min: '0', step: 'any', inputmode: 'decimal', value: '1' });
  dialog.vStartAlt = el('span', { class: 'muted alt', id: 'video-start-alt' });
  dialog.vStopAlt = el('span', { class: 'muted alt', id: 'video-stop-alt' });
  dialog.unitBtns = {};
  dialog.unitSwitch = el('div', { class: 'tabs', role: 'group', 'aria-label': t('video.every') },
    ...['frames', 'seconds'].map((u) => (dialog.unitBtns[u] = el('button', { type: 'button', class: `tab${u === 'frames' ? ' active' : ''}`, 'aria-pressed': u === 'frames' ? 'true' : 'false', onclick: () => setUnit(dialog, u) }, t(`video.unit_${u}`)))));
  dialog.vInfo = el('p', { class: 'video-info muted' });
  dialog.vSummary = el('p', { class: 'video-summary', 'aria-live': 'polite' });
  dialog.vStrip = el('ul', { class: 'plain video-strip' });
  dialog.vSimilar = el('input', { type: 'checkbox', id: 'video-similar', checked: true, 'aria-describedby': 'video-similar-hint' });
  dialog.vSimilarHint = el('p', { class: 'muted video-similar-hint', id: 'video-similar-hint' }, t('video.skip_similar_hint'));
  dialog.vSimilar.addEventListener('change', () => { dialog.vSimilarHint.hidden = !dialog.vSimilar.checked; });
  dialog.vAnother = el('button', { type: 'button', class: 'btn', onclick: () => discardVideo(dialog) }, t('video.change'));
  add(dialog.vSel,
    dialog.vInfo,
    el('div', { class: 'new-task-fields' },
      el('div', { class: 'field' }, el('label', { for: 'video-start' }, t('video.start')), dialog.vStart, dialog.vStartAlt),
      el('div', { class: 'field' }, el('label', { for: 'video-stop' }, t('video.end')), dialog.vStop, dialog.vStopAlt)),
    el('div', { class: 'field video-every' },
      el('label', { for: 'video-every' }, t('video.every')),
      el('div', { class: 'video-every-row' }, dialog.vEvery, dialog.unitSwitch)),
    dialog.vSummary, dialog.vStrip,
    el('div', { class: 'field' }, el('label', { class: 'check', for: 'video-similar' }, dialog.vSimilar, t('video.skip_similar')), dialog.vSimilarHint),
    el('div', { class: 'drop-actions' }, dialog.vAnother));
  const fields = [dialog.vStart, dialog.vStop, dialog.vEvery];
  /* a change can fix another field too (a new Start fixes an End that was "before Start"): the plan marks again what is still wrong */
  for (const i of fields) i.addEventListener('input', () => { fields.forEach((f) => f.removeAttribute('aria-invalid')); schedulePlan(dialog); });
  dialog.poller = poll(() => readJob(dialog), { every: 1500, tries: Infinity, onError: () => pollLost(dialog) });
}
/**
 * Switches the unit of the Start, End and Every fields between frames and seconds, converting what is typed.
 * @param {NewTaskDialog} dialog
 * @param {string} u The unit: `frames` or `seconds`.
 */
function setUnit(dialog, u) {
  dialog.vid.unit = u;
  for (const k of Object.keys(dialog.unitBtns)) {
    dialog.unitBtns[k].classList.toggle('active', k === u);
    dialog.unitBtns[k].setAttribute('aria-pressed', k === u ? 'true' : 'false');
  }
  const v = dialog.vid.video;
  if (v && v.fps) {
    const cur = Number(dialog.vEvery.value);
    if (cur > 0) dialog.vEvery.value = String(u === 'seconds' ? Math.round((cur / v.fps) * 100) / 100 : Math.max(1, Math.round(cur * v.fps)));
  }
  schedulePlan(dialog);
}
/**
 * The last frame of the video as the person reads it: its number and its time (`119 (00:05.9)`).
 * @param {{frames: number, fps: number}} v The video.
 * @returns {string} The text.
 */
function lastFrameText(v) {
  const sec = (v.frames - 1) / v.fps;
  return `${num(v.frames - 1)} (${fmtClock(Math.floor(sec))}.${Math.floor((sec % 1) * 10)})`;
}
/** What is wrong in the form: the fields and one sentence for each (which field and the limit, #1685).
 *  @param {NewTaskDialog} dialog
 *  @returns {{bad: HTMLInputElement[], why: string[]}} The fields to mark and the sentences, empty when the form is valid. */
export function formProblems(dialog) {
  const v = dialog.vid.video;
  const start = parseFrame(dialog.vStart.value, v.fps);
  const stop = parseFrame(dialog.vStop.value, v.fps);
  const every = Number(dialog.vEvery.value);
  const last = lastFrameText(v);
  const bad = [];
  const why = [];
  if (start == null || start >= v.frames) { bad.push(dialog.vStart); why.push(t('video.invalid_start', { last })); }
  if (stop == null || stop >= v.frames) { bad.push(dialog.vStop); why.push(t('video.invalid_end', { last })); }
  else if (start != null && stop < start) { bad.push(dialog.vStop); why.push(t('video.invalid_order')); }
  if (!(every > 0) || (dialog.vid.unit === 'frames' && !Number.isInteger(every))) {
    bad.push(dialog.vEvery);
    why.push(t(dialog.vid.unit === 'frames' ? 'video.invalid_step_frames' : 'video.invalid_step_seconds'));
  }
  return { bad, why };
}
/**
 * Reads the form; returns the request body for the plan/create calls, or null when invalid.
 * @param {NewTaskDialog} dialog
 * @param {boolean} mark Whether to mark the invalid fields (`aria-invalid`).
 * @returns {Record<string, number|null>|null} The request body (`start`, `stop` and `step` or `every_seconds`), or null.
 */
function selection(dialog, mark) {
  const v = dialog.vid.video;
  if (!v) return null;
  const { bad } = formProblems(dialog);
  if (mark) bad.forEach((i) => i.setAttribute('aria-invalid', 'true'));
  if (bad.length) return null;
  const start = parseFrame(dialog.vStart.value, v.fps);
  const stop = parseFrame(dialog.vStop.value, v.fps);
  const every = Number(dialog.vEvery.value);
  return dialog.vid.unit === 'seconds' ? { start, stop, every_seconds: every } : { start, stop, step: every };
}
/** @param {NewTaskDialog} dialog */
function updateAlt(dialog) {
  const v = dialog.vid.video;
  const alt = (input, out) => {
    const f = parseFrame(input.value, v.fps);
    const isTime = /:/.test(input.value);
    out.textContent = f == null ? '' : isTime ? t('video.as_frame', { n: num(f) }) : t('video.as_time', { time: fmtClock(f / v.fps) });
  };
  alt(dialog.vStart, dialog.vStartAlt);
  alt(dialog.vStop, dialog.vStopAlt);
}
/** @param {NewTaskDialog} dialog */
function schedulePlan(dialog) {
  if (!dialog.vid.video) return;
  updateAlt(dialog);
  clearTimeout(dialog.vid.timer);
  dialog.vid.plan = null;
  dialog.syncCreate();
  dialog.vid.timer = setTimeout(() => runPlan(dialog), 300);
}
/** @param {NewTaskDialog} dialog */
async function runPlan(dialog) {
  const body = selection(dialog, true);
  const my = ++dialog.vid.seq;
  if (!body) { dialog.vSummary.textContent = dialog.vid.video ? formProblems(dialog).why.join(' ') : t('video.invalid'); fill(dialog.vStrip); return; }
  try {
    const p = await api('POST', `/projects/${dialog.projectId}/videos/${dialog.vid.video.id}/plan`, { json: body });
    if (my !== dialog.vid.seq || !dialog.vid.video) return;
    dialog.vid.plan = p;
    dialog.syncCreate();
    const stepText = dialog.vid.unit === 'seconds'
      ? tn('video.every_seconds_text', Number(p.step), { s: num(Number(dialog.vEvery.value)) })
      : tn('video.every_frames_text', p.step);
    dialog.vSummary.textContent = p.frames > 0 ? tn('video.summary', p.frames, { step: stepText }) : t('video.invalid');
    drawStrip(dialog, p);
  } catch (err) {
    if (my !== dialog.vid.seq) return;
    dialog.vSummary.textContent = err.message;
    fill(dialog.vStrip);
  }
}
/**
 * The text under a thumbnail of the strip: the frame number and its time, so two frames close in time never read the
 * same (as the strip of Continuous Learning, #4505).
 * @param {number} idx The number of the frame in the video.
 * @param {number} fps The frames per second of the video.
 * @returns {string} "frame 20 · 00:02".
 */
export function stripLabel(idx, fps) {
  return `${t('video.as_frame', { n: num(idx) })} · ${fmtClock(idx / fps)}`;
}
/**
 * Draws a preview of the frames the plan takes.
 * @param {NewTaskDialog} dialog
 * @param {{first: number, step: number, frames: number}} p The plan the server answered.
 */
function drawStrip(dialog, p) {
  const v = dialog.vid.video;
  const k = Math.min(8, p.frames);
  const items = [];
  for (let j = 0; j < k; j++) {
    const idx = k === 1 ? p.first : p.first + p.step * Math.round((j * (p.frames - 1)) / (k - 1));
    items.push(el('li', null,
      el('img', { src: `/api/projects/${dialog.projectId}/videos/${v.id}/frame?n=${idx}&w=160`, alt: t('video.frame_alt', { n: num(idx) }), loading: 'lazy' }),
      el('span', { class: 'muted' }, stripLabel(idx, v.fps))));
  }
  fill(dialog.vStrip, ...items);
}
/**
 * Puts in the name field the name the task will get when it is left empty: the one of the video (the server names a
 * task made from a video after it) once a video is chosen, "Task N" otherwise (#3699).
 * @param {NewTaskDialog} dialog
 */
export function showNamePlaceholder(dialog) {
  const video = dialog.mode === 'video' && dialog.vid.video ? String(dialog.vid.video.name || '').replace(/\.[^./\\]+$/, '') : '';
  dialog.nameInput.placeholder = video || dialog.defaultName || '';
}
/**
 * Shows the form of a video that was uploaded.
 * @param {NewTaskDialog} dialog
 * @param {Record<string, any>} v The video the server answered (`id`, `duration`, `fps`, `width`, `height`, `frames`).
 * @param {boolean} [kept] True for a video that was in the project already: leaving it does not delete it.
 */
function showVideo(dialog, v, kept = false) {
  dialog.vid.video = v;
  showNamePlaceholder(dialog);
  dialog.vid.kept = kept;
  dialog.vSaved.hidden = true;
  dialog.vid.taskMade = false;
  dialog.vDrop.hidden = true;
  dialog.vUp.hidden = true;
  dialog.vSel.hidden = false;
  dialog.vInfo.textContent = [fmtClock(v.duration), t('video.fps_n', { n: nf1.format(v.fps) }), `${v.width}×${v.height}`, tn('video.frames_n', v.frames)].join(' · ');
  dialog.vStart.value = '0';
  dialog.vStop.value = String(Math.max(0, v.frames - 1));
  dialog.vEvery.value = '1';
  dialog.vSimilar.checked = true;
  dialog.vSimilarHint.hidden = false;
  dialog.vid.unit = 'frames';
  setUnit(dialog, 'frames');
  updateAlt(dialog);
  runPlan(dialog);
}
/**
 * Lists the videos of the project that no task was made from, each with a button to take its frames (#3585).
 * @param {NewTaskDialog} dialog
 * @returns {Promise<void>} Settles when the list is drawn.
 */
export async function loadSavedVideos(dialog) {
  let videos = [];
  try {
    videos = (await api('GET', `/projects/${dialog.projectId}/videos?unused=true`)).videos || [];
  } catch (e) { /* the upload still works without the list */ }
  const free = !dialog.vid.video && !dialog.vid.busy;
  dialog.vSaved.hidden = !videos.length || !free;
  fill(dialog.vSaved,
    el('h3', { class: 'video-saved-title' }, t('video.saved_title')),
    el('ul', { class: 'plain video-saved-list' }, ...videos.map((v) => el('li', { class: 'video-saved-row tip-row' },
      fullName(el('span', { class: 'video-saved-name', translate: 'no' }, v.name), v.name, null),
      el('span', { class: 'muted' }, [fmtClock(v.duration), tn('video.frames_n', v.frames)].join(' · ')),
      el('button', { type: 'button', class: 'btn small', onclick: () => showVideo(dialog, v, true) }, t('video.saved_use'))))));
}
/**
 * Uploads the video file chosen and shows its form.
 * @param {NewTaskDialog} dialog
 * @param {File|null|undefined} file The file chosen.
 */
function pickVideo(dialog, file) {
  if (!file || dialog.vid.busy) return;
  if (!VIDEO_EXT.test(file.name)) { toast(t('video.bad_type'), 'error'); return; }
  dialog.vid.busy = true;
  dialog.vDrop.hidden = true;
  dialog.closeBtn.hidden = true;   // the upload has its own Cancel: not two of them (#1686)
  dialog.syncCreate();
  const form = new FormData();
  form.append('file', file, file.name);
  const xhr = new XMLHttpRequest();
  dialog.vid.xhr = xhr;
  const draw = (done, total) => {
    dialog.vUp.hidden = false;
    fill(dialog.vUp,
      el('div', { class: 'upload-line' },
        el('strong', null, t('video.uploading', { name: file.name })),
        el('button', { type: 'button', class: 'btn small', onclick: () => xhr.abort() }, t('common.cancel'))),
      progressBar(done, total, t('images.upload_progress')));
  };
  draw(0, 1);
  const back = () => { dialog.closeBtn.hidden = false; dialog.vid.busy = false; dialog.vid.xhr = null; dialog.vUp.hidden = true; dialog.vDrop.hidden = !!dialog.vid.video; dialog.syncCreate(); };
  xhr.upload.addEventListener('progress', (e) => { if (e.lengthComputable) draw(e.loaded, e.total); });
  xhr.addEventListener('abort', back);
  xhr.addEventListener('error', () => { back(); toast(t('common.network_error'), 'error', 10000); });
  xhr.addEventListener('load', () => {
    let data = null;
    try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
    back();
    if (xhr.status >= 200 && xhr.status < 300 && data) showVideo(dialog, data);
    else toastError(new Error(errorMessage(data, xhr.status)));
  });
  xhr.open('POST', `/api/projects/${dialog.projectId}/videos`);
  xhr.setRequestHeader('Accept', 'application/json');
  xhr.send(form);
}
/**
 * Drops the uploaded video that no task uses (best effort; 409 = a task uses it).
 * @param {NewTaskDialog} dialog
 * @param {boolean} [quiet] True to leave the drop zone hidden (the dialog is closing).
 * @returns {Promise<void>} Settles when the request ended.
 */
export async function discardVideo(dialog, quiet) {
  const v = dialog.vid.video;
  clearTimeout(dialog.vid.timer);
  dialog.vid.seq += 1;
  dialog.vid.video = null;
  showNamePlaceholder(dialog);
  dialog.vid.plan = null;
  dialog.vSel.hidden = true;
  dialog.vSummary.textContent = '';
  dialog.syncCreate();
  fill(dialog.vStrip);
  if (!quiet) { dialog.vDrop.hidden = false; loadSavedVideos(dialog); }
  if (v && !dialog.vid.taskMade && !dialog.vid.kept) {
    try { await api('DELETE', `/projects/${dialog.projectId}/videos/${v.id}`); } catch (e) { /* in use or already gone */ }
  }
}
/** @param {NewTaskDialog} dialog */
export function resetVideo(dialog) {
  if (dialog.vid.xhr) dialog.vid.xhr.abort();
  dialog.poller.stop();
  dialog.vid.busy = false;
  dialog.vid.jobId = null;
  dialog.vid.pollFails = 0;
  dialog.vRun.hidden = true;
  fill(dialog.vRun);
  dialog.modeTabs.hidden = false;
  dialog.fieldsBox.hidden = false;
  dialog.vUp.hidden = true;
  dialog.vDrop.hidden = false;
  dialog.vSel.hidden = true;
  dialog.syncCreate();
}
/** @param {NewTaskDialog} dialog */
export async function createFromVideo(dialog) {
  if (dialog.vid.busy || !dialog.vid.video) return;
  const sel = selection(dialog, true);
  if (!sel) return;
  const jobSize = dialog.readJobSize();
  if (jobSize == null) return;
  /** @type {Record<string, *>} */
  const body = { video: dialog.vid.video.id, name: dialog.nameInput.value.trim(), ...sel, skip_similar: dialog.vSimilar.checked };
  if (jobSize) body.job_size = Number(jobSize);
  dialog.vid.busy = true;
  dialog.vid.taskMade = true; // from now on the server owns the video
  dialog.modeTabs.hidden = true;
  dialog.fieldsBox.hidden = true;
  dialog.vSel.hidden = true;
  dialog.vRun.hidden = false;
  dialog.syncCreate();
  dialog.closeBtn.hidden = true;
  dialog.closeX.hidden = true;
  fill(dialog.vRun, el('p', { class: 'muted' }, t('video.starting')));
  try {
    const job = await api('POST', `/projects/${dialog.projectId}/tasks/from-video`, { json: body });
    dialog.vid.jobId = job.id;
    dialog.vid.pollFails = 0;
    drawRun(dialog, job);  // the Cancel button is there from the start, not after the first poll
    dialog.poller.start();
  } catch (err) {
    dialog.vid.taskMade = false;
    showRunEnd(dialog, false, err.message);
  }
}
/**
 * Draws the progress of the task being made.
 * @param {NewTaskDialog} dialog
 * @param {Record<string, any>} job The job the server answered (`id`, `done`, `total`, `message`).
 */
function drawRun(dialog, job) {
  fill(dialog.vRun,
    el('div', { class: 'upload-line' },
      el('strong', null, t('video.creating')),
      el('button', { type: 'button', class: 'btn small', onclick: once(async () => { try { await api('POST', `/jobs/${job.id}/cancel`); } catch (e) { toastError(e); } }) }, t('queue.cancel'))),
    progressBar(job.done, job.total, t('video.creating')),
    job.message ? el('p', { class: 'muted job-msg' }, jobMessage(job)) : null);
}
/** the server does not answer: say so, and let the person leave (the job goes on and shows in the activity bar)
 *  @param {NewTaskDialog} dialog */
function pollLost(dialog) {
  dialog.vid.pollFails += 1;
  if (dialog.vid.pollFails >= POLL_LOST && !dialog.vRun.querySelector('.poll-lost')) {
    add(dialog.vRun, el('p', { class: 'report-line bad poll-lost', role: 'alert' }, icon('warning'), t('video.poll_lost')));
    dialog.closeBtn.textContent = t('common.close');
    dialog.closeBtn.hidden = false;
    dialog.closeX.hidden = false;
  }
}
/**
 * @param {NewTaskDialog} dialog
 * @returns {Promise<boolean>} True while the job is still running (the poller goes on).
 */
async function readJob(dialog) {
  const id = dialog.vid.jobId;
  const job = await api('GET', `/jobs/${id}`);
  if (dialog.vid.jobId !== id) return false;
  if (isActiveJob(job)) {
    if (dialog.vid.pollFails >= POLL_LOST) { dialog.closeBtn.hidden = true; dialog.closeX.hidden = true; }
    dialog.vid.pollFails = 0;
    drawRun(dialog, job);
    return true;
  }
  dialog.poller.stop();
  const frames = (job.result && (job.result.frames || job.result.images)) || (dialog.vid.plan && dialog.vid.plan.frames) || 0;
  if (job.status === 'done') {
    dialog.nameInput.value = '';
    dialog.jobSizeInput.value = '';
    const skipped = Number((job.result && job.result.skipped) || 0);
    showRunEnd(dialog, true, skipped ? `${tn('video.created', frames)} · ${tn('video.skipped', skipped)}` : tn('video.created', frames));
  } else {
    dialog.vid.taskMade = !!(job.result && job.result.task);
    showRunEnd(dialog, false, job.status === 'cancelled' ? t('video.cancelled') : job.error || tr(`job.status.${job.status}`, job.status));
  }
  await dialog.onTasksChanged();
  return false;
}
/**
 * Says how the creation of the task ended.
 * @param {NewTaskDialog} dialog
 * @param {boolean} ok Whether the task was made.
 * @param {string} text What to say.
 */
function showRunEnd(dialog, ok, text) {
  dialog.vid.busy = false;
  fill(dialog.vRun,
    el('p', { class: `report-line ${ok ? 'ok' : 'bad'}` }, icon(ok ? 'check' : 'warning'), text),
    ok ? null : el('div', { class: 'drop-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => {
      dialog.vRun.hidden = true; dialog.modeTabs.hidden = false; dialog.fieldsBox.hidden = false; dialog.syncCreate();
      if (dialog.vid.video) { dialog.vSel.hidden = false; schedulePlan(dialog); } else dialog.vDrop.hidden = false;
    } }, t('video.back'))));
  if (ok) { dialog.vid.video = null; dialog.vid.taskMade = true; }
  dialog.closeBtn.textContent = t(ok ? 'common.close' : 'common.cancel');
  dialog.closeBtn.hidden = false;
  dialog.closeX.hidden = false;
}
