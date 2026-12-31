// @ts-check
/* Step 2, Annotations: the summary of the project's labels, importing annotation files, and the tabs of
 * pre-annotation, of the next images to annotate (active learning, #149) and of the external tools. */
import { annotateTabBlock } from './annotate_tab.js';
import { valueLabel } from './attributes.js';
import { boxMasksBlock } from './box_masks.js';
import { CLASS_GOAL, classBars, classesUnderGoal } from './class_bars.js';
import { taskName } from '../common/names.js';
import { nextImagesBlock } from './next_images.js';
import { preannotateBlock } from './preannotate.js';
import { SUMMARY_TASKS, labelsPanel, taskImages } from './summary_tasks.js';
import { importCount, modeChooser, modeSummary, replaceImpact } from './import_modes.js';
import { targetMapBlock } from './target_map.js';
import { classMapBlock, foundChips } from './class_map.js';
import { nameClassesBlock, unnamedClasses } from './name_classes.js';
import { classColour } from '../common/class_colors.js';
import { ANNOTATOR_TYPES, annotatorPath } from '../annotator/annotator_queue.js';
import { annotateBlock } from '../../integrations/external.js';
import { toolName } from '../../integrations/tools.js';
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { fmtDateTime, num, t, tn, tr } from '../../shell/i18n.js';
import { readJson, removeItem, writeJson } from '../../shell/storage.js';
import { toast, toastError } from '../../shell/toast.js';
import { blockedState, dropZone, nextStep, problemRow } from '../../shell/widgets.js';
import { can } from '../../shell/capabilities.js';

/**
 * The state of the Annotations step, shared by its helpers.
 * @typedef {object} AnnotationsView
 * @property {*} page The project page (`ctx`, `projectId`, `refreshProject`, `tabsView`, `showTab`).
 * @property {*} ctx The context of the project page.
 * @property {number} projectId The project.
 * @property {() => Promise<void>} refreshProject Reads the project again.
 * @property {(step: string, title: string, tabs: object[], first: string) => *} tabsView Builds the tabs of a step.
 * @property {HTMLElement} node The panel of the step.
 * @property {*} panel What the page sees of the step: `node`, `mounted`, `mount`, `refresh`, `show`, ...
 * @property {HTMLInputElement} fileInput The hidden input of "Choose files".
 * @property {HTMLElement} reportBox Where the report of the checked files shows.
 * @property {HTMLElement} gtBox The summary of the project's annotations.
 * @property {HTMLElement} backupsBox The safety copies of the annotations.
 * @property {boolean} busy Whether files are being checked.
 * @property {*} annotate The block of the external tools (CVAT and FiftyOne).
 * @property {object[]} videoTasks The Tasks made from a video.
 * @property {string} chosenTask The id of the video Task the files are for; empty for the images.
 * @property {HTMLElement} taskBox The field to choose that Task.
 * @property {HTMLElement} drop The drop zone of the files.
 * @property {HTMLElement} chooseBtn "Choose files" of the drop zone: the primary of Import and sync unless CVAT or a FiftyOne session leads (#4095).
 * @property {string} [syncLead] What leads Import and sync, as the CVAT and FiftyOne block says.
 * @property {HTMLElement} intro The line under the title of the files panel (it says values for a regression project).
 * @property {string} lastKey The key of the last report kept in this browser.
 * @property {*} pre The pre-annotation block.
 * @property {*} masks The Masks from boxes block.
 * @property {*} summaryTasks The table of the tasks and jobs in the Summary, the way into the annotator (#4094).
 * @property {*} next The Next images block.
 * @property {*} [annTabs] The tabs of the step, once built.
 * @property {HTMLElement} [cvatPanel] The CVAT panel of the ways in, once built.
 */

/** Step 2, Annotations: builds the panel the project page mounts.
 *  @param {*} page The project page.
 *  @returns {*} The panel: `node`, `mount`, `refresh`, `show`, `openFiles`, `preannotateWith`, `reveal`. */
export function annotationsPanel(page) {
  /** @type {AnnotationsView} */
  const view = /** @type {*} */ ({ page });

  createParts(view);
  buildTabs(view);
  wirePanel(view);
  return view.panel;
}

/** the nodes of the step and its blocks (pre-annotation, masks, the annotator, the next images)
 *  @param {AnnotationsView} view */
