// @ts-check
/* The New task dialog: a name, the images per job, then files (or a video); upload progress and the report. */
import { checkClassFolders, classFoldersCard, mayHaveClassFolders } from './class_folders.js';
import { CHUNK, JOB_SIZE_MAX, SKIP_FILES, jobSizeProblem } from './names.js';
import { dropEntries, emptyReport, mergeReport, reportCard } from './upload_report.js';
import { jobMessage } from '../integrations/tools.js';
import { api, errorMessage } from '../shell/api.js';
import { guardDialog, requestClose } from '../shell/dialogs.js';
import { add, el, fill, icon } from '../shell/dom.js';
import { nf1, num, t, tn, tr } from '../shell/i18n.js';
import { poll } from '../shell/poll.js';
import { toast, toastError } from '../shell/toast.js';
import { dropZone, progressBar } from '../shell/widgets.js';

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
  const { ctx, projectId, showTab } = page;
  let uploading = false;
  let controller = null;
  const fileInput = el('input', { type: 'file', multiple: true, class: 'sr-only', id: 'file-input', accept: 'image/*,.zip,application/zip', tabindex: '-1' });
  const folderInput = el('input', { type: 'file', multiple: true, class: 'sr-only', id: 'folder-input', tabindex: '-1' });
  folderInput.setAttribute('webkitdirectory', '');
  folderInput.setAttribute('directory', '');
  const progressBox = el('div', { class: 'upload-progress', hidden: true });
  const reportBox = el('div', { class: 'report', 'aria-live': 'polite' });
  const classBox = el('div', { class: 'report', 'aria-live': 'polite' }); // the folder names as classes (#568)
  let staged = null; // files chosen or dropped, waiting for "Create task"
  const usable = (entries) => entries.filter((e) => !SKIP_FILES.has(e.name.split('/').pop().toLowerCase()));
  const drop = dropZone({ id: 'dropzone', iconName: 'upload', title: t('images.drop_title'), help: t('images.drop_help') },
    dropEntries((entries) => stageFiles(entries)),
    el('button', { type: 'button', class: 'btn', onclick: () => fileInput.click() }, t('images.choose_files')),
    el('button', { type: 'button', class: 'btn', onclick: () => folderInput.click() }, t('images.choose_folder')));
  /* chosen files wait for Create, the dialog's one primary, so the name can still be typed after them (#868) */
  const stageFiles = (entries) => {
    const files = usable(entries);
    staged = files.length ? files : null;
    drawStaged();
    if (!newDlg.open) newDlg.showModal();
  };
  fileInput.addEventListener('change', () => { stageFiles([...fileInput.files].map((f) => ({ file: f, name: f.webkitRelativePath || f.name }))); fileInput.value = ''; });
  folderInput.addEventListener('change', () => { stageFiles([...folderInput.files].map((f) => ({ file: f, name: f.webkitRelativePath || f.name }))); folderInput.value = ''; });
  /** Codes of the server's answers that say the name of the new task is the problem. */
  const NAME_ERRORS = new Set(['task_name_empty', 'task_name_taken', 'task_name_too_long', 'control_characters']);

  async function startUpload(entries) {
    const files = usable(entries);
    if (!files.length || uploading) return;
    const jobSize = readJobSize();
    if (jobSize == null) return;
    uploading = true;
    ctx.busy.add('upload');
    controller = new AbortController();
    fill(reportBox);
    fill(classBox);
    if (!newDlg.open) newDlg.showModal();
    setStage('uploading');
    const merged = emptyReport();
    let sent = 0;
    let cancelled = false;
    let created = null; // the task made by the first chunk
    let failure = null; // why the upload stopped (a rejected name, a server error)
    const draw = () => {
      progressBox.hidden = false;
      fill(progressBox,
        el('div', { class: 'upload-line' },
          el('strong', null, t('images.uploading', { done: num(sent), total: num(files.length) })),
          el('button', { type: 'button', class: 'btn small', id: 'upload-cancel', onclick: () => controller.abort() }, t('common.cancel'))),
        progressBar(sent, files.length, t('images.upload_progress')));
    };
    draw();
    for (let i = 0; i < files.length; i += CHUNK) {
      const chunk = files.slice(i, i + CHUNK);
      const form = new FormData();
      chunk.forEach((e) => form.append('files', e.file, e.name));
      try {
        if (!created) {
          form.append('name', nameInput.value.trim());
          form.append('job_size', jobSize);
          form.append('open', 'true');
          const res = await api('POST', `/projects/${projectId}/tasks`, { body: form, signal: controller.signal });
          created = res.task;
          mergeReport(merged, res.report || {});
        } else {
          mergeReport(merged, await api('POST', `/projects/${projectId}/tasks/${created.id}/images`, { body: form, signal: controller.signal }));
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
        const closed = await api('PATCH', `/projects/${projectId}/tasks/${created.id}`, { json: { open: false } });
        removed = !!(closed && closed.removed); // an upload that added nothing leaves no task
      } catch (e) { /* the next task closes it */ }
      if (removed) {
        created = null;
      } else {
        nameInput.value = '';
        jobSizeInput.value = '';   // the result card says the task was made: no toast as well (one confirmation, #868)
      }
    }
    uploading = false;
    ctx.busy.delete('upload');
    const badName = !created && failure && NAME_ERRORS.has(failure.code);   // nothing was sent: the files wait for another name
    staged = badName ? files : null;
    drawStaged();
    setStage(created ? 'done' : 'form'); // nothing was created: back to the form, the report says why
    if (cancelled) toast(t('images.cancelled', { done: num(sent) }), 'info');
    if (badName) {
      showNameError(failure.message);
      nameInput.focus();
    } else {
      showReport(merged, sent < files.length, failure);
    }
    await onTasksChanged();
    if (created && mayHaveClassFolders(files)) await offerClassFolders();
  }
  /** A classification project whose new images came in class folders: preview the classes, then use them (#568). */
  async function offerClassFolders() {
    if (!ctx.project || ctx.project.task !== 'classification') return;
    let report = null;
    try {
      report = await checkClassFolders(projectId);
    } catch (err) {
      toastError(err);
    }
    if (!report || !newDlg.open) return;
    fill(classBox, classFoldersCard({
      projectId,
      report,
      onApplied: onClassesApplied,
    }));
  }

  function showReport(r, incomplete, failure = null) {
    fill(reportBox, reportCard(r, incomplete, failure, () => {
      newDlg.close();
      showTab('annotations', true);
      if (ctx.panels.annotations) ctx.panels.annotations.openFiles();
    }));
  }

  // ---- "new task" dialog (name, images per job, then the files; upload progress and report)
  const nameInput = el('input', { type: 'text', id: 'task-name', autocomplete: 'off', maxlength: '100' });  // the server's limit
  const jobSizeInput = el('input', { type: 'number', id: 'task-job-size', min: '1', step: '1', inputmode: 'numeric', 'aria-describedby': 'task-job-size-hint' });
  /* a wrong "images per job" is said under the field, not in a toast that goes away (#342) */
  const jobSizeError = el('p', { class: 'field-error', id: 'task-job-size-error', role: 'alert', hidden: true });
  const showJobSizeError = (message) => {
    jobSizeError.textContent = message || '';
    jobSizeError.hidden = !message;
    if (message) jobSizeInput.setAttribute('aria-invalid', 'true'); else jobSizeInput.removeAttribute('aria-invalid');
    jobSizeInput.setAttribute('aria-describedby', message ? 'task-job-size-hint task-job-size-error' : 'task-job-size-hint');
  };
  jobSizeInput.addEventListener('input', () => showJobSizeError(''));
  /** The images per job typed in the form: '' for none, the text when it is valid, null (with the message and the focus) when not. */
  function readJobSize() {
    const raw = jobSizeInput.value.trim();
    if (!jobSizeProblem(raw, !!(jobSizeInput.validity && jobSizeInput.validity.badInput))) { showJobSizeError(''); return raw; }
    showJobSizeError(t('tasks.job_size_invalid', { max: num(JOB_SIZE_MAX) }));
    jobSizeInput.focus();
    return null;
  }
  /* a rejected name is said once, under the field (#342); typing a new name clears it */
  const nameError = el('p', { class: 'field-error', id: 'task-name-error', role: 'alert', hidden: true });
  const showNameError = (message) => {
    nameError.textContent = message || '';
    nameError.hidden = !message;
    if (message) { nameInput.setAttribute('aria-invalid', 'true'); nameInput.setAttribute('aria-describedby', nameError.id); } else { nameInput.removeAttribute('aria-invalid'); nameInput.removeAttribute('aria-describedby'); }
  };
  nameInput.addEventListener('input', () => showNameError(''));
  const stagedBox = el('div', { class: 'staged', hidden: true });
  /* the dialog's one primary, always in its foot, off until files or frames are chosen (#868) */
  const createBtn = el('button', { type: 'button', class: 'btn primary', id: 'new-task-create', disabled: true,
    onclick: () => (mode === 'video' ? createFromVideo() : startUpload(staged)) }, t('tasks.create'));
  let stageNow = 'form';
  const imagesBox = el('div', { class: 'nt-images' }, drop, stagedBox);
  const videoBox = el('div', { class: 'nt-video', hidden: true });
  const modeBtns = {};
  const modeTabs = el('div', { class: 'tabs nt-modes', role: 'group', 'aria-label': t('tasks.new_title') },
    ...['images', 'video'].map((m) => (modeBtns[m] = el('button', { type: 'button', class: `tab${m === 'images' ? ' active' : ''}`, 'aria-pressed': m === 'images' ? 'true' : 'false', id: `nt-mode-${m}`, onclick: () => setMode(m) }, t(`video.mode_${m}`)))));
  const fieldsBox = el('div', { class: 'new-task-fields' },
    el('div', { class: 'field' }, el('label', { for: 'task-name' }, t('tasks.name')), nameInput, nameError),
    el('div', { class: 'field' },
      el('label', { for: 'task-job-size' }, t('tasks.job_size')), jobSizeInput,
      el('p', { class: 'hint', id: 'task-job-size-hint' }, t('tasks.job_size_hint')), jobSizeError));
  const formBox = el('div', { class: 'nt-form' }, modeTabs, fieldsBox, imagesBox, videoBox);
  let mode = 'images';
  function setMode(m) {
    if (uploading || vid.busy) return;
    mode = m;
    for (const k of Object.keys(modeBtns)) {
      modeBtns[k].classList.toggle('active', k === m);
      modeBtns[k].setAttribute('aria-pressed', k === m ? 'true' : 'false');
    }
    imagesBox.hidden = m !== 'images';
    videoBox.hidden = m !== 'video';
    syncCreate();
  }

  /** Shows the Create button while the form is shown, on only once it can be sent. */
  function syncCreate() {
    createBtn.hidden = stageNow !== 'form' || !vRun.hidden;
    createBtn.disabled = mode === 'video'
      ? vid.busy || !(vid.video && vid.plan && vid.plan.frames > 0)
      : uploading || !staged;
  }

  // ---- video tab
  const POLL_LOST = 3;  // failed polls in a row before the person is told and can leave
  const vid = { busy: false, xhr: null, video: null, taskMade: false, plan: null, seq: 0, timer: null, unit: 'frames', jobId: null, pollFails: 0 };
  const VIDEO_EXT = /\.(mp4|avi|mov|mkv|webm|m4v)$/i;
  const vFile = el('input', { type: 'file', class: 'sr-only', id: 'video-input', accept: '.mp4,.avi,.mov,.mkv,.webm,.m4v,video/*', tabindex: '-1' });
  const vDrop = dropZone({ id: 'video-dropzone', iconName: 'video', title: t('video.drop_title'), help: t('video.drop_help') },
    dropEntries((entries) => pickVideo(entries.length ? entries[0].file : null)),
    el('button', { type: 'button', class: 'btn', onclick: () => vFile.click() }, t('video.choose')));
  const vUp = el('div', { class: 'upload-progress', hidden: true });
  const vSel = el('div', { class: 'video-sel', hidden: true });
  const vRun = el('div', { class: 'video-run', hidden: true, 'aria-live': 'polite' });
  add(videoBox, vFile, vDrop, vUp, vSel, vRun);
  vFile.addEventListener('change', () => { pickVideo(vFile.files[0] || null); vFile.value = ''; });

  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtClock = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    return h ? `${h}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}` : `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
  };
  /** "120" -> frame 120; "1:30" or "01:02:03" -> frame at that time. null when invalid. */
  function parseFrame(text, fps) {
    const s = String(text).trim();
    if (/^\d+$/.test(s)) return Number(s);
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
    if (!m) return null;
    const sec = Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    return Math.round(sec * fps);
  }
  const vStart = el('input', { type: 'text', id: 'video-start', autocomplete: 'off', inputmode: 'text', 'aria-describedby': 'video-start-alt' });
  const vStop = el('input', { type: 'text', id: 'video-stop', autocomplete: 'off', inputmode: 'text', 'aria-describedby': 'video-stop-alt' });
  const vEvery = el('input', { type: 'number', id: 'video-every', min: '0', step: 'any', inputmode: 'decimal', value: '1' });
  const vStartAlt = el('span', { class: 'muted alt', id: 'video-start-alt' });
  const vStopAlt = el('span', { class: 'muted alt', id: 'video-stop-alt' });
  const unitBtns = {};
  const unitSwitch = el('div', { class: 'tabs', role: 'group', 'aria-label': t('video.every') },
    ...['frames', 'seconds'].map((u) => (unitBtns[u] = el('button', { type: 'button', class: `tab${u === 'frames' ? ' active' : ''}`, 'aria-pressed': u === 'frames' ? 'true' : 'false', onclick: () => setUnit(u) }, t(`video.unit_${u}`)))));
  const vInfo = el('p', { class: 'video-info muted' });
  const vSummary = el('p', { class: 'video-summary', 'aria-live': 'polite' });
  const vStrip = el('ul', { class: 'plain video-strip' });
  const vAnother = el('button', { type: 'button', class: 'btn', onclick: () => discardVideo() }, t('video.change'));
  add(vSel,
    vInfo,
    el('div', { class: 'new-task-fields' },
      el('div', { class: 'field' }, el('label', { for: 'video-start' }, t('video.start')), vStart, vStartAlt),
      el('div', { class: 'field' }, el('label', { for: 'video-stop' }, t('video.end')), vStop, vStopAlt)),
    el('div', { class: 'field video-every' },
      el('label', { for: 'video-every' }, t('video.every')),
      el('div', { class: 'video-every-row' }, vEvery, unitSwitch)),
    vSummary, vStrip,
    el('div', { class: 'drop-actions' }, vAnother));
  for (const i of [vStart, vStop, vEvery]) i.addEventListener('input', () => { i.removeAttribute('aria-invalid'); schedulePlan(); });

  function setUnit(u) {
    vid.unit = u;
    for (const k of Object.keys(unitBtns)) {
      unitBtns[k].classList.toggle('active', k === u);
      unitBtns[k].setAttribute('aria-pressed', k === u ? 'true' : 'false');
    }
    const v = vid.video;
    if (v && v.fps) {
      const cur = Number(vEvery.value);
      if (cur > 0) vEvery.value = String(u === 'seconds' ? Math.round((cur / v.fps) * 100) / 100 : Math.max(1, Math.round(cur * v.fps)));
    }
    schedulePlan();
  }

  /** Reads the form; returns the request body for the plan/create calls, or null when invalid. */
  function selection(mark) {
    const v = vid.video;
    if (!v) return null;
    const start = parseFrame(vStart.value, v.fps);
    const stop = parseFrame(vStop.value, v.fps);
    const every = Number(vEvery.value);
    const bad = [];
    if (start == null || start >= v.frames) bad.push(vStart);
    if (stop == null || stop >= v.frames || (start != null && stop < start)) bad.push(vStop);
    if (!(every > 0) || (vid.unit === 'frames' && !Number.isInteger(every))) bad.push(vEvery);
    if (mark) bad.forEach((i) => i.setAttribute('aria-invalid', 'true'));
    if (bad.length) return null;
    return vid.unit === 'seconds' ? { start, stop, every_seconds: every } : { start, stop, step: every };
  }

  function updateAlt() {
    const v = vid.video;
    const alt = (input, out) => {
      const f = parseFrame(input.value, v.fps);
      const isTime = /:/.test(input.value);
      out.textContent = f == null ? '' : isTime ? t('video.as_frame', { n: num(f) }) : t('video.as_time', { time: fmtClock(f / v.fps) });
    };
    alt(vStart, vStartAlt);
    alt(vStop, vStopAlt);
  }

  function schedulePlan() {
    if (!vid.video) return;
    updateAlt();
    clearTimeout(vid.timer);
    vid.plan = null;
    syncCreate();
    vid.timer = setTimeout(runPlan, 300);
  }

  async function runPlan() {
    const body = selection(true);
    const my = ++vid.seq;
    if (!body) { vSummary.textContent = t('video.invalid'); fill(vStrip); return; }
    try {
      const p = await api('POST', `/projects/${projectId}/videos/${vid.video.id}/plan`, { json: body });
      if (my !== vid.seq || !vid.video) return;
      vid.plan = p;
      syncCreate();
      const stepText = vid.unit === 'seconds'
        ? tn('video.every_seconds_text', Number(p.step), { s: num(Number(vEvery.value)) })
        : tn('video.every_frames_text', p.step);
      vSummary.textContent = p.frames > 0 ? tn('video.summary', p.frames, { step: stepText }) : t('video.invalid');
      drawStrip(p);
    } catch (err) {
      if (my !== vid.seq) return;
      vSummary.textContent = err.message;
      fill(vStrip);
    }
  }

  function drawStrip(p) {
    const v = vid.video;
    const k = Math.min(8, p.frames);
    const items = [];
    for (let j = 0; j < k; j++) {
      const idx = k === 1 ? p.first : p.first + p.step * Math.round((j * (p.frames - 1)) / (k - 1));
      items.push(el('li', null,
        el('img', { src: `/api/projects/${projectId}/videos/${v.id}/frame?n=${idx}&w=160`, alt: t('video.frame_alt', { n: num(idx) }), loading: 'lazy' }),
        el('span', { class: 'muted' }, fmtClock(idx / v.fps))));
    }
    fill(vStrip, ...items);
  }

  function showVideo(v) {
    vid.video = v;
    vid.taskMade = false;
    vDrop.hidden = true;
    vUp.hidden = true;
    vSel.hidden = false;
    vInfo.textContent = [fmtClock(v.duration), t('video.fps_n', { n: nf1.format(v.fps) }), `${v.width}×${v.height}`, tn('video.frames_n', v.frames)].join(' · ');
    vStart.value = '0';
    vStop.value = String(Math.max(0, v.frames - 1));
    vEvery.value = '1';
    vid.unit = 'frames';
    setUnit('frames');
    updateAlt();
    runPlan();
  }

  function pickVideo(file) {
    if (!file || vid.busy) return;
    if (!VIDEO_EXT.test(file.name)) { toast(t('video.bad_type'), 'error'); return; }
    vid.busy = true;
    vDrop.hidden = true;
    syncCreate();
    const form = new FormData();
    form.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    vid.xhr = xhr;
    const draw = (done, total) => {
      vUp.hidden = false;
      fill(vUp,
        el('div', { class: 'upload-line' },
          el('strong', null, t('video.uploading', { name: file.name })),
          el('button', { type: 'button', class: 'btn small', onclick: () => xhr.abort() }, t('common.cancel'))),
        progressBar(done, total, t('images.upload_progress')));
    };
    draw(0, 1);
    const back = () => { vid.busy = false; vid.xhr = null; vUp.hidden = true; vDrop.hidden = !!vid.video; syncCreate(); };
    xhr.upload.addEventListener('progress', (e) => { if (e.lengthComputable) draw(e.loaded, e.total); });
    xhr.addEventListener('abort', back);
    xhr.addEventListener('error', () => { back(); toast(t('common.network_error'), 'error', 10000); });
    xhr.addEventListener('load', () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
      back();
      if (xhr.status >= 200 && xhr.status < 300 && data) showVideo(data);
      else toastError(new Error(errorMessage(data, xhr.status)));
    });
    xhr.open('POST', `/api/projects/${projectId}/videos`);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.send(form);
  }

  /** Drops the uploaded video that no task uses (best effort; 409 = a task uses it). */
  async function discardVideo(quiet) {
    const v = vid.video;
    clearTimeout(vid.timer);
    vid.seq += 1;
    vid.video = null;
    vid.plan = null;
    vSel.hidden = true;
    vSummary.textContent = '';
    syncCreate();
    fill(vStrip);
    if (!quiet) vDrop.hidden = false;
    if (v && !vid.taskMade) {
      try { await api('DELETE', `/projects/${projectId}/videos/${v.id}`); } catch (e) { /* in use or already gone */ }
    }
  }

  function resetVideo() {
    if (vid.xhr) vid.xhr.abort();
    poller.stop();
    vid.busy = false;
    vid.jobId = null;
    vid.pollFails = 0;
    vRun.hidden = true;
    fill(vRun);
    modeTabs.hidden = false;
    fieldsBox.hidden = false;
    vUp.hidden = true;
    vDrop.hidden = false;
    vSel.hidden = true;
    syncCreate();
  }

  async function createFromVideo() {
    if (vid.busy || !vid.video) return;
    const sel = selection(true);
    if (!sel) return;
    const jobSize = readJobSize();
    if (jobSize == null) return;
    /** @type {Record<string, *>} */
    const body = { video: vid.video.id, name: nameInput.value.trim(), ...sel };
    if (jobSize) body.job_size = Number(jobSize);
    vid.busy = true;
    vid.taskMade = true; // from now on the server owns the video
    modeTabs.hidden = true;
    fieldsBox.hidden = true;
    vSel.hidden = true;
    vRun.hidden = false;
    syncCreate();
    closeBtn.hidden = true;
    closeX.hidden = true;
    fill(vRun, el('p', { class: 'muted' }, t('video.starting')));
    try {
      const job = await api('POST', `/projects/${projectId}/tasks/from-video`, { json: body });
      vid.jobId = job.id;
      vid.pollFails = 0;
      drawRun(job);  // the Cancel button is there from the start, not after the first poll
      poller.start();
    } catch (err) {
      vid.taskMade = false;
      showRunEnd(false, err.message);
    }
  }

  function drawRun(job) {
    fill(vRun,
      el('div', { class: 'upload-line' },
        el('strong', null, t('video.creating')),
        el('button', { type: 'button', class: 'btn small', onclick: async () => { try { await api('POST', `/jobs/${job.id}/cancel`); } catch (e) { toastError(e); } } }, t('jobs.stop'))),
      progressBar(job.done, job.total, t('video.creating')),
      job.message ? el('p', { class: 'muted job-msg' }, jobMessage(job)) : null);
  }

  /* the server does not answer: say so, and let the person leave (the job goes on and shows in the activity bar) */
  function pollLost() {
    vid.pollFails += 1;
    if (vid.pollFails >= POLL_LOST && !vRun.querySelector('.poll-lost')) {
      add(vRun, el('p', { class: 'report-line bad poll-lost', role: 'alert' }, icon('warning'), t('video.poll_lost')));
      closeBtn.textContent = t('common.close');
      closeBtn.hidden = false;
      closeX.hidden = false;
    }
  }

  async function readJob() {
    const id = vid.jobId;
    const job = await api('GET', `/jobs/${id}`);
    if (vid.jobId !== id) return false;
    if (job.status === 'queued' || job.status === 'running') {
      if (vid.pollFails >= POLL_LOST) { closeBtn.hidden = true; closeX.hidden = true; }
      vid.pollFails = 0;
      drawRun(job);
      return true;
    }
    poller.stop();
    const frames = (job.result && (job.result.frames || job.result.images)) || (vid.plan && vid.plan.frames) || 0;
    if (job.status === 'done') {
      nameInput.value = '';
      jobSizeInput.value = '';
      showRunEnd(true, tn('video.created', frames));
    } else {
      vid.taskMade = !!(job.result && job.result.task);
      showRunEnd(false, job.status === 'cancelled' ? t('video.cancelled') : job.error || tr(`job.status.${job.status}`, job.status));
    }
    await onTasksChanged();
    return false;
  }
  const poller = poll(readJob, { every: 1500, tries: Infinity, onError: pollLost });

  function showRunEnd(ok, text) {
    vid.busy = false;
    fill(vRun,
      el('p', { class: `report-line ${ok ? 'ok' : 'bad'}` }, icon(ok ? 'check' : 'warning'), text),
      ok ? null : el('div', { class: 'drop-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => {
        vRun.hidden = true; modeTabs.hidden = false; fieldsBox.hidden = false; syncCreate();
        if (vid.video) { vSel.hidden = false; schedulePlan(); } else vDrop.hidden = false;
      } }, t('video.back'))));
    if (ok) { vid.video = null; vid.taskMade = true; }
    closeBtn.textContent = t(ok ? 'common.close' : 'common.cancel');
    closeBtn.hidden = false;
    closeX.hidden = false;
  }
  const closeBtn = el('button', { type: 'button', class: 'btn', id: 'new-task-close', onclick: () => newDlg.close() }, t('common.cancel'));
  const closeX = el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => requestClose(newDlg) }, icon('close', 18));
  const newDlg = el('dialog', { class: 'dialog wide new-task-dialog', 'aria-label': t('tasks.new_title') },
    el('div', { class: 'dialog-body' },
      el('div', { class: 'dlg-head' }, el('h2', null, t('tasks.new_title')), closeX),
      formBox, progressBox, reportBox, classBox,
      el('div', { class: 'form-actions' }, closeBtn, createBtn)));
  /* a name, a job size, files or a video chosen and not sent yet: Esc, the X and Back ask first (#852) */
  guardDialog(newDlg, () => !formBox.hidden && !uploading && !(vid.jobId && poller.running) && !!(nameInput.value.trim() || jobSizeInput.value || staged || vid.video));
  newDlg.addEventListener('cancel', (e) => { // Esc must not hide a running upload: say how to stop it
    if (uploading) {
      e.preventDefault();
      const stop = document.getElementById('upload-cancel');
      if (stop) stop.focus();
      toast(t('images.upload_running'), 'info', 4000);
    } else if (vid.jobId && poller.running && vid.pollFails < POLL_LOST) e.preventDefault();
  });
  newDlg.addEventListener('close', () => {
    if (uploading) { newDlg.showModal(); return; } // a second Esc closes a dialog whose first one was refused
    // a video uploaded but never used by a task is removed again
    if (vid.jobId && poller.running) return;
    resetVideo();
    if (vid.video) discardVideo(true);
    setMode('images');
  });

  function setStage(stage) {
    stageNow = stage;
    syncCreate();
    formBox.hidden = stage !== 'form';
    progressBox.hidden = stage !== 'uploading';
    closeBtn.hidden = stage === 'uploading';
    closeBtn.textContent = t(stage === 'done' ? 'common.close' : 'common.cancel');  // "Fechar" only once something was done
    closeX.hidden = stage === 'uploading';
  }

  function drawStaged() {
    stagedBox.hidden = !staged;
    drop.hidden = !!staged;
    syncCreate();
    if (!staged) { fill(stagedBox); return; }
    fill(stagedBox,
      icon('images', 28),
      el('strong', null, tn('images.staged', staged.length)),
      el('div', { class: 'drop-actions' },
        el('button', { type: 'button', class: 'btn', onclick: () => { staged = null; drawStaged(); } }, t('images.change_files'))));
  }

  function openNewTask(entries) {
    if (!uploading && !(vid.jobId && poller.running)) {
      resetVideo();
      if (entries && entries.length) setMode('images');
      fill(reportBox);
      fill(classBox);
      const files = entries ? usable(entries) : [];
      staged = files.length ? files : null;
      drawStaged();
      setStage('form');
      nameInput.value = '';   // a form that was cancelled starts empty again (#342)
      jobSizeInput.value = '';
      showJobSizeError('');
      showNameError('');
    }
    if (!newDlg.open) newDlg.showModal();
    nameInput.focus();
  }

  return {
    nodes: [newDlg, fileInput, folderInput],
    open: openNewTask,
    setNamePlaceholder: (text) => { nameInput.placeholder = text; },
  };
}
