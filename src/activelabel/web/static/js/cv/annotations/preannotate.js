// @ts-check
/* Pre-annotation, a tab of the Annotations step: run a saved or public model on the images and review the
 * result. */
import { annotatorPath } from '../annotator/annotator_queue.js';
import { batchNote, skippedNotes } from '../annotator/review_queue.js';
import { deviceName, metricName } from '../common/names.js';
import { api, jobFailure } from '../../shell/api.js';
import { dataTable, dateCell } from '../../shell/data_table.js';
import { confirmDialog, menuButton } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { scrollToNode } from '../../shell/motion.js';
import { qualityWarning, qualityWarnings } from '../common/model_quality.js';
import { fmtMetric, nf3, num, t, tn } from '../../shell/i18n.js';
import { fmtDuration } from '../../shell/duration.js';
import { onLanguage } from '../../shell/language.js';
import { pager } from '../../shell/pager.js';
import { percent } from '../../shell/numbers.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { blockedState } from '../../shell/widgets.js';
import { queuedText } from '../../shell/queued.js';
import { chosenClasses, loadSettings, promptOf, remember, sentOptions, settingsBlock, settingsOf, settingsProblem, summaryParts, usableClasses } from './preannotate_settings.js';
import { showRunLog } from './preannotate_log.js';
import { allTasks, focusOf, jobLabel, regression, selectionTask, tk, unavailableNotes, weightsNotes } from './preannotate_texts.js';

export { promptProblem, splitPrompts } from './preannotate_settings.js';
export { textKey } from './preannotate_texts.js';

/* A saved model suggests labels for new images; a person reviews them in CVAT or FiftyOne. A regression model (#712)
   suggests values, reviewed one by one on the Images screen (or all of a task at once here).
   Three blocks, in the order of the work: pre-annotate, to review, history. */

/** The text of a model in the model list: its number and "Current" come first, so a narrow list that cuts the end
 *  of a long name still tells the models apart; the result of the model is said under the list (#338).
 *  @param {{number: number, label: string, current?: boolean}} m A saved model.
 *  @returns {string} For example "m1 (Current) · Faster R-CNN MobileNetV3 FPN". */
export function modelOptionText(m) {
  return [m.current ? `m${m.number} (${t('md.current')})` : `m${m.number}`, m.label].filter(Boolean).join(' · ');
}

/**
 * The state of the pre-annotation tab, shared by its helpers (and by preannotate_settings.js).
 * @typedef {object} PreannotateState
 * @property {{projectId: number, ctx?: {project?: {task: string, batch_teaches?: boolean}, gallerySelected?: (() => string[])|null}}} page The project page
 *   (`ctx.gallerySelected`: the images selected in the gallery).
 * @property {{changed: () => void, cvatReady?: () => boolean, reviewCvat: (taskId: number) => void, reviewFiftyone: () => void,
 *   reviewImages: (taskId: number) => void}} hooks The callbacks of the Annotations step.
 * @property {number} projectId The project.
 * @property {HTMLElement} node The tab.
 * @property {HTMLElement} live The polite live region that says a run started or was set up again.
 * @property {{model: number|null, task: number|string|null, job: number|null, scope: string, device: string, open: boolean, more: boolean,
 *   query: string, scopeSeen: boolean, syncedRun: number}} form The choices of the form. `task` is `'all'` for every task and
 *   `'selection'` for the images selected in the gallery, and `job` a job of the task (#1809); `scopeSeen`: the scope was
 *   picked for the task (it is not changed again by itself); `syncedRun`: the last run whose choices the form took.
 * @property {{key: string, done: boolean, left: number|null}} seen The form last checked with the server, whether the model already looked at all its images (#2770)
 *   and how many images a run would really look at (#3141; null before the answer).
 * @property {{sig: string, counts: *}} selection The gallery selection last counted (its ids as text) and the answer of the server
 *   for it (null before the answer or with nothing selected).
 * @property {boolean} pressing Whether a button is being pressed in the tab (the form is not drawn again until it is let go).
 * @property {boolean} pending Whether a drawing waits for the press to end.
 * @property {boolean} queued Whether a drawing waits for the event in progress to end.
 * @property {Object<string, {options: Object<string, *>, classes: string[]|null, prompts?: Object<string, string>}>} settings
 *   The settings of each model (#86), by model number: only what differs from the defaults the server describes.
 *   `options` holds values by name (a number field keeps a wrong value as typed, to show its error); `classes`
 *   null means every class of the model. Remembered in this browser, per project and model.
 * @property {*} data The last answer of the server (models, tasks, runs); null before the first read.
 * @property {string} sig The shape of what was drawn last, to skip drawing the same again.
 * @property {string} progressSig The whole answer and form at the last drawing, to change a run's line only when it moved.
 * @property {boolean} wasActive Whether a run was going at the previous read.
 * @property {number|null} seenRun The last run before this visit (runs up to it are history).
 * @property {string[]|null} devices Where the model runs (#553): the devices of the training environment, read
 *   once; auto and CPU when the environment cannot be read.
 * @property {{exists: boolean, packages: Object<string, string>}|null} environment The training environment (#1809):
 *   whether it exists and what it has installed, to say before a run what the first run installs; null until read.
 * @property {boolean|null} publicAvailable Whether the catalog has public models for this project type (asked
 *   once, only when no model is saved; null = not known yet): the empty state sends the person to Models only when
 *   it can offer one there (#342).
 * @property {{page: number, runs: object[]|null, open: boolean}} history The page of the history shown (0-based), its runs when it is not
 *   the first one (the first is `data.runs`, read with the rest) and whether the history is unfolded (#3688).
 * @property {ReturnType<typeof poll>|null} poller Reads the state while a run goes.
 * @property {() => void} redraw Draws the tab again, at once.
 */

/** The pre-annotation tab. `hooks` are the callbacks of the Annotations step: `changed()` after a run ends or
 *  is accepted or rejected, `reviewCvat(taskId)`, `reviewFiftyone()` and `reviewImages(taskId)` (regression: the
 *  suggested values are reviewed on the Images screen).
 *  @param {PreannotateState['page']} page The project page.
 *  @param {PreannotateState['hooks']} hooks The callbacks of the Annotations step.
 *  @returns {{node: HTMLElement, load: () => *, choose: (number: number) => void}} The tab, the function that reads its state and the one that opens the form on a model. */