function createParts(view) {
  view.ctx = view.page.ctx;
  view.projectId = view.page.projectId;
  view.refreshProject = view.page.refreshProject;
  view.tabsView = view.page.tabsView;
  view.node = el('section', { class: 'panel', id: 'panel-annotations', hidden: true, 'aria-labelledby': 'h-annotations' });
  view.panel = { node: view.node, mounted: false };
  view.fileInput = el('input', { type: 'file', multiple: true, class: 'sr-only', id: 'ann-input', 'aria-label': t('ann.choose'), tabindex: '-1' });
  view.reportBox = el('div', { class: 'ann-report', 'aria-live': 'polite' });
  view.gtBox = el('section', { class: 'annot-section gt-box', 'aria-label': t('ann.current') });
  view.backupsBox = el('section', { class: 'annot-section backups-box', 'aria-label': t('ann.backups_title') });
  view.busy = false;
  view.annotate = annotateBlock(view.page, (lead) => { view.syncLead = lead; markChoose(view); });
  // video tasks: files made for a video are matched to the frames of the chosen task
  view.videoTasks = [];
  view.chosenTask = '';
  view.taskBox = el('div', { class: 'field ann-task', hidden: true });
  view.chooseBtn = el('button', { type: 'button', class: 'btn primary', onclick: () => view.fileInput.click() }, t('ann.choose'));
  view.drop = dropZone({ id: 'ann-drop', iconName: 'upload', title: t('ann.drop_title'), help: t('ann.drop_help') },
    (dt) => upload(view, [...dt.files]), view.chooseBtn);
  view.fileInput.addEventListener('change', () => { upload(view, [...view.fileInput.files]); view.fileInput.value = ''; });
  /* A report whose files cannot be imported ("nothing matched") keeps no files on the server, so the server has
     nothing to give back after a reload: this browser keeps it until other files are checked (#651). */
  view.lastKey = `al-ann-report-${view.projectId}`;
  /* the classes with their counts: the biggest few, a search and "see all" when there are many; `colourOf` gives a
   * bar the color of its class, as in the gallery and the viewer (attribute values keep the accent) */
  view.pre = preannotateBlock(view.page, {
    reviewCvat: (taskId) => { view.annTabs.select('sync', false, true); view.annotate.focusCvatTask(taskId); },
    cvatReady: () => view.annotate.cvatReady(),
    reviewFiftyone: () => { view.annTabs.select('sync', false, true); view.annotate.focusScope('preannotated'); },
    reviewImages: (taskId) => { view.ctx.panels.images.showTask(taskId); view.page.showTab('images', true); },   // suggested values (#712)
    changed: () => { loadGt(view); view.refreshProject(); },
  });
  /* masks from boxes (#626): a segmentation project only; its masks are pre-annotations, reviewed above */
  view.masks = boxMasksBlock(view.page, { changed: () => { loadGt(view); view.refreshProject(); view.pre.load(); } });
  const showImages = (taskId, job) => { view.ctx.panels.images.showTask(taskId, job); view.page.showTab('images', true); };
  /* the Summary holds the table of the tasks and jobs, with its search, filter, pages, jobs and Continue: the one way into the annotator (#4094) */
  view.summaryTasks = annotateTabBlock(view.page, { compare: () => view.annTabs.select('sync', true, true), showImages });
  view.next = nextImagesBlock(view.page, {
    openImages: (ids, text) => { view.ctx.panels.images.showIds(ids, null, text); view.page.showTab('images', true); },
    showOnMap: (ids) => view.ctx.panels.curation.showPicks(ids),
    preannotate: () => view.annTabs.select('preannotate', true, true),
    train: () => view.page.showTab('training', true),
    computeMap: (button) => computeMap(view, button),
  });
}

/**
 * "Calculate map" of the rounds: starts the similarity map and shows it, where its progress is.
 * @param {AnnotationsView} view
 * @param {HTMLElement} [button] The button that was pressed (it loses the focus after the start).
 * @returns {void}
 */
function computeMap(view, button) {
  const curation = view.ctx.panels && view.ctx.panels.curation;   // the map is in Curation (#3973)
  if (!curation || !curation.compute) return;
  curation.compute(button);
  view.page.showTab('curation', true);
}

/** the tabs of the step
 *  @param {AnnotationsView} view */
function buildTabs(view) {
  /* the order of the work (#3341): what the project has with its tasks and jobs (#4094), pre-annotation, the rounds, and the ways to bring annotations in; the summary opens first */
  view.annTabs = view.tabsView('annotations', t('step.annotations'), [
    { id: 'summary', label: t('ann.tab_summary'), nodes: [view.gtBox, view.backupsBox] },
    { id: 'preannotate', label: t('pre.tab'), nodes: [view.pre.node, view.masks.node], onShow: () => { view.pre.load(); view.masks.load(); } },
    { id: 'rounds', label: t('ann.tab_rounds'), nodes: [view.next.node], onShow: () => view.next.load() },
    { id: 'sync', label: t('ann.tab_sync'), nodes: [syncPanels(view)] },
  ], 'summary');
  add(view.node,
    el('span', { id: 'h-annotations', class: 'sr-only' }, t('step.annotations')),
    view.annTabs.node);
}

/** what the project page calls on the panel: mount, refresh, show and the ways in from elsewhere
 *  @param {AnnotationsView} view */
