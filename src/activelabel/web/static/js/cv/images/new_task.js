// @ts-check
/* The New task dialog: a name, the images per job, then files (or a video); upload progress and the report. */
import { checkClassFolders, classFoldersCard, mayHaveClassFolders } from './class_folders.js';
import { CHUNK, JOB_SIZE_MAX, SKIP_FILES, jobSizeProblem } from '../common/names.js';
import { dropEntries, emptyReport, mergeReport, reportCard } from './upload_report.js';
import { fmtClock, parseFrame } from './video_time.js';
import { jobMessage } from '../../integrations/tools.js';
import { api, errorMessage } from '../../shell/api.js';
import { guardDialog, requestClose } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { nf1, num, t, tn, tr } from '../../shell/i18n.js';
import { poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { dropZone, progressBar } from '../../shell/widgets.js';

/**
 * Builds the dialog and the inputs that feed it.
 * @param {object} page The project page (`ctx`, `projectId`, `showTab`).
 * @param {{onTasksChanged: function(): Promise<void>, onClassesApplied: function(): Promise<void>}} hooks What the
 *   page redraws after a task was made, and after the folder names were taken as classes.
 * @returns {{nodes: HTMLElement[], open: function(Array<{file: File, name: string}>=): void, setNamePlaceholder: function(string): void}}
 *   The nodes to put in the page, how to open the dialog (with files already chosen, or without) and how to set
 *   the hint of the name field.
 */
export function newTaskDialog(page, { onTasksChanged, onClassesApplied }) {
  const fm = { page, onTasksChanged, onClassesApplied };

  stage1(fm);
  stage2(fm);
  stage3(fm);
  return {
    nodes: [fm.newDlg, fm.fileInput, fm.folderInput],
    open: (entries) => openNewTask(fm, entries),
    setNamePlaceholder: (text) => { fm.nameInput.placeholder = text; },
  };
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.projectId = fm.page.projectId;
  fm.showTab = fm.page.showTab;
  fm.uploading = false;
  fm.controller = null;
  fm.fileInput = el('input', { type: 'file', multiple: true, class: 'sr-only', id: 'file-input', accept: 'image/*,.zip,application/zip', tabindex: '-1' });
  fm.folderInput = el('input', { type: 'file', multiple: true, class: 'sr-only', id: 'folder-input', tabindex: '-1' });
  fm.folderInput.setAttribute('webkitdirectory', '');
  fm.folderInput.setAttribute('directory', '');
  fm.progressBox = el('div', { class: 'upload-progress', hidden: true });
  fm.reportBox = el('div', { class: 'report', 'aria-live': 'polite' });
  fm.classBox = el('div', { class: 'report', 'aria-live': 'polite' }); // the folder names as classes (#568)
  fm.staged = null; // files chosen or dropped, waiting for "Create task"
  fm.drop = dropZone({ id: 'dropzone', iconName: 'upload', title: t('images.drop_title'), help: t('images.drop_help') },
    dropEntries((entries) => stageFiles(fm, entries)),
    el('button', { type: 'button', class: 'btn', onclick: () => fm.fileInput.click() }, t('images.choose_files')),
    el('button', { type: 'button', class: 'btn', onclick: () => fm.folderInput.click() }, t('images.choose_folder')));
  fm.fileInput.addEventListener('change', () => { stageFiles(fm, [...fm.fileInput.files].map((f) => ({ file: f, name: f.webkitRelativePath || f.name }))); fm.fileInput.value = ''; });
  fm.folderInput.addEventListener('change', () => { stageFiles(fm, [...fm.folderInput.files].map((f) => ({ file: f, name: f.webkitRelativePath || f.name }))); fm.folderInput.value = ''; });
  /** Codes of the server's answers that say the name of the new task is the problem. */
  fm.NAME_ERRORS = new Set(['task_name_empty', 'task_name_taken', 'task_name_too_long', 'control_characters']);
  // ---- "new task" dialog (name, images per job, then the files; upload progress and report)
  fm.nameInput = el('input', { type: 'text', id: 'task-name', autocomplete: 'off', maxlength: '100' }); // the server's limit
  fm.jobSizeInput = el('input', { type: 'number', id: 'task-job-size', min: '1', step: '1', inputmode: 'numeric', 'aria-describedby': 'task-job-size-hint' });
  /* a wrong "images per job" is said under the field, not in a toast that goes away (#342) */
  fm.jobSizeError = el('p', { class: 'field-error', id: 'task-job-size-error', role: 'alert', hidden: true });
  fm.jobSizeInput.addEventListener('input', () => showJobSizeError(fm, ''));
  /* a rejected name is said once, under the field (#342); typing a new name clears it */
  fm.nameError = el('p', { class: 'field-error', id: 'task-name-error', role: 'alert', hidden: true });
  fm.nameInput.addEventListener('input', () => showNameError(fm, ''));
  fm.stagedBox = el('div', { class: 'staged', hidden: true });
  /* the dialog's one primary, always in its foot, off until files or frames are chosen (#868) */
  fm.createBtn = el('button', { type: 'button', class: 'btn primary', id: 'new-task-create', disabled: true,
    onclick: () => (fm.mode === 'video' ? createFromVideo(fm) : startUpload(fm, fm.staged)) }, t('tasks.create'));
  fm.stageNow = 'form';
  fm.imagesBox = el('div', { class: 'nt-images' }, fm.drop, fm.stagedBox);
  fm.videoBox = el('div', { class: 'nt-video', hidden: true });
  fm.modeBtns = {};
  fm.modeTabs = el('div', { class: 'tabs nt-modes', role: 'group', 'aria-label': t('tasks.new_title') },
    ...['images', 'video'].map((m) => (fm.modeBtns[m] = el('button', { type: 'button', class: `tab${m === 'images' ? ' active' : ''}`, 'aria-pressed': m === 'images' ? 'true' : 'false', id: `nt-mode-${m}`, onclick: () => setMode(fm, m) }, t(`video.mode_${m}`)))));
  fm.fieldsBox = el('div', { class: 'new-task-fields' },
    el('div', { class: 'field' }, el('label', { for: 'task-name' }, t('tasks.name')), fm.nameInput, fm.nameError),
    el('div', { class: 'field' },
      el('label', { for: 'task-job-size' }, t('tasks.job_size')), fm.jobSizeInput,
      el('p', { class: 'hint', id: 'task-job-size-hint' }, t('tasks.job_size_hint')), fm.jobSizeError));
  fm.formBox = el('div', { class: 'nt-form' }, fm.modeTabs, fm.fieldsBox, fm.imagesBox, fm.videoBox);
  fm.mode = 'images';
}

function stage2(fm) {
  // ---- video tab
  fm.POLL_LOST = 3; // failed polls in a row before the person is told and can leave
  fm.vid = { busy: false, xhr: null, video: null, taskMade: false, plan: null, seq: 0, timer: null, unit: 'frames', jobId: null, pollFails: 0 };
  fm.VIDEO_EXT = /\.(mp4|avi|mov|mkv|webm|m4v)$/i;
  fm.vFile = el('input', { type: 'file', class: 'sr-only', id: 'video-input', accept: '.mp4,.avi,.mov,.mkv,.webm,.m4v,video/*', tabindex: '-1' });
  fm.vDrop = dropZone({ id: 'video-dropzone', iconName: 'video', title: t('video.drop_title'), help: t('video.drop_help') },
    dropEntries((entries) => pickVideo(fm, entries.length ? entries[0].file : null)),
    el('button', { type: 'button', class: 'btn', onclick: () => fm.vFile.click() }, t('video.choose')));
  fm.vUp = el('div', { class: 'upload-progress', hidden: true });
  fm.vSel = el('div', { class: 'video-sel', hidden: true });
  fm.vRun = el('div', { class: 'video-run', hidden: true, 'aria-live': 'polite' });
  add(fm.videoBox, fm.vFile, fm.vDrop, fm.vUp, fm.vSel, fm.vRun);
  fm.vFile.addEventListener('change', () => { pickVideo(fm, fm.vFile.files[0] || null); fm.vFile.value = ''; });
  fm.vStart = el('input', { type: 'text', id: 'video-start', autocomplete: 'off', inputmode: 'text', 'aria-describedby': 'video-start-alt' });
  fm.vStop = el('input', { type: 'text', id: 'video-stop', autocomplete: 'off', inputmode: 'text', 'aria-describedby': 'video-stop-alt' });
  fm.vEvery = el('input', { type: 'number', id: 'video-every', min: '0', step: 'any', inputmode: 'decimal', value: '1' });
  fm.vStartAlt = el('span', { class: 'muted alt', id: 'video-start-alt' });
  fm.vStopAlt = el('span', { class: 'muted alt', id: 'video-stop-alt' });
  fm.unitBtns = {};
  fm.unitSwitch = el('div', { class: 'tabs', role: 'group', 'aria-label': t('video.every') },
    ...['frames', 'seconds'].map((u) => (fm.unitBtns[u] = el('button', { type: 'button', class: `tab${u === 'frames' ? ' active' : ''}`, 'aria-pressed': u === 'frames' ? 'true' : 'false', onclick: () => setUnit(fm, u) }, t(`video.unit_${u}`)))));
  fm.vInfo = el('p', { class: 'video-info muted' });
  fm.vSummary = el('p', { class: 'video-summary', 'aria-live': 'polite' });
  fm.vStrip = el('ul', { class: 'plain video-strip' });
  fm.vAnother = el('button', { type: 'button', class: 'btn', onclick: () => discardVideo(fm) }, t('video.change'));
  add(fm.vSel,
    fm.vInfo,
    el('div', { class: 'new-task-fields' },
      el('div', { class: 'field' }, el('label', { for: 'video-start' }, t('video.start')), fm.vStart, fm.vStartAlt),
      el('div', { class: 'field' }, el('label', { for: 'video-stop' }, t('video.end')), fm.vStop, fm.vStopAlt)),
    el('div', { class: 'field video-every' },
      el('label', { for: 'video-every' }, t('video.every')),
      el('div', { class: 'video-every-row' }, fm.vEvery, fm.unitSwitch)),
    fm.vSummary, fm.vStrip,
    el('div', { class: 'drop-actions' }, fm.vAnother));
  for (const i of [fm.vStart, fm.vStop, fm.vEvery]) i.addEventListener('input', () => { i.removeAttribute('aria-invalid'); schedulePlan(fm); });
  fm.poller = poll(() => readJob(fm), { every: 1500, tries: Infinity, onError: () => pollLost(fm) });
  fm.closeBtn = el('button', { type: 'button', class: 'btn', id: 'new-task-close', onclick: () => fm.newDlg.close() }, t('common.cancel'));
  fm.closeX = el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => requestClose(fm.newDlg) }, icon('close', 18));
  fm.newDlg = el('dialog', { class: 'dialog wide new-task-dialog', 'aria-label': t('tasks.new_title') },
    el('div', { class: 'dialog-body' },
      el('div', { class: 'dlg-head' }, el('h2', null, t('tasks.new_title')), fm.closeX),
      fm.formBox, fm.progressBox, fm.reportBox, fm.classBox,
      el('div', { class: 'form-actions' }, fm.closeBtn, fm.createBtn)));
}