export function preannotateBlock(page, hooks) {
  const node = el('div', { class: 'pre' });
  /** @type {PreannotateState} */
  const block = {
    page, hooks, node,
    projectId: page.projectId,
    live: el('p', { class: 'sr-only', 'aria-live': 'polite' }),
    form: { model: null, task: null, job: null, scope: 'unlabeled', device: 'auto', open: false, more: false, query: '', scopeSeen: false, syncedRun: 0 },
    selection: { sig: '', counts: null },
    seen: { key: '', done: false, left: null },
    pressing: false,
    pending: false,
    queued: false,
    settings: loadSettings(page.projectId),
    data: null,
    sig: '',
    progressSig: '',
    wasActive: false,
    seenRun: null,
    devices: null,
    environment: null,
    publicAvailable: null,
    history: { page: 0, runs: null, open: false },
    poller: null,
    redraw: null,
  };
  /* drawn once the event is over: a field changes while it loses the focus, and the focus has not reached the
     next control yet (it would be lost with the field that is replaced, #1809) */
  block.redraw = () => {
    if (block.queued) return;
    block.queued = true;
    setTimeout(() => { block.queued = false; draw(block, true); }, 0);
  };
  watchPress(block);
  onLanguage(node, () => block.redraw());   // the hints join two texts ("hint · default 5"): drawn again, not swapped
  /* when a read fails the error is shown, and a run that may still be going is asked again */
  block.poller = poll(() => read(block), { every: 2000, retry: 5000, tries: Infinity, node, onError: (err) => { toastError(err); return block.wasActive ? undefined : false; } });
  return { node, load: () => load(block), choose: (number) => choose(block, number) };
}

/** A field that loses focus when its button is pressed changes first, and its change draws the form again: the button
 *  would be gone before the click ends (#1809). While the pointer is down the drawing waits for it to be let go.
 *  @param {PreannotateState} block */
function watchPress(block) {
  const release = () => {
    window.removeEventListener('pointerup', release, true);
    window.removeEventListener('pointercancel', release, true);
    setTimeout(() => {   // after the click of the button has run
      block.pressing = false;
      if (block.pending) { block.pending = false; draw(block, true); }
    }, 0);
  };
  block.node.addEventListener('pointerdown', () => {
    block.pressing = true;
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
  }, true);
}
/** Whether the computer lists a GPU: the device hint, "automatic uses the GPU", is shown only then (#1811).
 *  @param {string[]|null} devices The device choices.
 *  @returns {boolean} True when a device other than automatic and CPU is listed. */
/** The device of a run; a model that ran on the CPU although a GPU was asked says so. */
const deviceCell = (r) => (r.device_used && r.device_used !== r.device ? `${deviceName(r.device)} · ${t('pre.device_ran_on', { device: deviceName(r.device_used) })}` : deviceName(r.device));
const hasGpu = (devices) => (devices || []).some((d) => d !== 'auto' && d !== 'cpu');
/** @param {PreannotateState} block */
function loadDevices(block) {
  if (block.devices) return;
  block.devices = ['auto', 'cpu'];
  api('GET', '/training/environment').then((env) => { block.devices = env.devices || block.devices; block.environment = { exists: !!env.exists, packages: env.packages || {} }; if (block.data) draw(block, true); }).catch(() => {});
}
/** @param {PreannotateState} block */
function loadPublic(block) {
  if (block.publicAvailable !== null) return;
  block.publicAvailable = true;   // until the answer comes, and when it cannot be read
  api('GET', `/projects/${block.projectId}/models/public-catalog`)
    .then((r) => { block.publicAvailable = (r.models || []).length > 0; if (!block.publicAvailable && block.data) draw(block, true); })
    .catch(() => {});
}
/**
 * Reads the state of the tab. While a run goes only the runs are asked (#1810: the counts of every image of every
 * task are read again when it ends).
 * @param {PreannotateState} block
 */
async function read(block) {
  loadDevices(block);
  const path = `/projects/${block.projectId}/preannotations`;
  if (block.wasActive && block.data) {
    block.data = { ...block.data, ...(await api('GET', `${path}?runs_only=true`)) };
    if (!(block.data.runs || []).some(isActiveJob)) block.data = await api('GET', path);
  } else block.data = await api('GET', path);
  await readSelection(block);
  if (block.seenRun == null) block.seenRun = ((block.data.runs || [])[0] || {}).number || 0;   // runs before this visit are history
  const active = (block.data.runs || []).some(isActiveJob);
  if (block.wasActive && !active) block.hooks.changed();
  block.wasActive = active;
  draw(block);
  return active;
}
/** @param {PreannotateState} block */
function load(block) {
  return block.poller.start();
}
/** The images selected in the gallery now (#1809).
 *  @param {PreannotateState} block
 *  @returns {string[]} Their ids; none while the gallery is not built or nothing is selected. */
function selectedImages(block) {
  const ctx = block.page.ctx;
  return ctx && ctx.gallerySelected ? ctx.gallerySelected() : [];
}
/** Asks the server what the gallery selection would fill, once for each selection (the tab reads it when it opens).
 *  @param {PreannotateState} block */
async function readSelection(block) {
  const ids = selectedImages(block);
  const sig = ids.join(',');
  if (sig === block.selection.sig) return;
  block.selection.sig = sig;
  block.selection.counts = null;
  if (!ids.length) return;
  try { block.selection.counts = await api('POST', `/projects/${block.projectId}/preannotations/selection`, { json: { images: ids } }); } catch (err) { toastError(err); }
}
/** The model, task and scope the form starts from. The scope is chosen once for a task, and not changed by itself
 *  when a run empties it; while a run goes the form shows what that run is doing (#1809).
 *  @param {PreannotateState} block */