function wirePanel(view) {
  view.panel.mount = () => {
    placeTabs(view);
    const reading = Promise.allSettled([loadGt(view), loadVideoTasks(view), loadPending(view)]);
    const loaded = view.annotate.mount();
    /* the link of the FiftyOne button "Enviar ao ActiveLabel" (#703): ?review=<session> opens that session's card */
    const review = new URLSearchParams(window.location.search).get('review');
    if (review) loaded.then(() => view.panel.reveal(review));
    return Promise.allSettled([reading, loaded]);   // a skeleton shows until the step has read its data (#1103)
  };
  view.panel.refresh = () => { placeTabs(view); loadGt(view); loadVideoTasks(view); view.annotate.refresh(); };
  view.panel.show = view.annotate.show;
  /* from step 1, after a zip with annotation files: open "Load files" on the report the server kept for them */
  view.panel.openFiles = () => {
    view.annTabs.select('sync', true);
    history.replaceState(null, '', '#annotations/sync');   // the step was opened on the tab left before: the address names this one
    loadPending(view, true);
  };
  /* a finished activity opens the tab it belongs to, then its card */
  view.panel.preannotateWith = (number) => {
    view.pre.choose(number);
    view.annTabs.select('preannotate');
    history.replaceState(null, '', '#annotations/preannotate');   // the step was opened on the tab left before: the address names this one
  };
  view.panel.reveal = (sessionId) => { view.annTabs.select('sync'); view.annotate.reveal(sessionId); };
}

/** numbers per image: CVAT has no place for them, so a regression project has no CVAT tab (#619); the project is read after the panels are built
 *  @param {AnnotationsView} view */
function withoutCvat(view) {
  return !!view.ctx.project && !can(view.ctx.project, 'cvat');
}
/**
 * Makes "Choose files" the one primary of Import and sync only while importing files leads: the comparison with CVAT
 * leads once its login is saved, and a FiftyOne session waiting for its next step leads before both (#4095).
 * @param {AnnotationsView} view
 * @returns {void}
 */
function markChoose(view) {
  const lead = view.syncLead || 'files';
  view.chooseBtn.classList.toggle('primary', lead === 'files' || (lead === 'cvat' && withoutCvat(view)));
}
/** @param {AnnotationsView} view */
function drawTask(view) {
  view.taskBox.hidden = !view.videoTasks.length;
  if (!view.videoTasks.length) return;
  /* "Project images" by default: a chosen task matches YOLO and COCO by frame number, so labels of the project's
     images would land on video frames; the server already uses the only video task for CVAT video and MOT */
  if (!view.videoTasks.some((x) => String(x.id) === view.chosenTask)) view.chosenTask = '';
  fill(view.taskBox,
    el('label', { for: 'ann-task' }, t('ann.for_task')),
    el('select', { id: 'ann-task', onchange: (e) => { view.chosenTask = e.target.value; } },
      el('option', { value: '', selected: view.chosenTask === '' }, t('ann.task_images')),
      ...view.videoTasks.map((x) => el('option', { value: String(x.id), selected: String(x.id) === view.chosenTask }, x.name))));
}
/** @param {AnnotationsView} view */
async function loadVideoTasks(view) {
  try {
    view.videoTasks = ((await api('GET', `/projects/${view.projectId}/tasks`)).tasks || []).filter((x) => x.source && x.source.video);
  } catch (err) { view.videoTasks = []; }
  drawTask(view);
}
/**
 * Sends the chosen files to be checked and shows the report.
 * @param {AnnotationsView} view
 * @param {File[]} files The files chosen or dropped.
 * @returns {Promise<void>}
 */
async function upload(view, files) {
  if (!files.length || view.busy) return;
  view.busy = true;
  fill(view.reportBox, el('p', { class: 'muted' }, t('ann.checking')));
  const form = new FormData();
  files.forEach((f) => form.append('files', f, f.webkitRelativePath || f.name));
  if (view.chosenTask) form.append('task', view.chosenTask);
  try {
    const report = await api('POST', `/projects/${view.projectId}/annotations`, { body: form });
    keepLast(view, report);
    renderValidation(view, report);
  } catch (err) {
    fill(view.reportBox);
    view.drop.hidden = false;
    toastError(err);
  } finally {
    view.busy = false;
  }
}
/**
 * Keeps the last report of a check in the session, or forgets it when it was applied.
 * @param {AnnotationsView} view
 * @param {*} report The report of the check, or null to forget the kept one.
 * @returns {void}
 */
function keepLast(view, report) {
  if (report && !report.can_import) writeJson(view.lastKey, report, 'session');
  else removeItem(view.lastKey, 'session');   // storage off: the report is simply not kept
}
/** @param {AnnotationsView} view */
function lastKept(view) {
  return readJson(view.lastKey, null, 'session');
}
/**
 * the report of a check not yet applied or discarded comes back after a reload of the page
 * @param {AnnotationsView} view
 * @param {boolean} [force] Show it even when the report box is not empty.
 * @returns {Promise<void>}
 */
async function loadPending(view, force = false) {
  if (view.busy || (!force && view.reportBox.childNodes.length)) return;
  let report = null;
  try {
    ({ report } = await api('GET', `/projects/${view.projectId}/annotations/pending`));
  } catch (err) { /* no report to show */ }
  report = report || lastKept(view);
  if (report && !view.busy && (force || !view.reportBox.childNodes.length)) renderValidation(view, report);
}
/**
 * One number of the import report as a stat tile (#867)
 * @param {string} label What is counted.
 * @param {number} value The count.
 * @returns {HTMLElement} The tile.
 */
