// @ts-check
/* The New task dialog: a name, the images per job, then files (or a video); upload progress and the report. */
import { checkClassFolders, classFoldersCard, mayHaveClassFolders } from './class_folders.js';
import { CHUNK, JOB_SIZE_MAX, SKIP_FILES, jobSizeProblem } from '../common/names.js';
import { dropEntries, emptyReport, mergeReport, reportCard } from './upload_report.js';
import { buildFolderForm, folderReady, importFolder, loadFolderOption } from './new_task_folder.js';
import { POLL_LOST, buildVideoForm, createFromVideo, discardVideo, loadSavedVideos, resetVideo, showNamePlaceholder } from './new_task_video.js';
import { api, apiUpload } from '../../shell/api.js';
import { durationText } from '../../shell/duration.js';
import { guardDialog, requestClose } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtBytes, num, t, tn } from '../../shell/i18n.js';
import { nameLimitNote } from '../../shell/name_limit.js';
import { toast, toastError } from '../../shell/toast.js';
import { dropZone, progressBar } from '../../shell/widgets.js';
import { can } from '../../shell/capabilities.js';

/**
 * The state of the New task dialog, shared by its helpers and by the Video tab (new_task_video.js).
 * @typedef {object} NewTaskDialog
 * @property {*} page The project page.
 * @property {() => Promise<void>} onTasksChanged Redraws the page after a task was made.
 * @property {() => Promise<void>} onClassesApplied Redraws the page after the folder names were taken as classes.
 * @property {*} ctx The context of the project page.
 * @property {number} projectId The project.
 * @property {(step: string, focus?: boolean) => void} showTab Shows a step of the page.
 * @property {() => void} syncCreate Shows the Create button, on only once the form can be sent.
 * @property {() => string|null} readJobSize The images per job typed, or null (with the message) when invalid.
 * @property {boolean} uploading Whether files are being sent.
 * @property {AbortController|null} controller Stops the upload.
 * @property {Array<{file: File, name: string}>|null} staged The files chosen, waiting for Create.
 * @property {'images'|'video'|'folder'} mode The tab of the form.
 * @property {string} stageNow `form`, `uploading` or `done`.
 * @property {HTMLInputElement} fileInput The file picker.
 * @property {HTMLInputElement} folderInput The folder picker.
 * @property {HTMLElement} progressBox The upload progress.
 * @property {HTMLElement} reportBox The report of the upload.
 * @property {HTMLElement} classBox The folder names as classes.
 * @property {HTMLElement} drop The drop zone of the files.
 * @property {HTMLInputElement} nameInput The name of the task.
 * @property {string} defaultName The name a task made from images gets when the field is left empty (its placeholder).
 * @property {string} titleKey The key of the title the button that opened the dialog named.
 * @property {HTMLElement} nameLimit The note that says how many characters the name takes.
 * @property {HTMLElement} nameError The message of a bad name.
 * @property {HTMLInputElement} jobSizeInput The images per job.
 * @property {HTMLElement} jobSizeError The message of a bad job size.
 * @property {HTMLElement} jobSizeHint What a task and a job are, for the tab shown.
 * @property {HTMLElement} stagedBox The files chosen.
 * @property {HTMLButtonElement} createBtn Create task.
 * @property {HTMLElement} imagesBox The Images tab.
 * @property {HTMLElement} videoBox The Video tab.
 * @property {Record<string, HTMLElement>} modeBtns The buttons of the tabs.
 * @property {HTMLElement} modeTabs The tabs.
 * @property {HTMLElement} fieldsBox The name and job size fields.
 * @property {HTMLElement} formBox The form.
 * @property {HTMLButtonElement} closeBtn Cancel, or Close once something was done.
 * @property {HTMLElement} heading The title of the dialog (the name of the button that opened it).
 * @property {HTMLButtonElement} closeX The X of the dialog.
 * @property {HTMLDialogElement} newDlg The dialog.
 * @property {*} poller Follows the job of the video.
 * @property {{busy: boolean, xhr: XMLHttpRequest|null, video: *, kept?: boolean, taskMade: boolean, plan: *, seq: number, timer: *, unit: string, jobId: *, pollFails: number}} vid
 *   The video: its upload, the plan of the frames and the job.
 * @property {HTMLInputElement} vFile The video picker.
 * @property {HTMLElement} vDrop The drop zone of the video.
 * @property {HTMLElement} vSaved The videos of the project no task was made from yet.
 * @property {HTMLElement} vUp The upload progress of the video.
 * @property {HTMLElement} vSel The choice of the frames.
 * @property {HTMLElement} vRun The progress of the job.
 * @property {HTMLInputElement} vStart The first frame or time.
 * @property {HTMLInputElement} vStop The last frame or time.
 * @property {HTMLInputElement} vEvery Every n frames or seconds.
 * @property {HTMLElement} vStartAlt The first frame as time, or time as frame.
 * @property {HTMLElement} vStopAlt The last frame as time, or time as frame.
 * @property {Record<string, HTMLElement>} unitBtns Frames and seconds.
 * @property {HTMLElement} unitSwitch Their switch.
 * @property {HTMLElement} vInfo Duration, fps, size and frames of the video.
 * @property {HTMLElement} vSummary How many frames the choice takes.
 * @property {HTMLElement} folderBox The Import a folder tab.
 * @property {string} fRoot The import root of the server, empty when importing by path is off.
 * @property {HTMLInputElement} fPath The path of the folder.
 * @property {HTMLElement} fHint The hint under the path.
 * @property {HTMLElement} fError The message of a bad path.
 * @property {HTMLElement} fList The list of folders of Browse.
 * @property {*} fPoller Follows the job of the import.
 * @property {string|null} fJobId The job of the import running.
 * @property {number} fFails Failed reads of the job in a row.
 * @property {(stage: string) => void} setStage Shows the form, the progress or the report.
 * @property {(message: string) => void} showNameError Says the name is the problem.
 * @property {(report: object, incomplete: boolean, failure: *, task: *) => void} showReport Shows the report card.
 * @property {HTMLElement} vStrip A preview of the frames.
 * @property {HTMLInputElement} vSimilar Skip the frames nearly equal to the last frame taken.
 * @property {HTMLElement} vSimilarHint What skipping the nearly equal frames does.
 * @property {HTMLButtonElement} vAnother Choose another video.
 */