function pickDefaults(block) {
  const models = (block.data.models || []).filter((m) => m.supported);
  if (!models.some((m) => m.number === block.form.model)) block.form.model = ((models.find((m) => m.current) || models[0]) || {}).number || null;
  const tasks = block.data.tasks || [];
  const picked = selectedImages(block).length > 0;
  if (block.form.task === selectionTask && !picked) { block.form.task = null; block.form.scopeSeen = false; }   // the selection was cleared
  if (block.form.task === allTasks && tasks.length < 2) block.form.task = null;   // every task is offered when there are several
  /* several tasks: all of them, said in the list, not the last one */
  if (block.form.task !== allTasks && block.form.task !== selectionTask && !tasks.some((x) => x.id === block.form.task)) { block.form.job = null; block.form.task = tasks.length > 1 ? allTasks : (tasks[0] || {}).id || null; block.form.scopeSeen = false; }
  const running = (block.data.runs || []).find(isActiveJob);
  const runTask = running && (running.selection ? selectionTask : running.task == null ? allTasks : running.task);
  const whole = runTask === allTasks || (runTask === selectionTask && picked);   // a selection run is shown while its images are still selected
  if (running && running.number !== block.form.syncedRun && (whole || tasks.some((x) => x.id === running.task))) {
    block.form.syncedRun = running.number;
    Object.assign(block.form, { task: runTask, job: running.job || null, scope: running.scope, scopeSeen: true });
    if (models.some((m) => m.number === running.model)) block.form.model = running.model;
  }
  const focus = focusOf(block);
  if (block.form.job && !(focus && focus.job)) block.form.job = null;   // the job is gone (the task changed)
  if (focus && !block.form.scopeSeen) {
    block.form.scopeSeen = true;
    if (!focus[block.form.scope] && focus[block.form.scope === 'unlabeled' ? 'unreviewed' : 'unlabeled']) block.form.scope = block.form.scope === 'unlabeled' ? 'unreviewed' : 'unlabeled';
  }
}
/** What the form asks the server to run: the body of Start, and of the check that tells beforehand whether it would be refused.
 *  @param {PreannotateState} block
 *  @returns {Object<string, *>} */
function runBody(block) {
  const model = (block.data.models || []).find((m) => m.number === block.form.model);
  const s = model ? settingsOf(block, model) : { options: {}, classes: null };
  const wholeProject = block.form.task === allTasks || block.form.task === selectionTask;
  const json = { model: block.form.model, task: wholeProject ? null : block.form.task, job: block.form.job, scope: block.form.scope, device: block.form.device, options: sentOptions(block, model) };
  if (block.form.task === selectionTask) json.images = selectedImages(block);
  if (s.classes) json.classes = s.classes;
  if (model && model.open_vocabulary) json.prompts = Object.fromEntries(chosenClasses(block, model).map((c) => [c, promptOf(block, model, c)]));
  return json;
}
/** Asks the server, once for each form and set of runs, whether the model already looked at every image of the choice
 *  with these settings (#2770), so Start is off before the click and says why. The answer redraws the form.
 *  @param {PreannotateState} block
 *  @param {boolean} ready Whether the form can be started at all (nothing to ask otherwise).
 *  @returns {boolean} Whether the answer for the current form is "already done". */
function alreadyDone(block, ready) {
  if (!ready) return false;
  const body = runBody(block);
  const key = JSON.stringify([body, (block.data.runs || []).map((r) => [r.number, r.status])]);
  if (key !== block.seen.key) {
    block.seen.key = key;
    block.seen.done = false;
    block.seen.left = null;
    api('POST', `/projects/${block.projectId}/preannotations/check`, { json: body })
      .then((r) => { if (block.seen.key === key && (r.already_done || Number.isInteger(r.left))) { block.seen.done = !!r.already_done; block.seen.left = r.left; block.redraw(); } })
      .catch(() => {});   // the click shows the server's reason
  }
  return block.seen.done;
}
/**
 * Starts a pre-annotation run with the form's choices, after a confirmation when suggestions are replaced.
 * @param {PreannotateState} block
 * @param {HTMLButtonElement} button The start button, disabled while the run is asked for.
 * @returns {Promise<void>}
 */
async function start(block, button) {
  const focus = focusOf(block);
  if (block.form.scope === 'unreviewed' && focus && focus.unreviewed > 0) {   // the suggestions there are replaced (#1808)
    const ok = await confirmDialog({ title: t('pre.replace_title'), text: tn(tk(block, 'pre.replace_text'), focus.unreviewed), confirmLabel: t('pre.replace_confirm'), danger: true });
    if (!ok) return;
  }
  button.disabled = true;
  try {
    await api('POST', `/projects/${block.projectId}/preannotations`, { json: runBody(block) });
    block.live.textContent = t('pre.started');
  } catch (err) { toastError(err); }
  await load(block);
  /** @type {HTMLElement|null} */ (block.node.querySelector('.pre-live button'))?.focus();   // the Start button is off now: the keyboard goes to Stop
}
/**
 * Stops a run that is going.
 * @param {PreannotateState} block
 * @param {{number: number}} run The run.
 * @returns {Promise<void>}
 */
async function cancel(block, run) {
  try { await api('POST', `/projects/${block.projectId}/preannotations/${run.number}/cancel`); } catch (err) { toastError(err); }
  await load(block);
}
/**
 * Pauses a run that is going (#3435): it stops now and keeps what it wrote; Resume goes on with the images left.
 * @param {PreannotateState} block
 * @param {{number: number}} run The running run.
 * @returns {Promise<void>}
 */
async function pauseRun(block, run) {
  try { await api('POST', `/projects/${block.projectId}/preannotations/${run.number}/pause`); } catch (err) { toastError(err); }
  await load(block);
}
/**
 * Continues a stopped run with the same number: it looks only at the images it did not reach (#3560).
 * @param {PreannotateState} block
 * @param {{number: number}} run The canceled or interrupted run.
 * @returns {Promise<void>}
 */
async function resumeRun(block, run) {
  try {
    await api('POST', `/projects/${block.projectId}/preannotations/${run.number}/resume`);
    block.live.textContent = t('pre.started');
  } catch (err) { toastError(err); }
  await load(block);
}
/**
 * Accepts the pre-annotations of a task, after a confirmation that says whether a batch teaches the model (#4072), in the
 * words of the review; the images skipped because a person gave their class are said apart (#4174).
 * @param {PreannotateState} block
 * @param {*} task The task waiting for review (id, name, unreviewed, models).
 * @returns {Promise<void>}
 */
async function acceptTask(block, task) {
  const cards = (task.models || []).map((m) => [m, (block.data.models || []).find((c) => `m${c.number}` === m && !c.public)]);
  const warn = qualityWarnings(cards.filter(([, c]) => c));   // one more line when a model of these labels is poor (#2489)
  const note = batchNote(Boolean(block.page.ctx?.project?.batch_teaches));   // the same as the question of the review (#4174)
  const ok = await confirmDialog({ title: t('pre.accept_title', { task: task.name }), text: `${tn(tk(block, 'pre.accept_text'), task.unreviewed)} ${note}`, warning: warn, confirmLabel: t('pre.accept'), danger: false });
  if (!ok) return;
  try {
    const r = await api('POST', `/projects/${block.projectId}/preannotations/accept`, { json: { task: task.id } });
    toast(tn('pre.accepted', r.images), 'success', 3500);
    const notes = skippedNotes(r.skipped || []);   // a class a person gave is kept on purpose (#4174)
    if (notes.kept) toast(notes.kept, 'info');
    if (notes.failed) toastError(new Error(notes.failed));
  } catch (err) { toastError(err); }
  block.hooks.changed();
  await load(block);
}
/** the pre-annotations of a task go, of any type (#712, #1808); the labels people made or accepted stay
 *  @param {PreannotateState} block
 *  @param {*} task The task waiting for review (id, name, unreviewed).
 *  @returns {Promise<void>} */