function factTile(label, value) {
  return el('div', { class: 'stat-tile' }, el('dd', null, num(value || 0)), el('dt', null, label));
}
/** The line under the title of the report: whether the files are of the task of the project.
 *  @param {*} report The report of the check. @param {string} proj The task of the project.
 *  @returns {string} The sentence (empty when the problem list already says there is nothing). */
function taskLineOf(report, proj) {
  const found = report.inferred_task;
  const saysNoLabels = (report.problems || []).some((p) => p.code === 'no_labels');   // the problem list already says it (#1685)
  if (!found) return saysNoLabels ? '' : t('problem.no_labels');
  if (found === proj) return t('ann.task_same', { task: taskName(found) });
  return t('ann.task_diff', { found: taskName(found), project: taskName(proj) });
}
/**
 * Shows the report of a check, with what can be applied.
 * @param {AnnotationsView} view
 * @param {*} report The report of the check (counts, classes, problems, token, ...).
 * @returns {void}
 */
function renderValidation(view, report) {
  view.drop.hidden = true;  // the report takes its place; "choose other files" is in the report
  view.ctx.pendingAnnotations = report.token ? report : null;  // the other steps warn about it until it is decided (#1686)
  const found = report.inferred_task;
  const proj = view.ctx.project.task;
  const targets = can(view.ctx.project, 'numeric_targets');
  const counts = report.counts || {};
  const hasExisting = ((view.ctx.project.counts || {}).annotated || 0) > 0;

  const taskLine = taskLineOf(report, proj);

  const perClass = counts.labels_per_class || {};
  /* a class the file names but never uses (a COCO category list, say) is not listed with a 0 (#651) */
  const named = report.classes_found || [];
  const classes = named.filter((c) => (perClass[c] || 0) > 0);
  const unused = named.length - classes.length;
  const fresh = new Set(report.classes_new || []);

  /* the table of the targets already says which ones the project lacks (#2356) */
  const problems = (report.problems || []).filter((p) => !(targets && p.code === 'target_unknown'));
  const optionMeta = {
    import: { label: t('option.import'), help: t(targets ? 'option.import.help_values' : 'option.import.help'), primary: true },
    change_task_and_import: { label: t('option.change_task_and_import', { task: taskName(found) }), help: t('option.change_task_and_import.help', { task: taskName(found) }) },
    convert_and_import: { label: t('option.convert_and_import', { task: taskName(proj) }), help: t('option.convert_and_import.help', { task: taskName(proj) }) },
    discard: { label: t('option.discard'), help: t('option.discard.help') },
  };
  const options = (report.options || []).filter((o) => optionMeta[o]);
  const needsMode = (o) => o !== 'discard' && hasExisting;
  const nothing = !(counts.labels_total > 0);  // nothing the project could use: the way on is another file
  const other = el('button', { type: 'button', class: `btn${nothing ? ' primary' : ' small'}`, 'data-action': 'other', onclick: () => view.fileInput.click() }, t('ann.choose_other'));

  /* the text next to Import follows the mode chosen, with what it would do to the project (#1684) */
  const importHelp = el('span', { class: 'muted', 'data-role': 'import-help' }, optionMeta.import.help);
  /* regression: the columns that are not targets of the project, each mapped to one of them or added (#1771);
   * the other tasks: the classes the project does not have, each mapped to one of its classes or added (#2155) */
  let asked = 0;  // the newest preview wins when two answers cross
  const remap = async (/** @type {{targets?: Record<string, string>, classes?: Record<string, string>}} */ chosen) => {
    if (!hasExisting) return;  // the counts of the modes are only shown over existing annotations
    const mine = ++asked;
    try {
      const previews = await api('POST', `/projects/${view.projectId}/annotations/${report.token}/previews`, { json: chosen });
      if (mine !== asked) return;
      Object.assign(report, previews);  // the counts of the modes and the line beside Import follow the mapping
      modes.update();
      importHelp.textContent = modeSummary(report, modes.mode(), targets);
      gate();
    } catch (err) { if (mine === asked) toastError(err); }
  };
  const targetMap = targetMapBlock(targets ? report.targets_found : {}, report.targets_unknown, view.ctx.project.classes || [], (chosen) => remap({ targets: chosen }));
  const chips = foundChips(classes, perClass, fresh, report.classes_merged || {});
  const projectClasses = new Set((view.ctx.project.classes || []).map((c) => c.toLowerCase()));
  const naming = nameClassesBlock(!targets && (report.problems || []).some((p) => p.code === 'missing_class_names')
    ? unnamedClasses(classes.filter((c) => !projectClasses.has(c.toLowerCase())), perClass) : [], perClass);   // files without class names (#2359)
  const classMap = classMapBlock(classes.filter((c) => fresh.has(c)), perClass, targets ? [] : view.ctx.project.classes || [],
    (chosen) => { chips.mark(chosen); naming.skip(chosen); remap({ classes: chosen }); });
  const mapping = () => ({ targets: targetMap.value(), classes: classMap.value(), names: naming.value() });
  const modes = modeChooser(report, (m) => { importHelp.textContent = hasExisting ? modeSummary(report, m, targets) : optionMeta.import.help; gate(); }, targets);
  if (hasExisting) importHelp.textContent = modeSummary(report, modes.mode(), targets);
  if (Object.keys(classMap.value()).length) { chips.mark(classMap.value()); naming.skip(classMap.value()); remap({ classes: classMap.value() }); }   // a default choice counts as a choice

  /* Import has nothing to write in the mode chosen (every value is already there, say): it stays off, and the
   * line beside it says why (#2356). Replace still removes the current ones, so it can be run. */
  const buttons = Object.fromEntries(options.map((o) => [o, el('button', { type: 'button', class: `btn ${optionMeta[o].primary ? 'primary' : o === 'discard' ? 'danger-outline' : ''}`, 'data-action': o,
    onclick: (e) => apply(view, report, o, needsMode(o) ? modes.mode() : 'replace', e.currentTarget, mapping()) }, optionMeta[o].label)]));
  const gate = () => {
    const mode = modes.mode();
    if (buttons.import) buttons.import.disabled = hasExisting && importCount(report, mode) === 0 && !(mode === 'replace' && (report.replacement || {}).labels_removed > 0);
  };
  const optionList = el('ul', { class: 'options' },
    nothing ? el('li', null, other, el('span', { class: 'muted' }, t('ann.nothing_usable'))) : null,
    ...options.map((o) => el('li', null, buttons[o], o === 'import' ? importHelp : el('span', { class: 'muted' }, optionMeta[o].help))));
  gate();

  fill(view.reportBox,
    el('div', { class: 'card report-card' },
      el('div', { class: 'row-between' }, el('h3', null, t('ann.report_title')), nothing ? null : other),
      el('p', { class: 'task-line' }, el('span', { class: 'badge' }, tr(`format.${report.format}`, report.format || '?')), ' ', taskLine),
      nothing ? null : el('dl', { class: 'stat-tiles' },
        factTile(t('ann.matched'), counts.images_matched),
        factTile(t(targets ? 'ann.unlabeled_values' : 'ann.unlabeled'), counts.images_without_labels),
        factTile(t(targets ? 'ann.labels_values' : 'ann.labels'), counts.labels_total)),
      /* the problems below already say it when a problem row covers the unmatched entries */
      report.unmatched && report.unmatched.count && !(report.problems || []).some((p) => p.code === 'unmatched_entries' || p.code === 'no_images_matched')
        ? el('p', { class: 'muted' }, tn('ann.unmatched', report.unmatched.count))
        : null,
      nothing || targets ? null : el('h4', null, t('ann.classes_found')),
      nothing || targets ? null : classes.length ? chips.node : el('p', { class: 'muted' }, t('ann.no_classes')),
      nothing || !unused ? null : el('p', { class: 'hint' }, tn(targets ? 'ann.targets_unused' : 'ann.classes_unused', unused)),
      /* a project with no classes yet creates them all: the preview says how many, as the result will */
      nothing || targets || (view.ctx.project.classes || []).length || !classes.length ? null
        : el('p', { class: 'hint', 'data-role': 'class-map-summary' }, tn('ann.class_map_created', classes.length)),
      el('h4', null, t('ann.problems')),
      problems.length
        ? el('ul', { class: 'plain problems' }, ...problems.map(problemRow))
        : el('p', { class: 'report-line ok' }, icon('check'), t('ann.no_problems')),
      nothing ? null : targetMap.node,
      nothing ? null : naming.node,
      nothing ? null : classMap.node,
      el('h4', null, t('ann.what_now')),
      options.some(needsMode) ? modes.node : null,
      optionList));
}
/** Replace removes the current annotations: say how many and ask first (a safety copy is made).
 *  @param {*} report The report of the check.
 *  @param {boolean} values Regression: say values.
 *  @returns {Promise<boolean>} True when the person confirmed. */