/** Codes of the server's answers that say the name of the new task is the problem. */
const NAME_ERRORS = new Set(['task_name_empty', 'task_name_taken', 'task_name_too_long', 'control_characters']);

/**
 * Builds the dialog and the inputs that feed it.
 * @param {object} page The project page (`ctx`, `projectId`, `showTab`).
 * @param {object} hooks What the page redraws after a task was made, and after the folder names were taken as classes.
 * @param {() => Promise<void>} hooks.onTasksChanged Redraws the page after a task was made.
 * @param {() => Promise<void>} hooks.onClassesApplied Redraws the page after the folder names were taken as classes.
 * @returns {{nodes: HTMLElement[], open: function(Array<{file: File, name: string}>=, string=, ('images'|'video'|null)=): void, setNamePlaceholder: function(string): void}}
 *   The nodes to put in the page, how to open the dialog (with files already chosen, or without) and how to set
 *   the hint of the name field.
 */
export function newTaskDialog(page, { onTasksChanged, onClassesApplied }) {
  const dialog = /** @type {NewTaskDialog} */ ({ page, onTasksChanged, onClassesApplied });
  dialog.syncCreate = () => syncCreate(dialog);
  dialog.readJobSize = () => readJobSize(dialog);
  dialog.setStage = (stage) => setStage(dialog, stage);
  dialog.showNameError = (message) => showNameError(dialog, message);
  dialog.showReport = (report, incomplete, failure, task) => showReport(dialog, report, incomplete, failure, task);

  buildForm(dialog);
  buildDialog(dialog);
  guardClose(dialog);
  return {
    nodes: [dialog.newDlg, dialog.fileInput, dialog.folderInput],
    open: (entries, title = 'tasks.new_title', mode = null) => openNewTask(dialog, entries, title, mode),
    setNamePlaceholder: (text) => { dialog.defaultName = text; showNamePlaceholder(dialog); },
  };
}