async function rejectTask(block, task) {
  const ok = await confirmDialog({ title: t(tk(block, 'pre.reject_title'), { task: task.name }), text: tn(tk(block, 'pre.reject_text'), task.unreviewed), confirmLabel: t('pre.reject'), danger: true });
  if (!ok) return;
  try {
    const r = await api('POST', `/projects/${block.projectId}/preannotations/reject`, { json: { task: task.id } });
    toast(tn('pre.rejected', r.images), 'success', 3500);
  } catch (err) { toastError(err); }
  block.hooks.changed();
  await load(block);
}
/** The text of the choice "the images selected in the gallery": how many, and how many of them a run would fill.
 *  @param {PreannotateState} block
 *  @returns {string} */
function selectionOption(block) {
  const counts = block.selection.counts;
  const n = counts ? counts.images : selectedImages(block).length;
  const name = tn('pre.selection', n, { n: num(n) });
  return counts ? `${name} · ${tn(tk(block, 'pre.task_unlabeled'), counts.unlabeled)}` : name;
}
/** @param {PreannotateState} block */
function formBlock(block) {
  const models = (block.data.models || []).filter((m) => m.supported);
  const tasks = block.data.tasks || [];
  const task = tasks.find((x) => x.id === block.form.task);
  const focus = focusOf(block);
  const model = models.find((m) => m.number === block.form.model);
  const n = focus ? focus[block.form.scope] || 0 : 0;
  const running = (block.data.runs || []).find(isActiveJob);
  /* a saved model that cannot pre-annotate this project is listed, disabled, and says why (#1809) */
  const gone = (block.data.models || []).filter((m) => m.why_not);
  const warning = model && !model.public ? qualityWarning(model) : '';
  const modelSel = el('select', { id: 'pre-model', class: 'tr-select', 'aria-describedby': [warning ? 'pre-model-quality' : model && model.value != null ? 'pre-model-detail' : null, model && model.open_vocabulary ? 'pre-model-open' : null, ...weightsNotes(model, block.environment).map((_, i) => `pre-model-weights-${i}`), gone.length ? 'pre-model-hint' : null].filter(Boolean).join(' ') || null, onchange: (e) => { block.form.model = Number(e.target.value); block.form.query = ''; draw(block, true); } },
    ...models.map((m) => el('option', { value: String(m.number), selected: m.number === block.form.model },
      modelOptionText(m))),
    ...gone.map((m) => el('option', { value: String(m.number), disabled: true }, `m${m.number} · ${m.label} · ${t('pre.model_missing')}`)));
  const why = unavailableNotes(gone);
  const taskSel = el('select', { id: 'pre-task', class: 'tr-select', onchange: (e) => { block.form.task = [allTasks, selectionTask].includes(e.target.value) ? e.target.value : Number(e.target.value); block.form.job = null; block.form.scopeSeen = false; draw(block, true); } },
    ...tasks.map((x) => el('option', { value: String(x.id), selected: x.id === block.form.task }, `${x.name} · ${tn(tk(block, 'pre.task_unlabeled'), x.unlabeled)}`)),
    ...(tasks.length > 1 ? [el('option', { value: allTasks, selected: block.form.task === allTasks }, `${t('pre.all_tasks')} · ${tn(tk(block, 'pre.task_unlabeled'), tasks.reduce((sum, x) => sum + x.unlabeled, 0))}`)] : []),
    ...(selectedImages(block).length ? [el('option', { value: selectionTask, selected: block.form.task === selectionTask }, selectionOption(block))] : []));
  /* a task of several jobs lets a run take one of them (#1809) */
  const jobSel = task && (task.jobs || []).length ? el('div', { class: 'field' }, el('label', { for: 'pre-job' }, t('pre.job')),
    el('select', { id: 'pre-job', class: 'tr-select', onchange: (e) => { block.form.job = e.target.value ? Number(e.target.value) : null; block.form.scopeSeen = false; draw(block, true); } },
      el('option', { value: '', selected: !block.form.job }, t('pre.job_whole')),
      ...task.jobs.map((j) => el('option', { value: String(j.n), selected: j.n === block.form.job }, `${jobLabel(j)} · ${tn(tk(block, 'pre.task_unlabeled'), j.unlabeled)}`)))) : null;
  const scopeOpt = (scope, label, count) => {
    const id = `pre-scope-${scope}`;
    const input = el('input', { type: 'radio', name: 'pre-scope', id, class: 'sr-only', checked: block.form.scope === scope, disabled: !count, onchange: () => { block.form.scope = scope; draw(block, true); } });
    return el('label', { for: id, class: `seg-opt${count ? '' : ' is-disabled'}` }, input, label, el('span', { class: 'count' }, num(count)));
  };
  const blocked = model ? settingsProblem(block, model) : null;
  const seen = alreadyDone(block, !!n && !running && !blocked && !!model);
  /* the images a run would skip (already analyzed with these settings) are not counted on the button (#3141) */
  const skipped = !seen && Number.isInteger(block.seen.left) && block.seen.left > 0 && block.seen.left < n ? n - block.seen.left : 0;
  const count = n - skipped;
  /* after a stop, the same settings go on with the images the stopped run did not reach (#3338) */
  const stopped = !running ? stoppedRun(block) : null;
  const go = el('button', { type: 'button', class: 'btn primary', id: 'pre-start', disabled: !n || !!running || !!blocked || seen, 'aria-describedby': (!n || seen) && !running ? 'pre-start-hint' : blocked ? 'pre-set-problem' : null, onclick: (e) => start(block, e.currentTarget) }, icon('wand', 16), tn(stopped && skipped ? 'pre.resume' : 'pre.start', count));
  return el('section', { class: 'pre-section', 'aria-labelledby': 'pre-h-form' },
    el('h3', { id: 'pre-h-form' }, t('pre.form_title')),
    el('p', { class: 'muted' }, t(tk(block, 'pre.form_intro'))),
    el('div', { class: 'pre-form' },
      el('div', { class: 'field' }, el('label', { for: 'pre-model' }, t('pre.model')), modelSel,
        /* a model with a poor or missing validation result: the warning, which says the result, in place of the plain result (#2489) */
        warning ? el('p', { class: 'hint model-warning', id: 'pre-model-quality', role: 'status' }, warning)
          : model && model.value != null ? el('p', { class: 'hint', id: 'pre-model-detail' }, t('pre.model_result', { metric: metricName(model.metric), value: fmtMetric(model.value) })) : null,
        /* an open-vocabulary model (#625) looks for the chosen classes by their names */
        model && model.open_vocabulary ? el('p', { class: 'hint', id: 'pre-model-open' }, t('pre.model_open_vocab')) : null,
        /* what a public model downloads and installs the first time, before it starts (#1809) */
        ...weightsNotes(model, block.environment).map((note, i) => el('p', { class: 'hint', id: `pre-model-weights-${i}` }, note)),
        gone.length ? el('div', { id: 'pre-model-hint' }, el('p', { class: 'hint' }, t('pre.model_missing_hint')), ...why.map((note) => el('p', { class: 'hint' }, note))) : null),
      el('div', { class: 'field' }, el('label', { for: 'pre-task' }, t('pre.task')), taskSel, jobSel),
      el('fieldset', { class: 'field pre-scope' }, el('legend', null, t('pre.images')),
        el('div', { class: 'seg' }, scopeOpt('unlabeled', t(tk(block, 'pre.scope_unlabeled')), focus ? focus.unlabeled : 0), scopeOpt('unreviewed', t('pre.scope_unreviewed_short'), focus ? focus.unreviewed : 0))),
      el('div', { class: 'field' }, el('label', { for: 'pre-device' }, t('tr.device_label')),
        el('select', { id: 'pre-device', class: 'tr-select', ...(hasGpu(block.devices) ? { 'aria-describedby': 'pre-device-hint' } : {}), onchange: (e) => { block.form.device = e.target.value; } },
          ...(block.devices || ['auto', 'cpu']).map((d) => el('option', { value: d, selected: d === block.form.device }, deviceName(d)))),
        hasGpu(block.devices) ? el('p', { class: 'hint', id: 'pre-device-hint' }, t('pre.device_help')) : null)),
    model ? settingsBlock(block, model) : null,
    el('div', { class: 'pre-actions' }, go, ...(running ? [liveLine(block, running)] : [lastOutcome(block), skipped ? el('p', { class: 'hint', id: 'pre-skipped-hint' }, tn('pre.start_skipped', skipped)) : null, n && !seen ? null : el('p', { class: 'hint', id: 'pre-start-hint' }, startHint(n, stopped))])));
}
/** The newest run, when it was stopped before the end and the form would go on where it stopped.
 *  @param {PreannotateState} block
 *  @returns {*} The run, or null. */