function confirmReplace(report, values) {
  return confirmDialog({ title: t(values ? 'ann.replace_title_values' : 'ann.replace_title'), text: `${replaceImpact(report, values)} ${t('ann.replace_backup')}`, confirmLabel: t('ann.mode_replace') });
}
/** Import (or discard) the checked files as the person chose.
 *  @param {AnnotationsView} view
 *  @param {*} report The report of the check.
 *  @param {string} action The option chosen.
 *  @param {string} mode `merge`, `add`, `update` (regression) or `replace`.
 *  @param {HTMLButtonElement} [button] The button that was used.
 *  @param {{targets?: Record<string, string>, classes?: Record<string, string>, names?: Record<string, string>}} [mapping]
 *    `{target of the file: target of the project}` (regression), `{class of the file: class of the project}` (#2155)
 *    and `{class without a name: name typed}` (#2359); only the chosen ones are sent. */
async function apply(view, report, action, mode, button, mapping = {}) {
  const hasExisting = ((view.ctx.project.counts || {}).annotated || 0) > 0;
  if (action !== 'discard' && hasExisting && mode === 'replace' && !(await confirmReplace(report, can(view.ctx.project, 'numeric_targets')))) { if (button) button.blur(); return; }
  const all = view.reportBox.querySelectorAll('button');
  all.forEach((b) => { b.disabled = true; });
  try {
    if (action === 'discard') {
      await api('DELETE', `/projects/${view.projectId}/annotations/${report.token}`);
      keepLast(view, null);
      view.ctx.pendingAnnotations = null;
      fill(view.reportBox, el('p', { class: 'report-line ok' }, icon('check'), t('ann.discarded')));
      view.drop.hidden = false;
      return;
    }
    const chosen = Object.fromEntries(Object.entries(mapping).filter(([, v]) => v && Object.keys(v).length));
    const summary = await api('POST', `/projects/${view.projectId}/annotations/${report.token}/apply`, { json: { action, mode, ...chosen } });
    renderSummary(view, summary || {}, report);
    view.drop.hidden = false;
    await view.refreshProject();
    loadGt(view);
  } catch (err) {
    all.forEach((b) => { b.disabled = false; });
    toastError(err);
  }
  if (button) button.blur();
}
/** The tiles of the summary that say "values" and "targets" in a regression project. */
const VALUE_WORDS = ['images_imported', 'labels_imported', 'images_kept', 'classes_added'];
/**
 * Shows what the import did, after the person applied the report.
 * @param {AnnotationsView} view
 * @param {*} s The summary that the server answers (counts, class map, problems).
 * @param {*} report The report that was applied.
 * @returns {void}
 */