/** Builds the form: the name, the images per job, the Images and Video tabs and the file pickers.
 *  @param {NewTaskDialog} dialog */
function buildForm(dialog) {
  dialog.ctx = dialog.page.ctx;
  dialog.projectId = dialog.page.projectId;
  dialog.showTab = dialog.page.showTab;
  dialog.uploading = false;
  dialog.controller = null;
  dialog.fileInput = el('input', { type: 'file', multiple: true, class: 'sr-only', id: 'file-input', 'aria-label': t('images.choose_files'), accept: 'image/*,.zip,application/zip', tabindex: '-1' });
  dialog.folderInput = el('input', { type: 'file', multiple: true, class: 'sr-only', id: 'folder-input', 'aria-label': t('images.choose_folder'), tabindex: '-1' });
  dialog.folderInput.setAttribute('webkitdirectory', '');
  dialog.folderInput.setAttribute('directory', '');
  dialog.progressBox = el('div', { class: 'upload-progress', hidden: true });
  dialog.reportBox = el('div', { class: 'report', 'aria-live': 'polite' });
  dialog.classBox = el('div', { class: 'report', 'aria-live': 'polite' }); // the folder names as classes (#568)
  dialog.staged = null; // files chosen or dropped, waiting for "Create task"
  dialog.drop = dropZone({ id: 'dropzone', iconName: 'upload', title: t('images.drop_title'), help: t('images.drop_help') },
    dropEntries((entries) => stageFiles(dialog, entries)),
    el('button', { type: 'button', class: 'btn', onclick: () => dialog.fileInput.click() }, t('images.choose_files')),
    el('button', { type: 'button', class: 'btn', onclick: () => dialog.folderInput.click() }, t('images.choose_folder')));
  dialog.fileInput.addEventListener('change', () => { stageFiles(dialog, [...dialog.fileInput.files].map((f) => ({ file: f, name: f.webkitRelativePath || f.name }))); dialog.fileInput.value = ''; });
  dialog.folderInput.addEventListener('change', () => { stageFiles(dialog, [...dialog.folderInput.files].map((f) => ({ file: f, name: f.webkitRelativePath || f.name }))); dialog.folderInput.value = ''; });
  // ---- "new task" dialog (name, images per job, then the files; upload progress and report)
  dialog.nameInput = el('input', { type: 'text', id: 'task-name', autocomplete: 'off' });
  dialog.jobSizeInput = el('input', { type: 'number', id: 'task-job-size', min: '1', step: '1', inputmode: 'numeric', 'aria-describedby': 'task-job-size-hint' });
  /* a wrong "images per job" is said under the field, not in a toast that goes away (#342) */
  dialog.jobSizeError = el('p', { class: 'field-error', id: 'task-job-size-error', role: 'alert', hidden: true });
  dialog.jobSizeInput.addEventListener('input', () => showJobSizeError(dialog, ''));
  /* a rejected name is said once, under the field (#342); typing a new name clears it */
  dialog.nameError = el('p', { class: 'field-error', id: 'task-name-error', role: 'alert', hidden: true });
  dialog.nameInput.addEventListener('input', () => showNameError(dialog, ''));
  dialog.nameLimit = nameLimitNote(dialog.nameInput);
  /* Enter in a field sends the form, as the Create button does once files are chosen */
  for (const input of [dialog.nameInput, dialog.jobSizeInput]) {
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!dialog.createBtn.disabled) dialog.createBtn.click(); } });
  }
  dialog.stagedBox = el('div', { class: 'staged', hidden: true });
  /* the dialog's one primary, always in its foot, off until files or frames are chosen (#868) */
  dialog.createBtn = el('button', { type: 'button', class: 'btn primary', id: 'new-task-create', disabled: true,
    onclick: () => createNow(dialog) }, t('tasks.create'));
  dialog.stageNow = 'form';
  dialog.imagesBox = el('div', { class: 'nt-images' }, dialog.drop, dialog.stagedBox);
  dialog.videoBox = el('div', { class: 'nt-video', hidden: true });
  dialog.folderBox = el('div', { class: 'nt-folder', hidden: true });
  dialog.modeBtns = {};
  dialog.modeTabs = el('div', { class: 'tabs nt-modes', role: 'group', 'aria-label': t('tasks.new_title') },
    ...['images', 'video', 'folder'].map((m) => (dialog.modeBtns[m] = el('button', { type: 'button', hidden: m === 'folder', class: `tab${m === 'images' ? ' active' : ''}`, 'aria-pressed': m === 'images' ? 'true' : 'false', id: `nt-mode-${m}`, onclick: () => setMode(dialog, m) }, t(`video.mode_${m}`)))));
  dialog.fieldsBox = el('div', { class: 'new-task-fields' },
    el('div', { class: 'field' }, el('label', { for: 'task-name' }, t('tasks.name')), dialog.nameInput, dialog.nameLimit, dialog.nameError),
    el('div', { class: 'field' },
      el('label', { for: 'task-job-size' }, t('tasks.job_size')), dialog.jobSizeInput,
      dialog.jobSizeHint = el('p', { class: 'hint', id: 'task-job-size-hint' }, t('tasks.job_size_hint')), dialog.jobSizeError));
  dialog.formBox = el('div', { class: 'nt-form' }, dialog.modeTabs, dialog.fieldsBox, dialog.imagesBox, dialog.videoBox, dialog.folderBox);
  dialog.mode = 'images';
}