function stoppedRun(block) {
  const r = (block.data.runs || [])[0];
  return r && (r.status === 'cancelled' || (r.status === 'failed' && r.error_code === 'server_restarted')) ? r : null;
}
/** Why the start button is off: nothing to pre-annotate, or every image was already looked at with these settings;
 *  after a stop, how far the stopped run went and how many images got a suggestion (#3338).
 *  @param {number} n The images of the choice.
 *  @param {*} stopped The run stopped last, or null.
 *  @returns {string} The words. */
function startHint(n, stopped) {
  if (!n) return t('pre.start_none');
  if (!stopped) return t('error.preannotation_already_done');
  const c = stopped.counts || {};
  return tn('pre.start_stopped_done', n, { run: num(stopped.number), reached: tn('pre.kept_images', (c.images || 0) + (c.empty || 0)), found: num(c.images || 0) });
}
/** the settings a run used, in one line, and a way to fill the form with them
 *  @param {PreannotateState} block
 *  @param {*} r The run (model, options, threshold, classes, prompts).
 *  @returns {string} The settings in one line. */
function runSettings(block, r) {
  const model = (block.data.models || []).find((m) => m.number === r.model);
  const schema = model ? model.options || [] : [];
  const options = r.options || { confidence: r.threshold };
  const confidence = options.confidence != null ? options.confidence : r.threshold;
  const conf = confidence != null ? `${t('pre.threshold')} ${nf3.format(confidence)}` : null;   // a regression model has none (#712)
  const rest = summaryParts(block, options, schema.filter((o) => o.name !== 'confidence'), r.classes ? r.classes.length : null, model ? usableClasses(model).length : (r.classes || []).length);
  const prompts = Object.entries(r.prompts || {}).filter(([c, texts]) => texts.join(',') !== c).length;   // #625
  return [conf, prompts ? tn('pre.set_prompts', prompts) : null, ...rest].filter(Boolean).join(' · ') || t('pre.set_default');
}
/**
 * Fills the form with the settings of an earlier run.
 * @param {PreannotateState} block
 * @param {*} r The run to repeat.
 * @param {Object<string, *>} [override] Options that replace the ones of the run.
 * @returns {void}
 */
function repeatRun(block, r, override = {}) {
  const model = (block.data.models || []).find((m) => m.number === r.model && m.supported);
  if (!model) return;
  const options = {};
  for (const o of model.options || []) if (r.options && o.name in r.options && Number(r.options[o.name]) !== Number(o.default)) options[o.name] = r.options[o.name];
  if (!r.options && r.threshold != null && Number(r.threshold) !== Number((model.options || []).find((o) => o.name === 'confidence')?.default)) options.confidence = r.threshold;
  Object.assign(options, override);
  const usable = usableClasses(model);
  const classes = r.classes ? usable.filter((c) => r.classes.includes(c)) : null;
  block.settings[model.number] = { options, classes: classes && classes.length < usable.length ? classes : null };
  if (r.prompts) block.settings[model.number].prompts = Object.fromEntries(Object.entries(r.prompts).map(([c, texts]) => [c, texts.join(', ')]));
  remember(block);
  Object.assign(block.form, { model: model.number, job: r.job || null, scope: r.scope, open: true, ...(r.selection ? {} : { task: r.task == null ? allTasks : r.task }) });   // the images of a selection are not kept: the task stays as it is
  draw(block, true);
  block.live.textContent = t('pre.repeat_done', { n: r.number });
  const target = document.getElementById('pre-h-form');
  if (target) scrollToNode(target);
}
/** @param {PreannotateState} block */
function lastOutcome(block) {
  const r = (block.data.runs || [])[0];
  if (!r || r.status !== 'done' || r.number <= block.seenRun) return null;
  const c = r.counts || {};
  if (!c.images && c.empty && !regression(block)) return el('p', { class: 'pre-note warn' }, icon('warning', 16), t('pre.result_none_long', { v: nf3.format(r.threshold || 0) }));
  const done = el('p', { class: 'pre-note ok' }, icon('check', 16), t(tk(block, 'pre.result_done'), { images: num(c.images || 0), objects: num(c.objects || 0) }));
  /* the model was not sure enough about some images: say how many and offer to try a lower confidence (#2307) */
  const partial = partialOutcome(block, r);
  if (!c.at_limit) return partial ? el('div', { class: 'pre-outcome' }, done, partial) : done;
  /* the limit of objects per image cut some off: the person can raise it (#1809) */
  return el('div', { class: 'pre-outcome' }, done, el('p', { class: 'pre-note warn' }, icon('warning', 16), t('pre.result_at_limit', { n: num(c.at_limit), total: num((c.images || 0) + (c.empty || 0)), max: num(c.max_detections || 0) })));
}
/** The line of a run that left images without a result, with the button that fills the form with a lower confidence.
 *  @param {PreannotateState} block
 *  @param {*} r The run.
 *  @returns {HTMLElement|null} The line, or null when every image got a result (or the model has no confidence). */