function renderSummary(view, s, report) {
  const values = can(view.ctx.project, 'numeric_targets');   // regression: values and targets, not annotations and classes (#2356)
  /* what the person needs to know, in plain words; zero counts of optional facts are left out */
  const always = ['images_imported', 'labels_imported'];
  const optional = ['images_kept', 'converted', 'classes_added', 'problems'];
  const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);
  const lines = [...always, ...optional]
    .filter((k) => k in s && (always.includes(k) || count(s[k]) > 0))
    .map((k) => factTile(t(`summary.${k}${values && VALUE_WORDS.includes(k) ? '_values' : ''}`), count(s[k])));
  fill(view.reportBox, el('div', { class: 'card report-card' },
    el('p', { class: 'report-line ok' }, icon('check'), el('strong', null, t(values ? 'ann.applied_values' : 'ann.applied'))),
    lines.length ? el('dl', { class: 'stat-tiles' }, ...lines) : null,
    /* the ids of the file are not the positions of the project's classes: say which class each id became */
    (s.class_map || []).length ? el('div', { class: 'class-map' },
      el('p', { class: 'muted' }, t('summary.class_map')),
      el('ul', { class: 'plain' }, ...s.class_map.map((row) => el('li', null, `${row.id} → ${row.class}`)))) : null,
    /* the problems of the check stay in view: the summary counts them and points here */
    (report.problems || []).length ? el('ul', { class: 'plain problems' }, ...report.problems.map(problemRow)) : null,
    /* the way on: see what came in, or check it */
    el('div', { class: 'row-actions' },
      el('button', { type: 'button', class: 'btn', 'data-act': 'after-images', onclick: () => view.page.showTab('images', true) }, t('ann.after_images')),
      el('button', { type: 'button', class: 'btn', 'data-act': 'after-curation', onclick: () => view.page.showTab('curation', true) }, t('ann.after_curation')))));
}
/** the safety copies of the annotations: a closed list under the summary, each with Restore
 *  @param {AnnotationsView} view */