/** Builds the dialog around the form, the Video tab included.
 *  @param {NewTaskDialog} dialog */
function buildDialog(dialog) {
  buildVideoForm(dialog);
  buildFolderForm(dialog);
  dialog.closeBtn = el('button', { type: 'button', class: 'btn', id: 'new-task-close', onclick: () => requestClose(dialog.newDlg) }, t('common.cancel'));
  dialog.closeX = el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => requestClose(dialog.newDlg) }, icon('close', 18));
  dialog.newDlg = el('dialog', { class: 'dialog wide new-task-dialog', 'aria-label': t('tasks.new_title') },
    el('div', { class: 'dialog-body' },
      el('div', { class: 'dlg-head' }, dialog.heading = el('h2', null, t('tasks.new_title')), dialog.closeX),
      dialog.formBox, dialog.progressBox, dialog.reportBox, dialog.classBox,
      el('div', { class: 'form-actions' }, dialog.closeBtn, dialog.createBtn)));
}

/** Asks before closing a form with something typed or chosen, and never hides a running upload.
 *  @param {NewTaskDialog} dialog */
function guardClose(dialog) {
  /* a name, a job size, files or a video chosen and not sent yet: Esc, the X and Back ask first (#852) */
  guardDialog(dialog.newDlg, () => !dialog.formBox.hidden && !dialog.uploading && !(dialog.vid.jobId && dialog.poller.running) && !!(dialog.nameInput.value.trim() || dialog.jobSizeInput.value || dialog.staged || dialog.vid.video || dialog.fPath.value.trim()));
  dialog.newDlg.addEventListener('cancel', (e) => { // Esc must not hide a running upload: say how to stop it
    if (dialog.uploading) {
      e.preventDefault();
      const stop = document.getElementById('upload-cancel');
      if (stop) stop.focus();
      toast(t('images.upload_running'), 'info', 4000);
    } else if (dialog.vid.jobId && dialog.poller.running && dialog.vid.pollFails < POLL_LOST) e.preventDefault();
  });
  dialog.newDlg.addEventListener('close', () => {
    if (dialog.uploading) { dialog.newDlg.showModal(); return; } // a second Esc closes a dialog whose first one was refused
    // a video uploaded but never used by a task is removed again
    if (dialog.vid.jobId && dialog.poller.running) return;
    resetVideo(dialog);
    if (dialog.vid.video) discardVideo(dialog, true);
    setMode(dialog, 'images');
  });
}