function stage3(fm) {
  /* a name, a job size, files or a video chosen and not sent yet: Esc, the X and Back ask first (#852) */
  guardDialog(fm.newDlg, () => !fm.formBox.hidden && !fm.uploading && !(fm.vid.jobId && fm.poller.running) && !!(fm.nameInput.value.trim() || fm.jobSizeInput.value || fm.staged || fm.vid.video));
  fm.newDlg.addEventListener('cancel', (e) => { // Esc must not hide a running upload: say how to stop it
    if (fm.uploading) {
      e.preventDefault();
      const stop = document.getElementById('upload-cancel');
      if (stop) stop.focus();
      toast(t('images.upload_running'), 'info', 4000);
    } else if (fm.vid.jobId && fm.poller.running && fm.vid.pollFails < fm.POLL_LOST) e.preventDefault();
  });
  fm.newDlg.addEventListener('close', () => {
    if (fm.uploading) { fm.newDlg.showModal(); return; } // a second Esc closes a dialog whose first one was refused
    // a video uploaded but never used by a task is removed again
    if (fm.vid.jobId && fm.poller.running) return;
    resetVideo(fm);
    if (fm.vid.video) discardVideo(fm, true);
    setMode(fm, 'images');
  });
}

function usable(entries) {
  return entries.filter((e) => !SKIP_FILES.has(e.name.split('/').pop().toLowerCase()));
}
/* chosen files wait for Create, the dialog's one primary, so the name can still be typed after them (#868) */
function stageFiles(fm, entries) {
  const files = usable(entries);
  fm.staged = files.length ? files : null;
  drawStaged(fm);
  if (!fm.newDlg.open) fm.newDlg.showModal();
}
async function startUpload(fm, entries) {
  const files = usable(entries);
  if (!files.length || fm.uploading) return;
  const jobSize = readJobSize(fm);
  if (jobSize == null) return;
  fm.uploading = true;
  fm.ctx.busy.add('upload');
  fm.controller = new AbortController();
  fill(fm.reportBox);
  fill(fm.classBox);
  if (!fm.newDlg.open) fm.newDlg.showModal();
  setStage(fm, 'uploading');
  const merged = emptyReport();
  let sent = 0;
  let cancelled = false;
  let created = null; // the task made by the first chunk
  let failure = null; // why the upload stopped (a rejected name, a server error)
  const draw = () => {
    fm.progressBox.hidden = false;
    fill(fm.progressBox,
      el('div', { class: 'upload-line' },
        el('strong', null, tn('images.uploading', files.length, { done: num(sent) })),
        el('button', { type: 'button', class: 'btn small', id: 'upload-cancel', onclick: () => fm.controller.abort() }, t('common.cancel'))),
      progressBar(sent, files.length, t('images.upload_progress')));
  };
  draw();
  for (let i = 0; i < files.length; i += CHUNK) {
    const chunk = files.slice(i, i + CHUNK);
    const form = new FormData();
    chunk.forEach((e) => form.append('files', e.file, e.name));
    try {
      if (!created) {
        form.append('name', fm.nameInput.value.trim());
        form.append('job_size', jobSize);
        form.append('open', 'true');
        const res = await api('POST', `/projects/${fm.projectId}/tasks`, { body: form, signal: fm.controller.signal });
        created = res.task;
        mergeReport(merged, res.report || {});
      } else {
        mergeReport(merged, await api('POST', `/projects/${fm.projectId}/tasks/${created.id}/images`, { body: form, signal: fm.controller.signal }));
      }
    } catch (err) {
      if (err.name === 'AbortError') cancelled = true; else failure = err;  // the reason is shown in the result card
      break;
    }
    sent += chunk.length;
    draw();
  }
  if (created) {
    // close the task (its images become fixed), also after a cancel or an error: best effort
    let removed = false;
    try {
      const closed = await api('PATCH', `/projects/${fm.projectId}/tasks/${created.id}`, { json: { open: false } });
      removed = !!(closed && closed.removed); // an upload that added nothing leaves no task
    } catch (e) { /* the next task closes it */ }
    if (removed) {
      created = null;
    } else {
      fm.nameInput.value = '';
      fm.jobSizeInput.value = '';   // the result card says the task was made: no toast as well (one confirmation, #868)
    }
  }
  fm.uploading = false;
  fm.ctx.busy.delete('upload');
  const badName = !created && failure && fm.NAME_ERRORS.has(failure.code);   // nothing was sent: the files wait for another name
  fm.staged = badName ? files : null;
  drawStaged(fm);
  setStage(fm, created ? 'done' : 'form'); // nothing was created: back to the form, the report says why
  if (cancelled) toast(tn('images.cancelled', sent), 'info');
  if (badName) {
    showNameError(fm, failure.message);
    fm.nameInput.focus();
  } else {
    showReport(fm, merged, sent < files.length, failure);
  }
  await fm.onTasksChanged();
  if (created && mayHaveClassFolders(files)) await offerClassFolders(fm);
}
/** A classification project whose new images came in class folders: preview the classes, then use them (#568). */
async function offerClassFolders(fm) {
  if (!fm.ctx.project || fm.ctx.project.task !== 'classification') return;
  let report = null;
  try {
    report = await checkClassFolders(fm.projectId);
  } catch (err) {
    toastError(err);
  }
  if (!report || !fm.newDlg.open) return;
  fill(fm.classBox, classFoldersCard({
    projectId: fm.projectId,
    report,
    onApplied: fm.onClassesApplied,
  }));
}
function showReport(fm, r, incomplete, failure = null) {
  fill(fm.reportBox, reportCard(r, incomplete, failure, () => {
    fm.newDlg.close();
    fm.showTab('annotations', true);
    if (fm.ctx.panels.annotations) fm.ctx.panels.annotations.openFiles();
  }));
}
function showJobSizeError(fm, message) {
  fm.jobSizeError.textContent = message || '';
  fm.jobSizeError.hidden = !message;
  if (message) fm.jobSizeInput.setAttribute('aria-invalid', 'true'); else fm.jobSizeInput.removeAttribute('aria-invalid');
  fm.jobSizeInput.setAttribute('aria-describedby', message ? 'task-job-size-hint task-job-size-error' : 'task-job-size-hint');
}
/** The images per job typed in the form: '' for none, the text when it is valid, null (with the message and the focus) when not. */
function readJobSize(fm) {
  const raw = fm.jobSizeInput.value.trim();
  if (!jobSizeProblem(raw, !!(fm.jobSizeInput.validity && fm.jobSizeInput.validity.badInput))) { showJobSizeError(fm, ''); return raw; }
  showJobSizeError(fm, t('tasks.job_size_invalid', { max: num(JOB_SIZE_MAX) }));
  fm.jobSizeInput.focus();
  return null;
}
function showNameError(fm, message) {
  fm.nameError.textContent = message || '';
  fm.nameError.hidden = !message;
  if (message) { fm.nameInput.setAttribute('aria-invalid', 'true'); fm.nameInput.setAttribute('aria-describedby', fm.nameError.id); } else { fm.nameInput.removeAttribute('aria-invalid'); fm.nameInput.removeAttribute('aria-describedby'); }
}
function setMode(fm, m) {
  if (fm.uploading || fm.vid.busy) return;
  fm.mode = m;
  for (const k of Object.keys(fm.modeBtns)) {
    fm.modeBtns[k].classList.toggle('active', k === m);
    fm.modeBtns[k].setAttribute('aria-pressed', k === m ? 'true' : 'false');
  }
  fm.imagesBox.hidden = m !== 'images';
  fm.videoBox.hidden = m !== 'video';
  syncCreate(fm);
}
/** Shows the Create button while the form is shown, on only once it can be sent. */
function syncCreate(fm) {
  fm.createBtn.hidden = fm.stageNow !== 'form' || !fm.vRun.hidden;
  fm.createBtn.disabled = fm.mode === 'video'
    ? fm.vid.busy || !(fm.vid.video && fm.vid.plan && fm.vid.plan.frames > 0)
    : fm.uploading || !fm.staged;
}
function setUnit(fm, u) {
  fm.vid.unit = u;
  for (const k of Object.keys(fm.unitBtns)) {
    fm.unitBtns[k].classList.toggle('active', k === u);
    fm.unitBtns[k].setAttribute('aria-pressed', k === u ? 'true' : 'false');
  }
  const v = fm.vid.video;
  if (v && v.fps) {
    const cur = Number(fm.vEvery.value);
    if (cur > 0) fm.vEvery.value = String(u === 'seconds' ? Math.round((cur / v.fps) * 100) / 100 : Math.max(1, Math.round(cur * v.fps)));
  }
  schedulePlan(fm);
}
/** Reads the form; returns the request body for the plan/create calls, or null when invalid. */
function selection(fm, mark) {
  const v = fm.vid.video;
  if (!v) return null;
  const start = parseFrame(fm.vStart.value, v.fps);
  const stop = parseFrame(fm.vStop.value, v.fps);
  const every = Number(fm.vEvery.value);
  const bad = [];
  if (start == null || start >= v.frames) bad.push(fm.vStart);
  if (stop == null || stop >= v.frames || (start != null && stop < start)) bad.push(fm.vStop);
  if (!(every > 0) || (fm.vid.unit === 'frames' && !Number.isInteger(every))) bad.push(fm.vEvery);
  if (mark) bad.forEach((i) => i.setAttribute('aria-invalid', 'true'));
  if (bad.length) return null;
  return fm.vid.unit === 'seconds' ? { start, stop, every_seconds: every } : { start, stop, step: every };
}
function updateAlt(fm) {
  const v = fm.vid.video;
  const alt = (input, out) => {
    const f = parseFrame(input.value, v.fps);
    const isTime = /:/.test(input.value);
    out.textContent = f == null ? '' : isTime ? t('video.as_frame', { n: num(f) }) : t('video.as_time', { time: fmtClock(f / v.fps) });
  };
  alt(fm.vStart, fm.vStartAlt);
  alt(fm.vStop, fm.vStopAlt);
}
function schedulePlan(fm) {
  if (!fm.vid.video) return;
  updateAlt(fm);
  clearTimeout(fm.vid.timer);
  fm.vid.plan = null;
  syncCreate(fm);
  fm.vid.timer = setTimeout(() => runPlan(fm), 300);
}
async function runPlan(fm) {
  const body = selection(fm, true);
  const my = ++fm.vid.seq;
  if (!body) { fm.vSummary.textContent = t('video.invalid'); fill(fm.vStrip); return; }
  try {
    const p = await api('POST', `/projects/${fm.projectId}/videos/${fm.vid.video.id}/plan`, { json: body });
    if (my !== fm.vid.seq || !fm.vid.video) return;
    fm.vid.plan = p;
    syncCreate(fm);
    const stepText = fm.vid.unit === 'seconds'
      ? tn('video.every_seconds_text', Number(p.step), { s: num(Number(fm.vEvery.value)) })
      : tn('video.every_frames_text', p.step);
    fm.vSummary.textContent = p.frames > 0 ? tn('video.summary', p.frames, { step: stepText }) : t('video.invalid');
    drawStrip(fm, p);
  } catch (err) {
    if (my !== fm.vid.seq) return;
    fm.vSummary.textContent = err.message;
    fill(fm.vStrip);
  }
}
function drawStrip(fm, p) {
  const v = fm.vid.video;
  const k = Math.min(8, p.frames);
  const items = [];
  for (let j = 0; j < k; j++) {
    const idx = k === 1 ? p.first : p.first + p.step * Math.round((j * (p.frames - 1)) / (k - 1));
    items.push(el('li', null,
      el('img', { src: `/api/projects/${fm.projectId}/videos/${v.id}/frame?n=${idx}&w=160`, alt: t('video.frame_alt', { n: num(idx) }), loading: 'lazy' }),
      el('span', { class: 'muted' }, fmtClock(idx / v.fps))));
  }
  fill(fm.vStrip, ...items);
}
function showVideo(fm, v) {
  fm.vid.video = v;
  fm.vid.taskMade = false;
  fm.vDrop.hidden = true;
  fm.vUp.hidden = true;
  fm.vSel.hidden = false;
  fm.vInfo.textContent = [fmtClock(v.duration), t('video.fps_n', { n: nf1.format(v.fps) }), `${v.width}×${v.height}`, tn('video.frames_n', v.frames)].join(' · ');
  fm.vStart.value = '0';
  fm.vStop.value = String(Math.max(0, v.frames - 1));
  fm.vEvery.value = '1';
  fm.vid.unit = 'frames';
  setUnit(fm, 'frames');
  updateAlt(fm);
  runPlan(fm);
}
function pickVideo(fm, file) {
  if (!file || fm.vid.busy) return;
  if (!fm.VIDEO_EXT.test(file.name)) { toast(t('video.bad_type'), 'error'); return; }
  fm.vid.busy = true;
  fm.vDrop.hidden = true;
  syncCreate(fm);
  const form = new FormData();
  form.append('file', file, file.name);
  const xhr = new XMLHttpRequest();
  fm.vid.xhr = xhr;
  const draw = (done, total) => {
    fm.vUp.hidden = false;
    fill(fm.vUp,
      el('div', { class: 'upload-line' },
        el('strong', null, t('video.uploading', { name: file.name })),
        el('button', { type: 'button', class: 'btn small', onclick: () => xhr.abort() }, t('common.cancel'))),
      progressBar(done, total, t('images.upload_progress')));
  };
  draw(0, 1);
  const back = () => { fm.vid.busy = false; fm.vid.xhr = null; fm.vUp.hidden = true; fm.vDrop.hidden = !!fm.vid.video; syncCreate(fm); };
  xhr.upload.addEventListener('progress', (e) => { if (e.lengthComputable) draw(e.loaded, e.total); });
  xhr.addEventListener('abort', back);
  xhr.addEventListener('error', () => { back(); toast(t('common.network_error'), 'error', 10000); });
  xhr.addEventListener('load', () => {
    let data = null;
    try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
    back();
    if (xhr.status >= 200 && xhr.status < 300 && data) showVideo(fm, data);
    else toastError(new Error(errorMessage(data, xhr.status)));
  });
  xhr.open('POST', `/api/projects/${fm.projectId}/videos`);
  xhr.setRequestHeader('Accept', 'application/json');
  xhr.send(form);
}
/** Drops the uploaded video that no task uses (best effort; 409 = a task uses it). */
async function discardVideo(fm, quiet) {
  const v = fm.vid.video;
  clearTimeout(fm.vid.timer);
  fm.vid.seq += 1;
  fm.vid.video = null;
  fm.vid.plan = null;
  fm.vSel.hidden = true;
  fm.vSummary.textContent = '';
  syncCreate(fm);
  fill(fm.vStrip);
  if (!quiet) fm.vDrop.hidden = false;
  if (v && !fm.vid.taskMade) {
    try { await api('DELETE', `/projects/${fm.projectId}/videos/${v.id}`); } catch (e) { /* in use or already gone */ }
  }
}
function resetVideo(fm) {
  if (fm.vid.xhr) fm.vid.xhr.abort();
  fm.poller.stop();
  fm.vid.busy = false;
  fm.vid.jobId = null;
  fm.vid.pollFails = 0;
  fm.vRun.hidden = true;
  fill(fm.vRun);
  fm.modeTabs.hidden = false;
  fm.fieldsBox.hidden = false;
  fm.vUp.hidden = true;
  fm.vDrop.hidden = false;
  fm.vSel.hidden = true;
  syncCreate(fm);
}
async function createFromVideo(fm) {
  if (fm.vid.busy || !fm.vid.video) return;
  const sel = selection(fm, true);
  if (!sel) return;
  const jobSize = readJobSize(fm);
  if (jobSize == null) return;
  /** @type {Record<string, *>} */
  const body = { video: fm.vid.video.id, name: fm.nameInput.value.trim(), ...sel };
  if (jobSize) body.job_size = Number(jobSize);
  fm.vid.busy = true;
  fm.vid.taskMade = true; // from now on the server owns the video
  fm.modeTabs.hidden = true;
  fm.fieldsBox.hidden = true;
  fm.vSel.hidden = true;
  fm.vRun.hidden = false;
  syncCreate(fm);
  fm.closeBtn.hidden = true;
  fm.closeX.hidden = true;
  fill(fm.vRun, el('p', { class: 'muted' }, t('video.starting')));
  try {
    const job = await api('POST', `/projects/${fm.projectId}/tasks/from-video`, { json: body });
    fm.vid.jobId = job.id;
    fm.vid.pollFails = 0;
    drawRun(fm, job);  // the Cancel button is there from the start, not after the first poll
    fm.poller.start();
  } catch (err) {
    fm.vid.taskMade = false;
    showRunEnd(fm, false, err.message);
  }
}
function drawRun(fm, job) {
  fill(fm.vRun,
    el('div', { class: 'upload-line' },
      el('strong', null, t('video.creating')),
      el('button', { type: 'button', class: 'btn small', onclick: async () => { try { await api('POST', `/jobs/${job.id}/cancel`); } catch (e) { toastError(e); } } }, t('jobs.stop'))),
    progressBar(job.done, job.total, t('video.creating')),
    job.message ? el('p', { class: 'muted job-msg' }, jobMessage(job)) : null);
}
/* the server does not answer: say so, and let the person leave (the job goes on and shows in the activity bar) */
function pollLost(fm) {
  fm.vid.pollFails += 1;
  if (fm.vid.pollFails >= fm.POLL_LOST && !fm.vRun.querySelector('.poll-lost')) {
    add(fm.vRun, el('p', { class: 'report-line bad poll-lost', role: 'alert' }, icon('warning'), t('video.poll_lost')));
    fm.closeBtn.textContent = t('common.close');
    fm.closeBtn.hidden = false;
    fm.closeX.hidden = false;
  }
}
async function readJob(fm) {
  const id = fm.vid.jobId;
  const job = await api('GET', `/jobs/${id}`);
  if (fm.vid.jobId !== id) return false;
  if (job.status === 'queued' || job.status === 'running') {
    if (fm.vid.pollFails >= fm.POLL_LOST) { fm.closeBtn.hidden = true; fm.closeX.hidden = true; }
    fm.vid.pollFails = 0;
    drawRun(fm, job);
    return true;
  }
  fm.poller.stop();
  const frames = (job.result && (job.result.frames || job.result.images)) || (fm.vid.plan && fm.vid.plan.frames) || 0;
  if (job.status === 'done') {
    fm.nameInput.value = '';
    fm.jobSizeInput.value = '';
    showRunEnd(fm, true, tn('video.created', frames));
  } else {
    fm.vid.taskMade = !!(job.result && job.result.task);
    showRunEnd(fm, false, job.status === 'cancelled' ? t('video.cancelled') : job.error || tr(`job.status.${job.status}`, job.status));
  }
  await fm.onTasksChanged();
  return false;
}
function showRunEnd(fm, ok, text) {
  fm.vid.busy = false;
  fill(fm.vRun,
    el('p', { class: `report-line ${ok ? 'ok' : 'bad'}` }, icon(ok ? 'check' : 'warning'), text),
    ok ? null : el('div', { class: 'drop-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => {
      fm.vRun.hidden = true; fm.modeTabs.hidden = false; fm.fieldsBox.hidden = false; syncCreate(fm);
      if (fm.vid.video) { fm.vSel.hidden = false; schedulePlan(fm); } else fm.vDrop.hidden = false;
    } }, t('video.back'))));
  if (ok) { fm.vid.video = null; fm.vid.taskMade = true; }
  fm.closeBtn.textContent = t(ok ? 'common.close' : 'common.cancel');
  fm.closeBtn.hidden = false;
  fm.closeX.hidden = false;
}
function setStage(fm, stage) {
  fm.stageNow = stage;
  syncCreate(fm);
  fm.formBox.hidden = stage !== 'form';
  fm.progressBox.hidden = stage !== 'uploading';
  fm.closeBtn.hidden = stage === 'uploading';
  fm.closeBtn.textContent = t(stage === 'done' ? 'common.close' : 'common.cancel');  // "Fechar" only once something was done
  fm.closeX.hidden = stage === 'uploading';
}
function drawStaged(fm) {
  fm.stagedBox.hidden = !fm.staged;
  fm.drop.hidden = !!fm.staged;
  syncCreate(fm);
  if (!fm.staged) { fill(fm.stagedBox); return; }
  fill(fm.stagedBox,
    icon('images', 28),
    el('strong', null, tn('images.staged', fm.staged.length)),
    el('div', { class: 'drop-actions' },
      el('button', { type: 'button', class: 'btn', onclick: () => { fm.staged = null; drawStaged(fm); } }, t('images.change_files'))));
}
function openNewTask(fm, entries) {
  if (!fm.uploading && !(fm.vid.jobId && fm.poller.running)) {
    resetVideo(fm);
    if (entries && entries.length) setMode(fm, 'images');
    fill(fm.reportBox);
    fill(fm.classBox);
    const files = entries ? usable(entries) : [];
    fm.staged = files.length ? files : null;
    drawStaged(fm);
    setStage(fm, 'form');
    fm.nameInput.value = '';   // a form that was cancelled starts empty again (#342)
    fm.jobSizeInput.value = '';
    showJobSizeError(fm, '');
    showNameError(fm, '');
  }
  if (!fm.newDlg.open) fm.newDlg.showModal();
  fm.nameInput.focus();
}