function partialOutcome(block, r) {
  const c = r.counts || {};
  if (!c.images || !c.empty || r.threshold == null || regression(block)) return null;
  const lower = Math.max(0.05, Math.round(r.threshold * 50) / 100);   // half, with two decimals
  return el('p', { class: 'pre-note warn' }, icon('warning', 16),
    t('pre.result_partial', { empty: num(c.empty), total: num(c.images + c.empty), v: nf3.format(r.threshold) }), ' ',
    lower < r.threshold ? el('button', { type: 'button', class: 'btn small', 'data-act': 'repeat-lower', onclick: () => repeatRun(block, r, { confidence: lower }) }, t('pre.repeat_lower', { v: nf3.format(lower) })) : null);
}
/** What a run that is going says: waiting, preparing the environment, installing, loading the model, or how many images are done (#3570).
 *  @param {{status: string, phase?: string, message?: string, done?: number, total?: number, queue_position?: number|null}} run
 *  @returns {string} */
function liveText(run) {
  if (run.status === 'queued') return queuedText(run);
  if (run.message && run.message.startsWith('train_env_install:')) return t('md.installing', { pkg: run.message.split(':')[1] });
  if (run.message === 'weights_download') return t('pre.downloading_weights');
  if (run.phase === 'environment') return t('pre.preparing_environment');   // the first run of a project can spend a minute here: say so, so it is not stopped
  if (run.phase === 'predicting' && !run.done && !run.message) return t('pre.loading_model');
  return t('pre.running', { done: num(run.done || 0), total: num(run.total || 0) });
}
/**
 * The line of a run that is going: its words, its bar and the Stop button.
 * @param {PreannotateState} block
 * @param {*} run The run (status, done, total).
 * @returns {HTMLElement} The line.
 */
function liveLine(block, run) {
  const pct = percent(run.done, run.total);
  return el('div', { class: 'pre-live' },
    el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), el('span', { class: 'pre-live-text' }, liveText(run)),
    run.status === 'running' ? el('progress', { class: 'tr-progress', max: '100', value: String(pct), 'aria-label': t('pre.progress_of', { n: run.number }) }) : null,
    run.status === 'running' ? el('button', { type: 'button', class: 'btn small', 'data-act': 'pause', title: t('pre.pause_hint'), onclick: () => pauseRun(block, run) }, icon('pause', 14), t('tr.pause')) : null,
    el('button', { type: 'button', class: 'btn small danger-outline', onclick: () => cancel(block, run) }, t('queue.cancel')));
}
/** Changes the words and the bar of the line of a run that is going, and keeps its Stop button (a button drawn
 *  again every two seconds loses the focus of the keyboard, #1809).
 *  @param {PreannotateState} block
 *  @param {*} run
 *  @returns {boolean} False when the line has another shape and has to be drawn again. */
function updateLive(block, run) {
  const line = block.node.querySelector('.pre-live');
  const text = line && line.querySelector('.pre-live-text');
  const bar = line && line.querySelector('progress');
  if (!text || !!bar !== (run.status === 'running')) return false;
  text.textContent = liveText(run);
  if (bar) /** @type {HTMLProgressElement} */ (bar).value = run.total ? Math.round(((run.done || 0) / run.total) * 100) : 0;
  return true;
}
/** The "Review in CVAT" item of the menu: off, with the reason under it, until the CVAT login is saved.
 *  @param {PreannotateState} block
 *  @param {{id: number}} x The task. */
function cvatItem(block, x) {
  const ready = !block.hooks.cvatReady || block.hooks.cvatReady();
  return { label: t('pre.review_cvat'), disabled: !ready, reason: ready ? undefined : t('open.cvat_not_configured'), onclick: () => block.hooks.reviewCvat(x.id) };
}
/** The actions of a task waiting for review (#2281): the way to review in the app as the primary button, Accept beside
 *  it and, for the tools and the rarer Reject, a menu. A regression project (#712) reviews on the Images screen and has
 *  only three actions, so they stay as buttons (a menu of one item would hide Reject for nothing).
 *  @param {PreannotateState} block
 *  @param {*} x The task waiting for review.
 *  @returns {HTMLElement[]} The buttons. */
function reviewActions(block, x) {
  const accept = el('button', { type: 'button', class: 'btn small', onclick: () => acceptTask(block, x) }, icon('check', 14), t('pre.accept'));
  if (regression(block)) {
    return [
      el('button', { type: 'button', class: 'btn small primary', onclick: () => block.hooks.reviewImages(x.id) }, icon('images', 14), t('pre.review_images')),
      accept,
      el('button', { type: 'button', class: 'btn small danger-outline', onclick: () => rejectTask(block, x) }, icon('close', 14), t('pre.reject')),
    ];
  }
  return [
    el('a', { class: 'btn small primary pre-review-app', href: annotatorPath(block.projectId, { task: x.id }, true, 'annotations/preannotate'), 'aria-label': t('pre.review_app_aria', { name: x.name }) }, icon('edit', 14), t('pre.review_app')),
    accept,
    menuButton('more', t('tasks.actions', { name: x.name }), () => [
      cvatItem(block, x),
      { label: t('pre.review_fiftyone'), onclick: () => block.hooks.reviewFiftyone() },
      { separator: true },
      { label: t('pre.reject'), danger: true, onclick: () => rejectTask(block, x) },
    ], 'pre-review-menu'),
  ];
}
/** @param {PreannotateState} block */
function reviewBlock(block) {
  const pending = (block.data.tasks || []).filter((x) => x.unreviewed > 0);
  return el('section', { class: 'pre-section', 'aria-labelledby': 'pre-h-review' },
    el('h3', { id: 'pre-h-review' }, t('pre.review_title')),
    pending.length
      ? el('ul', { class: 'pre-review' }, ...pending.map((x) => el('li', { class: 'pre-row' },
        el('div', { class: 'pre-row-text' },
          el('strong', null, x.name),
          el('span', { class: 'muted' }, tn(tk(block, 'pre.pending'), x.unreviewed, { models: (x.models || []).join(', ') }))),
        el('div', { class: 'pre-row-actions' }, ...reviewActions(block, x)))))
      : el('p', { class: 'muted' }, t('pre.review_none')),
    pending.length ? el('p', { class: 'hint' }, t(tk(block, 'pre.review_help'))) : null);
}
/** How long a run took, from its start to its end (the environment and the weights included); null while it waits
 *  or goes on.
 *  @param {{started?: string, finished?: string}} r A pre-annotation run.
 *  @returns {number|null} The milliseconds. */