/**
 * The entries that are not files to skip (such as the system files of a folder).
 * @param {any[]} entries The entries.
 * @returns {any[]} The usable ones.
 */
function usable(entries) {
  return entries.filter((e) => !SKIP_FILES.has(e.name.split('/').pop().toLowerCase()));
}
/**
 * Chosen files wait for Create, the dialog's one primary, so the name can still be typed after them (#868).
 * @param {NewTaskDialog} dialog
 * @param {Array<{file: File, name: string}>} entries The files chosen.
 */
function stageFiles(dialog, entries) {
  const files = usable(entries);
  dialog.staged = files.length ? files : null;
  drawStaged(dialog);
  if (!dialog.newDlg.open) dialog.newDlg.showModal();
}
/**
 * Sends the files to the project (making a task of them) and shows the report.
 * @param {NewTaskDialog} dialog
 * @param {Array<{file: File, name: string}>} entries The files to send.
 * @returns {Promise<void>} Settles when the upload ended.
 */
async function startUpload(dialog, entries) {
  const files = usable(entries);
  if (!files.length || dialog.uploading) return;
  const jobSize = readJobSize(dialog);
  if (jobSize == null) return;
  dialog.uploading = true;
  dialog.ctx.busy.add('upload');
  dialog.controller = new AbortController();
  fill(dialog.reportBox);
  fill(dialog.classBox);
  if (!dialog.newDlg.open) dialog.newDlg.showModal();
  setStage(dialog, 'uploading');
  const merged = emptyReport();
  let sent = 0;
  let cancelled = false;
  let created = null; // the task made by the first chunk
  let failure = null; // why the upload stopped (a rejected name, a server error)
  const up = uploadBox(dialog, files);
  for (let i = 0; i < files.length; i += CHUNK) {
    const chunk = files.slice(i, i + CHUNK);
    const form = new FormData();
    chunk.forEach((e) => form.append('files', e.file, e.name));
    const chunkBytes = bytesOf(chunk);
    const onProgress = (/** @type {number} */ loaded, /** @type {number} */ total) => up.draw(sent, up.doneBytes + chunkBytes * Math.min(1, loaded / (total || 1)));
    try {
      if (!created) {
        form.append('name', dialog.nameInput.value.trim());
        form.append('job_size', jobSize);
        form.append('open', 'true');
        const res = await apiUpload(`/projects/${dialog.projectId}/tasks`, form, { signal: dialog.controller.signal, onProgress });
        created = res.task;
        mergeReport(merged, res.report || {});
      } else {
        mergeReport(merged, await apiUpload(`/projects/${dialog.projectId}/tasks/${created.id}/images`, form, { signal: dialog.controller.signal, onProgress }));
      }
    } catch (err) {
      if (err.name === 'AbortError') cancelled = true; else failure = err;  // the reason is shown in the result card
      break;
    }
    sent += chunk.length;
    up.doneBytes += chunkBytes;
    up.draw(sent, up.doneBytes);
  }
  if (created) {
    // close the task (its images become fixed), also after a cancel or an error: best effort
    let removed = false;
    try {
      const closed = await api('PATCH', `/projects/${dialog.projectId}/tasks/${created.id}`, { json: { open: false } });
      removed = !!(closed && closed.removed); // an upload that added nothing leaves no task
    } catch (e) { /* the next task closes it */ }
    if (removed) {
      created = null;
    } else {
      dialog.nameInput.value = '';
      dialog.jobSizeInput.value = '';   // the result card says the task was made: no toast as well (one confirmation, #868)
    }
  }
  dialog.uploading = false;
  dialog.ctx.busy.delete('upload');
  const badName = !created && failure && NAME_ERRORS.has(failure.code);   // nothing was sent: the files wait for another name
  dialog.staged = badName ? files : null;
  drawStaged(dialog);
  setStage(dialog, created ? 'done' : 'form'); // nothing was created: back to the form, the report says why
  if (cancelled) toast(tn('images.cancelled', sent), 'info');
  if (badName) {
    showNameError(dialog, failure.message);
    dialog.nameInput.focus();
  } else {
    showReport(dialog, merged, sent < files.length, failure, created);
  }
  await dialog.onTasksChanged();
  if (created && mayHaveClassFolders(files)) await offerClassFolders(dialog);
}
/**
 * The bytes of the chosen files.
 * @param {{file: File}[]} files The files.
 * @returns {number} Their sum.
 */