async function loadBackups(view) {
  let items = [];
  try {
    items = ((await api('GET', `/projects/${view.projectId}/annotations/backups`)) || {}).items || [];
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
  if (!items.length) { fill(view.backupsBox); return; }
  const restore = async (copy, button) => {
    const when = fmtDateTime(copy.created);
    const ok = await confirmDialog({ title: t('ann.backup_restore_title'), text: t('ann.backup_restore_text', { when }), confirmLabel: t('ann.backup_restore'), danger: false });
    if (!ok) return;
    button.disabled = true;
    try {
      await api('POST', `/projects/${view.projectId}/annotations/backups/${encodeURIComponent(copy.name)}/restore`);
      toast(t('ann.backup_restored', { when }), 'success');
      view.refreshProject();
      loadGt(view);
    } catch (err) {
      button.disabled = false;
      toastError(err);
    }
  };
  const row = (copy) => el('li', { class: 'backup-row' },
    el('time', { class: 'backup-when', datetime: copy.created, title: copy.created }, fmtDateTime(copy.created)),
    el('span', { class: 'muted' }, copy.reason ? t(`ann.backup_reason_${copy.reason}`) : t('ann.backup_reason_unknown')),
    el('span', { class: 'muted' }, copy.valid ? `${tn('ann.backup_images', copy.images)}, ${tn('ann.backup_labels', copy.labels)}` : t('ann.backup_unreadable')),
    copy.valid ? el('button', { type: 'button', class: 'btn small', onclick: (e) => restore(copy, e.currentTarget) }, t('ann.backup_restore')) : null);
  fill(view.backupsBox, el('details', { class: 'backups' },
    el('summary', null, tn('ann.backups_summary', items.length)),
    el('p', { class: 'muted' }, t('ann.backups_help')),
    el('ul', { class: 'plain backup-list' }, ...items.map(row))));
}
/** @param {AnnotationsView} view */
async function loadGt(view) {
  loadBackups(view);
  /** @type {any} */
  let data;
  const reading = readTasks(view);
  try {
    data = await api('GET', `/projects/${view.projectId}/annotations`);
  } catch (err) {
    fill(view.gtBox);
    if (err.status !== 404) toastError(err);
    return;
  }
  data = data || {};
  const classes = Object.entries(data.labels_per_class || {}).map(([name, count]) => ({ name, count }));
  const labels = data.labels_total || 0;
  const images = data.images_annotated || 0;   // with objects
  const emptyImages = data.images_empty || 0;   // reviewed with no objects: annotated too
  const waitingReview = data.images_preannotated || 0;   // pre-annotations are counted apart until reviewed
  const drawing = data.images_in_progress || 0;   // in progress in the annotator: neither annotated nor not annotated (#3671)
  /* pre-annotations waiting for review are the step's next action (#336): one primary button opens Pre-annotate, the tile
     and the Labels panel only count them (#3958) */
  const waitingNote = waitingReview ? el('div', { class: 'review-line' },
    el('p', { class: 'report-line' }, icon('info'), tn('ann.to_review', waitingReview)),
    el('button', { type: 'button', class: 'btn primary', 'data-act': 'review', onclick: () => view.annTabs.select('preannotate', true, true) },
      tn('ann.review_n', waitingReview))) : null;
  if (!images && !labels && !emptyImages && !drawing) {
    /* the blocked state (#868): annotating in the app leads for the types it labels (#3552), else importing files (the one primary,
       unless reviews wait); the other ways follow, and pre-annotation only when the project has a model to use */
    const inApp = ANNOTATOR_TYPES.includes(view.ctx.project.task);
    const tasks = inApp ? await reading : null;   // the table of the tasks is the way into the annotator, and its Continue leads (#4094)
    const way = (tab, key, lead = false) => el('button', { type: 'button', class: lead ? 'btn primary' : 'btn', 'data-way': tab, onclick: () => view.annTabs.select(tab, true, true) }, t(`ann.way_${key}`));
    /* regression: the value of each image is typed on the Images step, which this way opens (#3573) */
    const typeValues = can(view.ctx.project, 'numeric_targets')
      ? el('button', { type: 'button', class: waitingNote ? 'btn' : 'btn primary', 'data-way': 'values', onclick: () => view.page.showTab('images', true) }, t('ann.way_values')) : null;
    fill(view.gtBox, waitingNote, blockedState({ title: t('ann.current'), level: 3, text: t('ann.current_none') },
      typeValues, inApp ? appWay(view, !waitingNote && !tasks) : null, way('files', 'files', !waitingNote && !inApp && !typeValues), withoutCvat(view) ? null : way('cvat', 'cvat'), way('fiftyone', 'fiftyone'),
      await hasModels(view) ? way('preannotate', 'model') : null), tasksBlock(view, tasks));
    return;
  }
  const tasks = await reading;
  const tile = (label, value, extra = '') => el('div', { class: `stat-tile${extra}` }, el('dd', null, num(value)), el('dt', null, label));
  fill(view.gtBox,
    el('h3', null, t('ann.current')),
    el('dl', { class: 'stat-tiles' },
      tile(t('ann.tile_images'), images + emptyImages), drawing ? tile(t('ann.tile_in_progress'), drawing) : null,
      tile(t('ann.tile_labels'), labels), tile(t('ann.tile_classes'), classes.length),
      waitingReview ? tile(t('ann.tile_review'), waitingReview, ' is-attention') : null),
    goalLine(view, data),
    emptyImages ? el('p', { class: 'muted', id: 'ann-no-objects' }, tn('ann.images_no_objects', emptyImages)) : null,   /* the annotated images count as the header and the Overview do (#3015) */
    waitingNote,
    tasksBlock(view, tasks),
    el('div', { class: 'sum-split' },
      classes.length ? classBars(classes, t('ann.classes_title'), (name) => classColour(view.ctx.project, name).color) : el('span'),
      labelsPanel({ person: images + emptyImages, review: waitingReview, total: tasks ? taskImages(tasks) : null, unchecked: data.images_not_checked ?? null }, {
        showStatus: (status) => { view.ctx.panels.images.showStatus(status); view.page.showTab('images', true); },
        review: () => view.annTabs.select('preannotate', true, true),   // the same place as the review button of the summary (#3958)
        check: () => location.assign(`${annotatorPath(view.projectId, {}, false, 'annotations/summary')}&filter=check`),   // Check labels (#4077)
      })),
    attributeBars(view, data.attribute_counts || {}),
    waitingReview ? null : nextStep(t('step.datasets'), () => view.page.showTab('datasets', true)));
}
/**
 * Whether the project has a model that could pre-annotate (a failed read counts as none).
 * @param {AnnotationsView} view
 * @returns {Promise<boolean>} True when the project has at least one model.
 */
async function hasModels(view) {
  try {
    const data = await api('GET', `/projects/${view.projectId}/models`);
    return Boolean(data && data.models && data.models.length);
  } catch {
    return false;
  }
}
/**
 * Reads the first page of the tasks, to count the images to label in the panel "Labels" (#3318); a failure leaves that row out.
 * @param {AnnotationsView} view
 * @returns {Promise<{tasks: object[], total: number}|null>} The tasks, or null when they could not be read.
 */
async function readTasks(view) {
  try {
    const page = await api('GET', `/projects/${view.projectId}/tasks?limit=${SUMMARY_TASKS}&remote_state=false&jobs=false`);
    return page && Array.isArray(page.tasks) ? { tasks: page.tasks, total: page.total || page.tasks.length } : null;
  } catch {
    return null;
  }
}
/**
 * The table of the tasks and jobs of the Summary (#4094), read again each time the summary is drawn.
 * @param {AnnotationsView} view
 * @param {{tasks: object[], total: number}|null} page The first tasks read, or null when they could not be read (then no table).
 * @returns {HTMLElement|null} The block, or null.
 */
function tasksBlock(view, page) {
  if (!page) return null;
  view.summaryTasks.load();
  return el('section', { class: 'sum-tasks', id: 'ann-sum-tasks', 'aria-labelledby': 'summary-annot-title' }, view.summaryTasks.node);
}
/**
 * The line of the classes with fewer images than the goal, with the link that shows their images (#3224).
 * @param {AnnotationsView} view
 * @param {*} data The summary the server answers (`images_per_class`).
 * @returns {HTMLElement|null} The line, or null in a regression project (no classes) and when every class reached the goal.
 */
function goalLine(view, data) {
  const project = view.ctx.project;
  if (!project || can(project, 'numeric_targets')) return null;
  const under = classesUnderGoal(project.classes || [], data.images_per_class || {});
  if (!under.length) return null;
  const show = () => { view.ctx.panels.images.showClasses(under); view.page.showTab('images', true); };
  return el('p', { class: 'report-line', id: 'ann-goal-line' }, icon('info'),
    el('span', null, tn('ann.goal_under', under.length, { goal: CLASS_GOAL }), ' ',
      el('button', { type: 'button', class: 'link-btn', 'data-act': 'goal-show', onclick: show }, t('ann.goal_show'))));
}
/**
 * how many labels have each value of each label attribute (#702), with the class bars' look
 * @param {AnnotationsView} view
 * @param {Object<string, Object<string, number>>} counts The labels per value, by attribute name.
 * @returns {HTMLElement|null} The block, or null when no attribute has values.
 */
function attributeBars(view, counts) {
  const used = Object.entries(counts).filter(([, values]) => Object.keys(values).length);
  if (!used.length) return null;
  return el('div', { class: 'ann-attrs', id: 'ann-attr-counts' }, el('h4', null, t('ann.attributes')),
    ...used.map(([name, values]) => el('div', { class: 'ann-attr' },
      classBars(Object.entries(values).map(([value, count]) => ({ name: valueLabel(value), count })), name))));
}
/**
 * "Annotate in the app" of the blocked state: opens the annotator on the images to annotate, back to the Summary (#4094).
 * @param {AnnotationsView} view
 * @param {boolean} lead Whether it is the primary way (not when the table of the tasks below has its Continue).
 * @returns {HTMLElement} The link.
 */
function appWay(view, lead) {
  return el('a', { class: lead ? 'btn primary' : 'btn', 'data-way': 'annotate', href: annotatorPath(view.projectId, {}, false, 'annotations/summary') }, t('ann.way_app'));
}
/** @param {AnnotationsView} view */
function placeTabs(view) {
  view.cvatPanel.hidden = withoutCvat(view);
  markChoose(view);
  const project = view.ctx.project;
  /* regression brings a CSV or JSON of values, not annotation files: the texts say so once the project is read (#2356) */
  const values = !!project && can(project, 'numeric_targets');
  view.intro.textContent = t(values ? 'ann.load_intro_values' : 'ann.load_intro');
  view.drop.querySelector('.drop-title').textContent = t(values ? 'ann.drop_title_values' : 'ann.drop_title');
  view.drop.querySelector('.drop-title + p').textContent = t(values ? 'ann.drop_help_values' : 'ann.drop_help');
}
/** The three ways to bring annotations in, side by side (#1401): files, CVAT and FiftyOne, each with its own title.
 *  @param {AnnotationsView} view */
function syncPanels(view) {
  view.intro = el('p', { class: 'muted' }, t('ann.load_intro'));
  const panel = (key, title, ...nodes) => el('section', { class: 'sync-panel', 'data-panel': key, 'aria-labelledby': `h-sync-${key}` },
    el('h3', { id: `h-sync-${key}` }, title), ...nodes);
  view.cvatPanel = panel('cvat', toolName('cvat'), view.annotate.cvatSection);
  return el('div', { class: 'sync-panels' },
    panel('files', t('ann.sync_files'), view.intro, view.taskBox, view.drop, view.fileInput, view.reportBox),
    view.cvatPanel,
    panel('fiftyone', toolName('fiftyone'), view.annotate.fiftyoneSection));
}