const runMs = (r) => (r.started && r.finished ? Math.max(0, Date.parse(r.finished) - Date.parse(r.started)) : null);
/** @param {PreannotateState} block */
function historyBlock(block) {
  const newest = block.data.runs || [];
  if (!newest.length) return null;
  const runs = block.history.page && block.history.runs ? block.history.runs : newest;
  const status = (r) => {
    if (isActiveJob(r)) return liveText(r);
    if (r.status === 'done') {
      const c = r.counts || {};
      if (!c.images && c.empty && r.threshold != null) return t('pre.result_none', { v: nf3.format(r.threshold) });   // the model was never that sure
      const done = t(tk(block, 'pre.result'), { images: num(c.images || 0), objects: num(c.objects || 0) });
      const parts = [done, c.replaced ? tn('pre.result_replaced', c.replaced) : null, c.at_limit ? tn('pre.limit_short', c.at_limit) : null];   // the suggestions it took away (#1808); images the limit may have cut (#1809)
      return parts.filter(Boolean).join(' · ');
    }
    if (r.status === 'failed') return `${t('tr.st_failed')}: ${r.error === 'interrupted' ? t('md.interrupted') : jobFailure(r)}`;   // the failure in the language of the page, by its code
    const kept = r.counts || {};
    const said = r.paused ? 'pre.result_paused' : 'pre.result_cancelled';   // a paused run goes on with Resume (#3435)
    if (kept.images) return t(tk(block, said), { images: tn('pre.kept_images', kept.images), objects: tn(tk(block, 'pre.kept_labels'), kept.objects || 0) });   // what a stopped run wrote stays (#1810), said as a sentence (#3214)
    return t(r.paused ? 'tr.st_paused' : 'tr.st_cancelled');
  };
  const total = block.data.runs_total ?? newest.length;
  return el('details', { class: 'pre-section pre-history', open: block.history.open, ontoggle: (/** @type {Event} */ e) => { block.history.open = /** @type {HTMLDetailsElement} */ (e.currentTarget).open; } },
    el('summary', null, t('pre.history', { n: num(total) })),
    dataTable({
      rows: runs, caption: t('pre.history', { n: num(total) }), className: 'pre-table', rowKey: (r) => String(r.number), sort: { key: 'number', dir: 'descending' },
      columns: [
        { key: 'number', label: '#', numeric: true, value: (r) => r.number },
        { key: 'model', label: t('pre.model'), secondary: true, cell: (r) => `m${r.model} · ${r.model_label || ''}` },
        { key: 'task', label: t('pre.task'), secondary: true, cell: (r) => `${r.selection ? tn('pre.selection', r.selection, { n: num(r.selection) }) : r.task == null ? t('pre.all_tasks') : r.task_name || r.task}${r.job ? ` · ${t('pre.job_n', { n: r.job })}` : ''} · ${t(r.scope === 'unlabeled' ? tk(block, 'pre.scope_unlabeled') : 'annotate.scope.preannotated')}` },
        { key: 'settings', label: t('pre.settings_col'), secondary: true, cell: (r) => el('span', { class: 'pre-wrap' }, runSettings(block, r)) },
        { key: 'outcome', label: t('pre.outcome'), cell: (r) => el('span', { class: `pre-wrap${r.status === 'failed' ? ' pre-fail' : ''}` }, status(r)) },
        { key: 'duration', label: t('tr.duration'), numeric: true, value: (r) => runMs(r), cell: (r) => (runMs(r) == null ? '—' : fmtDuration(runMs(r))) },
        { key: 'device', label: t('tr.device_label'), secondary: true, cell: (r) => (r.device ? deviceCell(r) : '—') },
        { key: 'when', label: t('pre.when'), secondary: true, cell: (r) => dateCell(r.finished || r.created) },
        { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('pre.actions')),
          cell: (r) => runActions(block, r) },
      ],
    }),
    pager({ page: block.history.page, size: HISTORY_PAGE, total, onGo: (p) => goHistory(block, p) }));
}
/** The runs a page of the history shows (the server's default page size, #3688).
 *  @type {number} */
const HISTORY_PAGE = 50;
/**
 * Shows another page of the history: the runs of that page are read, then the tab is drawn again.
 * @param {PreannotateState} block
 * @param {number} page The page (0-based); the first one is the newest runs, read with the rest of the tab.
 * @returns {Promise<void>} Once the page is shown.
 */
async function goHistory(block, page) {
  try {
    if (page) block.history.runs = (await api('GET', `/projects/${block.projectId}/preannotations?runs_only=true&limit=${HISTORY_PAGE}&offset=${page * HISTORY_PAGE}`)).runs || [];
    block.history.page = page;
    block.redraw();
  } catch (err) { toastError(err); }
}
/**
 * The actions of a run of the history (#3255): Resume (a stopped run with images left, #3560), its log and Repeat
 * with these settings in a menu, so the last column stays narrow at 1280 px; with only one of them a plain button,
 * as a menu of one item says nothing.
 * @param {PreannotateState} block
 * @param {{number: number, model: number, started?: string, left?: number}} r The run, as the server lists it.
 * @returns {HTMLElement|null} The cell content, null when the run has no action.
 */