function bytesOf(files) {
  return files.reduce((sum, e) => sum + (e.file.size || 0), 0);
}

/**
 * What an upload says of its bytes (#2291): "12.0 MB of 98.3 MB", and the time left once it has gone two seconds and
 * sent something, at the speed so far.
 * @param {number} done The bytes sent.
 * @param {number} total The bytes of every file.
 * @param {number} elapsedMs The time since it started.
 * @returns {string} The text.
 */
export function uploadText(done, total, elapsedMs) {
  const bytes = t('images.upload_bytes', { done: fmtBytes(Math.min(done, total)), total: fmtBytes(total) });
  if (elapsedMs < 2000 || done <= 0 || done >= total) return bytes;
  const left = ((total - done) / (done / elapsedMs)) / 1000;
  return `${bytes} · ${t('images.upload_left', { time: durationText(left) })}`;
}

/**
 * The box of an upload in progress: what is sent, the bytes and the time left, Cancel and the bar of the bytes. Cancel
 * is made once, so the progress does not take the focus off it.
 * @param {NewTaskDialog} dialog The dialog.
 * @param {{name: string, file: File}[]} files The files sent.
 * @returns {{doneBytes: number, draw: (sent: number, bytes: number) => void}} The bytes of the finished chunks, and
 *   what redraws the counts.
 */
function uploadBox(dialog, files) {
  const total = bytesOf(files);
  const started = Date.now();
  const count = el('strong');
  const bytes = el('span', { class: 'muted', 'data-testid': 'upload-bytes' });
  const bar = el('div', { class: 'upload-bar' });
  dialog.progressBox.hidden = false;
  fill(dialog.progressBox,
    el('div', { class: 'upload-line' }, count, el('span', { class: 'muted', translate: 'no' }, stagedWhat(files)),
      el('button', { type: 'button', class: 'btn small', id: 'upload-cancel', onclick: () => dialog.controller.abort() }, t('images.upload_cancel'))),
    bytes, bar);
  const box = {
    doneBytes: 0,
    draw: (/** @type {number} */ sent, /** @type {number} */ done) => {
      count.textContent = tn('images.uploading', files.length, { done: num(sent) });
      bytes.textContent = uploadText(done, total, Date.now() - started);
      fill(bar, progressBar(Math.min(done, total), total || 1, t('images.upload_progress')));
    },
  };
  box.draw(0, 0);
  return box;
}
/** A classification project whose new images came in class folders: preview the classes, then use them (#568).
 *  @param {NewTaskDialog} dialog */
async function offerClassFolders(dialog) {
  if (!can(dialog.ctx.project, 'single_class')) return;
  let report = null;
  try {
    report = await checkClassFolders(dialog.projectId);
  } catch (err) {
    toastError(err);
  }
  if (!report || !dialog.newDlg.open) return;
  fill(dialog.classBox, classFoldersCard({
    projectId: dialog.projectId,
    report,
    onApplied: dialog.onClassesApplied,
  }));
}
/** Shows what the upload did, under the name of the task the images went into.
 *  @param {NewTaskDialog} dialog
 *  @param {object} r The merged report.
 *  @param {boolean} incomplete Whether the upload stopped before every file was sent.
 *  @param {*} failure Why it stopped, or null.
 *  @param {{name: string}|null} task The task the images went into, or null when none was made. */