function runActions(block, r) {
  const usable = (block.data.models || []).some((m) => m.number === r.model && m.supported);
  const going = (block.data.runs || []).some((x) => isActiveJob(x));
  const more = usable && !going && (r.left || 0) > 0
    ? { label: tn('pre.resume', r.left || 0), aria: tn('pre.resume_aria', r.left || 0, { run: r.number }), cls: 'btn small pre-continue', run: () => resumeRun(block, r) }
    : null;
  const log = r.started ? { label: t('pre.log'), aria: t('pre.log_title', { n: r.number }), cls: 'btn small', run: (/** @type {HTMLElement} */ from) => showRunLog(block.projectId, r, from) } : null;
  const repeat = usable
    ? { label: t('pre.repeat'), aria: t('pre.repeat_aria', { n: r.number }), cls: 'btn small pre-repeat', run: () => repeatRun(block, r) }
    : null;
  const items = [more, log, repeat].filter((x) => x !== null);
  if (items.length > 1) {
    const menu = menuButton('more', t('pre.run_actions', { n: r.number }), () => items.map((x) => ({ label: x.label, onclick: () => x.run(/** @type {HTMLElement} */ (menu.querySelector('button'))) })), 'pre-run-menu');
    return menu;
  }
  const one = items[0];
  return one ? el('button', { type: 'button', class: one.cls, 'aria-label': one.aria, onclick: (/** @type {Event} */ e) => one.run(/** @type {HTMLElement} */ (e.currentTarget)) }, one.label) : null;
}
/** The blocks shown without a model that can pre-annotate: the images still to review and the history (#1808).
 *  @param {PreannotateState} block
 *  @returns {Array<HTMLElement|null>} The blocks, only when there is something in them. */
function leftover(block) {
  const waiting = (block.data.tasks || []).some((x) => x.unreviewed > 0);
  return [waiting ? reviewBlock(block) : null, historyBlock(block)];
}
const FOCUSABLE = 'a[href], button, input, select, textarea, summary';
/** Where the keyboard focus is in the tab, to put it back after the tab is drawn again: the id of the element, or
 *  its place among the controls of the tab.
 *  @param {HTMLElement} node The tab.
 *  @returns {{id: string, index: number}|null} Null when the focus is elsewhere. */
function focusPlace(node) {
  const active = document.activeElement;
  if (!active || active === node || !node.contains(active)) return null;
  return { id: active.id, index: [...node.querySelectorAll(FOCUSABLE)].indexOf(active) };
}
/** @param {HTMLElement} node The tab, drawn again.
 *  @param {{id: string, index: number}|null} place What `focusPlace` saw before. */
function restoreFocus(node, place) {
  if (!place) return;
  const target = (place.id && document.getElementById(place.id)) || (place.index >= 0 ? node.querySelectorAll(FOCUSABLE)[place.index] : null);
  if (target instanceof HTMLElement) target.focus();
}
/** What decides the shape of the tab: the answer without the progress of a run that goes, and the form. A run that
 *  advances changes only its line (#1809).
 *  @param {PreannotateState} block
 *  @returns {string} */
function layoutSig(block) {
  const runs = (block.data.runs || []).map((r) => (isActiveJob(r) ? { ...r, done: 0, message: '' } : r));
  return JSON.stringify([{ ...block.data, runs }, block.form, block.selection.sig, block.selection.counts]);   // the gallery selection is part of the form
}
/** Draws only what a run in progress changes: its line and the history. Draws nothing else.
 *  @param {PreannotateState} block
 *  @returns {boolean} False when the tab has to be drawn again. */
function drawProgress(block) {
  const running = (block.data.runs || []).find(isActiveJob);
  if (!running || !updateLive(block, running)) return false;
  if (running.status === 'running' && block.live.textContent === t('pre.started')) block.live.textContent = '';   // no longer queued: the announcement would be stale
  const old = /** @type {HTMLDetailsElement|null} */ (block.node.querySelector('.pre-history'));
  if (old && !old.contains(document.activeElement)) {
    const fresh = /** @type {HTMLDetailsElement|null} */ (historyBlock(block));
    if (fresh) { fresh.open = old.open; old.replaceWith(fresh); }
  }
  return true;
}
/**
 * Draws the tab, or only its progress when nothing else changed.
 * @param {PreannotateState} block
 * @param {boolean} [force] Draw it all again even when the layout did not change.
 * @returns {void}
 */
function draw(block, force = false) {
  if (!block.data) { fill(block.node, el('p', { class: 'muted' }, t('common.loading'))); return; }
  const shape = layoutSig(block);
  if (!force && shape === block.sig) {
    if (JSON.stringify([block.data, block.form]) !== block.progressSig) { block.progressSig = JSON.stringify([block.data, block.form]); drawProgress(block); }
    return;
  }
  if (block.pressing) { block.pending = true; return; }   // a button is being pressed: it stays until the click ends
  const typing = document.activeElement && block.node.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' && /** @type {HTMLInputElement} */ (document.activeElement).type === 'number';
  if (!force && typing) { drawProgress(block); return; }   // a value being typed is not replaced
  block.sig = shape;
  block.progressSig = JSON.stringify([block.data, block.form]);
  if (!(block.data.models || []).length) {   // what waits for review and the history stay reachable (#1808)
    loadPublic(block);
    fill(block.node, blockedState({ title: t('pre.tab'), level: 3, icon: 'wand', text: t(block.publicAvailable ? 'pre.no_models' : 'pre.no_models_train') },
      block.publicAvailable ? el('a', { class: 'btn primary', href: '#models' }, t('pre.go_models')) : el('a', { class: 'btn primary', href: '#training' }, t('md.go_training'))),
    ...leftover(block));
    return;
  }
  if (!(block.data.models || []).some((m) => m.supported)) {
    fill(block.node, el('p', { class: 'report-line' }, icon('info'), t('pre.none_supported')),
      ...unavailableNotes(block.data.models).map((note) => el('p', { class: 'hint' }, note)),
      el('p', null, el('a', { href: '#models' }, t('pre.go_models'))), ...leftover(block));
    return;
  }
  pickDefaults(block);
  block.sig = layoutSig(block);
  block.progressSig = JSON.stringify([block.data, block.form]);
  if (block.live.textContent === t('pre.started') && !(block.data.runs || []).some(isActiveJob)) block.live.textContent = '';   // "queued" is not said once the run is over
  const place = focusPlace(block.node);
  fill(block.node, block.live, formBlock(block), reviewBlock(block), historyBlock(block));
  restoreFocus(block.node, place);
}
/** Opens the form on this model (the step 6 button "pre-annotate with this one").
 *  @param {PreannotateState} block
 *  @param {number} number The number of the model.
 *  @returns {void} */
function choose(block, number) { block.form.model = number; block.form.query = ''; }