function showReport(dialog, r, incomplete, failure = null, task = null) {
  fill(dialog.reportBox, task ? el('p', { class: 'report-task' }, t('tasks.report_in_task', { name: task.name })) : null, reportCard(r, incomplete, failure, () => {
    dialog.newDlg.close();
    dialog.showTab('annotations', true);
    if (dialog.ctx.panels.annotations) dialog.ctx.panels.annotations.openFiles();
  }));
}
/**
 * @param {NewTaskDialog} dialog
 * @param {string} [message] The message of the field, empty to clear it.
 */
function showJobSizeError(dialog, message) {
  dialog.jobSizeError.textContent = message || '';
  dialog.jobSizeError.hidden = !message;
  if (message) dialog.jobSizeInput.setAttribute('aria-invalid', 'true'); else dialog.jobSizeInput.removeAttribute('aria-invalid');
  dialog.jobSizeInput.setAttribute('aria-describedby', message ? 'task-job-size-hint task-job-size-error' : 'task-job-size-hint');
}
/**
 * The images per job typed in the form: '' for none, the text when it is valid, null (with the message and the focus) when not.
 * @param {NewTaskDialog} dialog
 * @returns {string|null} The text, or null when it is invalid.
 */
function readJobSize(dialog) {
  const raw = dialog.jobSizeInput.value.trim();
  if (!jobSizeProblem(raw, !!(dialog.jobSizeInput.validity && dialog.jobSizeInput.validity.badInput))) { showJobSizeError(dialog, ''); return raw; }
  showJobSizeError(dialog, t('tasks.job_size_invalid', { max: num(JOB_SIZE_MAX) }));
  dialog.jobSizeInput.focus();
  return null;
}
/**
 * @param {NewTaskDialog} dialog
 * @param {string} [message] The message of the field, empty to clear it.
 */
function showNameError(dialog, message) {
  dialog.nameError.textContent = message || '';
  dialog.nameError.hidden = !message;
  if (message) { dialog.nameInput.setAttribute('aria-invalid', 'true'); dialog.nameInput.setAttribute('aria-describedby', dialog.nameError.id); } else { dialog.nameInput.removeAttribute('aria-invalid'); dialog.nameInput.removeAttribute('aria-describedby'); }
}
/**
 * Shows the Images or the Video tab of the form.
 * @param {NewTaskDialog} dialog
 * @param {*} m The tab to show: `images` or `video`.
 */
function setMode(dialog, m) {
  if (dialog.uploading || dialog.vid.busy) return;
  dialog.mode = m;
  showTitle(dialog);
  showNamePlaceholder(dialog);
  for (const k of Object.keys(dialog.modeBtns)) {
    dialog.modeBtns[k].classList.toggle('active', k === m);
    dialog.modeBtns[k].setAttribute('aria-pressed', k === m ? 'true' : 'false');
  }
  dialog.imagesBox.hidden = m !== 'images';
  dialog.videoBox.hidden = m !== 'video';
  dialog.folderBox.hidden = m !== 'folder';
  dialog.jobSizeHint.textContent = t(m === 'video' ? 'tasks.job_size_hint_video' : 'tasks.job_size_hint');   // a video task is frames, not images sent (#4499)
  if (m === 'video') loadSavedVideos(dialog);
  syncCreate(dialog);
}
/** Shows the Create button while the form is shown, on only once it can be sent.
 *  @param {NewTaskDialog} dialog */
function syncCreate(dialog) {
  dialog.createBtn.hidden = dialog.stageNow !== 'form' || !dialog.vRun.hidden;
  if (dialog.mode === 'video') dialog.createBtn.disabled = dialog.vid.busy || !(dialog.vid.video && dialog.vid.plan && dialog.vid.plan.frames > 0);
  else if (dialog.mode === 'folder') dialog.createBtn.disabled = dialog.uploading || !folderReady(dialog);
  else dialog.createBtn.disabled = dialog.uploading || !dialog.staged;
}
/** What Create does on the tab shown.
 *  @param {NewTaskDialog} dialog */
function createNow(dialog) {
  if (dialog.mode === 'video') createFromVideo(dialog);
  else if (dialog.mode === 'folder') importFolder(dialog);
  else startUpload(dialog, dialog.staged);
}
/**
 * Shows the form, the progress of the upload or its report.
 * @param {NewTaskDialog} dialog
 * @param {string} stage `form`, `uploading` or `done`.
 */
function setStage(dialog, stage) {
  /* the dialog keeps the height of its form while the upload and its report follow, so it does not jump (#2291) */
  if (stage === 'uploading' && dialog.stageNow === 'form' && dialog.newDlg.offsetHeight > 0) dialog.newDlg.style.minHeight = `${dialog.newDlg.offsetHeight}px`;
  else if (stage === 'form') dialog.newDlg.style.minHeight = '';
  dialog.stageNow = stage;
  syncCreate(dialog);
  dialog.formBox.hidden = stage !== 'form';
  dialog.progressBox.hidden = stage !== 'uploading';
  dialog.closeBtn.hidden = stage === 'uploading';
  dialog.closeBtn.textContent = t(stage === 'done' ? 'common.close' : 'common.cancel');  // "Fechar" only once something was done
  dialog.closeX.hidden = stage === 'uploading';
}
/** The name (one file) or the count, and the total size, of the files waiting: "coco.zip · 98 MB".
 *  @param {Array<{file: File, name: string}>} files
 *  @returns {string} */
function stagedWhat(files) {
  const size = fmtBytes(bytesOf(files));
  return files.length === 1 ? `${files[0].name} · ${size}` : size;
}
/** @param {NewTaskDialog} dialog */
function drawStaged(dialog) {
  dialog.stagedBox.hidden = !dialog.staged;
  dialog.drop.hidden = !!dialog.staged;
  syncCreate(dialog);
  if (!dialog.staged) { fill(dialog.stagedBox); return; }
  fill(dialog.stagedBox,
    icon('images', 28),
    el('strong', null, tn('images.staged', dialog.staged.length)),
    el('span', { class: 'muted staged-what', translate: 'no' }, stagedWhat(dialog.staged)),
    el('div', { class: 'drop-actions' },
      el('button', { type: 'button', class: 'btn', onclick: () => { dialog.staged = null; drawStaged(dialog); } }, t('images.change_files'))));
}
/**
 * Writes the title of the dialog: the name of the button that opened it, "Add video" on the Video tab of "Add images"
 * (the title said "Add images" over a video, #3699).
 * @param {NewTaskDialog} dialog
 */
function showTitle(dialog) {
  const key = dialog.mode === 'video' && dialog.titleKey === 'images.add' ? 'video.add' : dialog.titleKey;
  dialog.heading.textContent = t(key);
  dialog.newDlg.setAttribute('aria-label', t(key));
}
/**
 * Opens the dialog, with the files already chosen or without.
 * @param {NewTaskDialog} dialog
 * @param {Array<{file: File, name: string}>|undefined} entries The files already chosen.
 * @param {string} title The key of the title, named as the button that opened it.
 * @param {'images'|'video'|null} [mode] The tab to open on (`video` for "Import a video", #4499), or null for the
 *   one shown last (Images when files come with it).
 */
function openNewTask(dialog, entries, title, mode = null) {
  dialog.titleKey = title;   // named as the button that opened it: "Add images" or "New task" (#1686)
  showTitle(dialog);
  if (!dialog.uploading && !(dialog.vid.jobId && dialog.poller.running)) {
    resetVideo(dialog);
    const tab = mode || (entries && entries.length ? 'images' : null);
    if (tab) setMode(dialog, tab);
    fill(dialog.reportBox);
    fill(dialog.classBox);
    const files = entries ? usable(entries) : [];
    dialog.staged = files.length ? files : null;
    drawStaged(dialog);
    setStage(dialog, 'form');
    dialog.nameInput.value = '';   // a form that was canceled starts empty again (#342)
    dialog.jobSizeInput.value = '';
    showJobSizeError(dialog, '');
    showNameError(dialog, '');
  }
  if (!dialog.newDlg.open) dialog.newDlg.showModal();
  loadFolderOption(dialog);
  dialog.nameInput.focus();
}
