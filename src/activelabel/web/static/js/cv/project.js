// @ts-check
/* The project page: its header (open in CVAT and FiftyOne, edit; delete is in the edit dialog), the step bar, the activity strip, the seven steps and the page
 * object they share, and the address (#step) that follows the current step. */
import { createActivities } from './activities.js';
import { annotationsPanel } from './annotations.js';
import { attributeEditor } from './attributes.js';
import { curationPanel } from './curation.js';
import { datasetsPanel } from './datasets.js';
import { explorePanel } from './explore.js';
import { openLightbox } from './lightbox.js';
import { imagesPanel } from './images.js';
import { keypointEditor } from './keypoints.js';
import { modelsPanel } from './models.js';
import { issueName, taskBadge, taskName, taskPicker } from './names.js';
import { segModeOf, segModePicker } from './seg_mode.js';
import { rememberProject } from '../shell/project_switcher.js';
import { downloadPackages, packageSection } from './package_export.js';
import { overviewPanel } from './overview.js';
import { storageSection } from './storage.js';
import { OVERVIEW, SETTINGS, STEPS, createStepper, hashParts } from './stepper.js';
import { settingsPanel } from './project_settings.js';
import { trainingPanel } from './training.js';
import { loadFeatures } from '../shell/features.js';
import { editedNotice, editedSession, refreshEdited, watchEdited } from '../integrations/edited.js';
import { watchQuickEdits } from '../integrations/quick_apply.js';
import { createSync } from '../integrations/sync.js';
import { linkBadge, originBadge } from '../integrations/tools.js';
import { api } from '../shell/api.js';
import { choiceDialog, closeOpenDialogs, confirmDialog, dirtyDialogOpen, fieldsChanged, openModal, requestClose } from '../shell/dialogs.js';
import { add, el, fill, icon } from '../shell/dom.js';
import { num, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { chipsInput, emptyState, fieldError, problemRow } from '../shell/widgets.js';

/** What changed when annotations came back: counts, per class, unknown classes, problems, examples. */
export function diffView(projectId, diff) {
  const d = diff || {};
  const sign = (n, ch) => `${ch}${num(n)}`;
  const stat = (cls, n, label) => el('div', { class: `stat ${cls}` }, el('strong', null, num(n)), el('span', null, label));
  const rows = Object.entries(d.per_class || {}).filter(([, c]) => (c.added || 0) + (c.removed || 0) + (c.edited || 0) + (c.accepted || 0) > 0);
  const accepted = (d.accepted || 0) > 0;  // pre-annotations that came back reviewed (#701)
  const examples = (d.examples || []).slice(0, 20);
  const items = examples.map((x) => ({ id: x.image_id, name: x.name }));
  const unknown = d.unknown_classes || [];
  const problems = d.problems || [];
  const tags = d.tags || {};
  const tagsChanged = (tags.added || 0) + (tags.removed || 0) > 0;
  const tagChip = (x) => ((x.tags_added || 0) + (x.tags_removed || 0) > 0
    ? el('span', { class: 'tags-chip', title: t('annotate.diff_tags') }, `${t('annotate.diff_tags')} ${sign(x.tags_added || 0, '+')} ${sign(x.tags_removed || 0, '−')}`)
    : null);

  const table = rows.length
    ? el('div', { class: 'table-wrap' },
        el('table', { class: 'diff-table', 'aria-label': t('annotate.diff_per_class') },
          el('thead', null, el('tr', null,
            el('th', { scope: 'col' }, t('annotate.diff_class')),
            el('th', { scope: 'col', class: 'num' }, t('annotate.diff_added')),
            el('th', { scope: 'col', class: 'num' }, t('annotate.diff_edited')),
            el('th', { scope: 'col', class: 'num' }, t('annotate.diff_removed')),
            accepted ? el('th', { scope: 'col', class: 'num' }, t('annotate.diff_accepted')) : null)),
          el('tbody', null, ...rows.map(([name, c]) => el('tr', null,
            el('th', { scope: 'row' }, name),
            el('td', { class: 'num add' }, num(c.added || 0)),
            el('td', { class: 'num edit' }, num(c.edited || 0)),
            el('td', { class: 'num del' }, num(c.removed || 0)),
            accepted ? el('td', { class: 'num accept' }, num(c.accepted || 0)) : null)))))
    : null;

  return el('div', { class: 'diff' },
    el('div', { class: 'diff-stats' },
      stat('images', d.images_changed || 0, t('annotate.diff_images')),
      stat('add', d.added || 0, t('annotate.diff_added')),
      stat('edit', d.edited || 0, t('annotate.diff_edited')),
      stat('del', d.removed || 0, t('annotate.diff_removed')),
      accepted ? stat('accept', d.accepted, t('annotate.diff_accepted')) : null,
      (d.attributes || 0) > 0 ? stat('attrs', d.attributes, t('annotate.diff_attributes')) : null,  // label attributes (#702)
      tagsChanged ? el('div', { class: 'stat tags' }, el('strong', null, `${sign(tags.added || 0, '+')} ${sign(tags.removed || 0, '−')}`), el('span', null, t('annotate.diff_tags'))) : null),
    !(d.images_changed || 0) ? el('p', { class: 'report-line ok' }, icon('check'), t('annotate.diff_none')) : null,
    el('div', { class: 'diff-cols' },
      table ? el('div', null, el('h4', null, t('annotate.diff_per_class')), table) : null,
      examples.length
        ? el('div', null,
            el('h4', null, t('annotate.diff_examples')),
            el('ul', { class: 'plain diff-examples' }, ...examples.map((x, i) => el('li', null,
              el('button', { type: 'button', class: 'example-btn', title: x.name, onclick: () => openLightbox(projectId, items, i) },
                el('span', { class: 'example-name' }, x.name),
                el('span', { class: 'example-counts' },
                  tagChip(x),
                  el('span', { class: 'add', title: t('annotate.diff_added') }, sign(x.added || 0, '+')),
                  el('span', { class: 'edit', title: t('annotate.diff_edited') }, sign(x.edited || 0, '~')),
                  el('span', { class: 'del', title: t('annotate.diff_removed') }, sign(x.removed || 0, '−')),
                  x.accepted ? el('span', { class: 'accept', title: t('annotate.diff_accepted') }, sign(x.accepted, '✓')) : null,
                  x.attributes ? el('span', { class: 'attrs', title: t('annotate.diff_attributes') }, sign(x.attributes, '≈')) : null))))))
        : null),
    unknown.length
      ? el('div', null,
          el('h4', null, t('annotate.diff_unknown')),
          el('p', { class: 'muted' }, t('annotate.diff_unknown_help')),
          el('ul', { class: 'chips static' }, ...unknown.map((c) => el('li', { class: 'chip static is-new' }, el('span', null, c), el('span', { class: 'new-mark' }, t('ann.new'))))))
      : null,
    problems.length
      ? el('div', null, el('h4', null, t('ann.problems')), el('ul', { class: 'plain problems' }, ...problems.map(problemRow)))
      : null);
}

export function initProject() {
  const fm = {  };

  stage1(fm);
  stage2(fm);
  stage3(fm);
}

function stage1(fm) {
  fm.root = document.getElementById('project-root');
  fm.projectId = (window.AL || {}).projectId;
  /** @type {import('../shell/types').Ctx} */
  fm.ctx = {
    id: fm.projectId,
    project: null,
    tab: OVERVIEW,
    jobs: [],
    busy: new Set(),  // work that leaving the page would lose (an upload in progress)
    jobStatus: new Map(),
    openWhenDone: new Map(),  // job id -> the tab reserved for its App (or null)
    stopPolling: () => {},   // set when the activity strip is made
    renderHeader: () => {},  // redraws the header (set by stage2; the stepper calls it when the step changes)
    openSettings: () => {},  // opens the window with the options the settings page does not have yet (set by stage2)
    panels: {},
    subtabs: {},  // the tabs inside each step, by step (the address names the open one, #1054)
    weightless: new Set(),  // runs whose weights just went with a deleted model (until the list says has_weights: false)
    links: [],
    syncTool: {},
    syncDismissed: new Set(),
    jobsSeen: false,
    watchers: [],  // called after every redraw of the activity strip (the buttons that depend on running jobs)
    fiftyoneEdited: null,  // answer of GET /annotate: the sessions and how many images were edited in the App (#700)
    editedWatchers: [],  // called with it each time it is read
    gone: false,
    shown: false,
    pollFailing: false,
    runCount: null,
    runActive: 0,
    runs: null,
    modelCount: null,
    models: null,
    currentModel: null,
    datasetCount: null,
    versions: null,
    tasksList: null,
    map: null,
    curationSelected: null,
    syncDraw: null,
    cvatDraw: null,
    quickEditJobs: new Set(),
    syncNotify: new Set(),
  };
}

function stage2(fm) {
  // ---- header, stepper, panels skeleton
  fm.headerBox = el('header', { class: 'step-head' });
  fm.ctx.renderHeader = () => { if (fm.ctx.project) renderHeader(fm); };
  fm.ctx.openSettings = () => openEdit(fm);
  /* the steps live in the sidebar (#860); a page without it (a test) keeps them above the panels */
  fm.sideSlot = document.getElementById('side-project');
  fm.stepper = el('nav', { class: 'stepper', 'aria-label': t('project.steps') });
  fm.panelsBox = el('div', { class: 'panels' });
  /* until the project is read no step is known: the panels stay hidden (not stacked) and this line is shown (#1103) */
  fm.loadingLine = el('p', { class: 'muted', role: 'status' }, t('common.loading'));
  fm.jobsBox = el('section', { class: 'jobs-bar', 'aria-label': t('jobs.title') });
  const destructured1 = createStepper({ ctx: fm.ctx, projectId: fm.projectId, STEPS, stepper: fm.stepper });
  fm.gateDatasetNode = destructured1.gateDatasetNode;
  fm.gateNode = destructured1.gateNode;
  fm.hasImages = destructured1.hasImages;
  fm.renderStepper = destructured1.renderStepper;
  fm.showTab = destructured1.showTab;
  fm.tabsView = destructured1.tabsView;
  /* The page object, built here and only here: the activity strip and the sync read it when they are made and
     add their helpers to it; then each step takes it whole. */
  fm.page = {
    projectId: fm.projectId, ctx: fm.ctx, jobsBox: fm.jobsBox, refreshProject: () => refreshProject(fm), refreshCounts: () => refreshCounts(fm), renderStepper: fm.renderStepper, showMissing: () => showMissing(fm), showTab: fm.showTab, tabsView: fm.tabsView,
    hasImages: fm.hasImages, planIsEmpty: planIsEmpty, diffView, openLightbox, issueName,
  };
  const destructured2 = createActivities(fm.page);
  fm.pollJobs = destructured2.pollJobs;
  fm.renderJobs = destructured2.renderJobs;
  fm.activities = { ...destructured2 };
  delete fm.activities.pollJobs;
  delete fm.activities.renderJobs;
  fm.ctx.stopPolling = fm.activities.stopPolling;
  Object.assign(fm.page, fm.activities);
  fm.ctx.watchers.push(() => downloadPackages(fm.projectId, fm.ctx.jobs));
  const destructured3 = createSync(fm.page);
  fm.loadLinks = destructured3.loadLinks;
  fm.sync = { ...destructured3 };
  delete fm.sync.loadLinks;
  Object.assign(fm.page, fm.sync);
  // ---- assemble
  fm.ctx.panels = { [OVERVIEW]: overviewPanel(fm.page), images: imagesPanel(fm.page), explore: explorePanel(fm.page), annotations: annotationsPanel(fm.page), curation: curationPanel(fm.page), datasets: datasetsPanel(fm.page), training: trainingPanel(fm.page), models: modelsPanel(fm.page), [SETTINGS]: settingsPanel(fm.page) };
  Object.values(fm.ctx.panels).forEach((panel) => { panel.node.hidden = true; });
  add(fm.panelsBox, fm.loadingLine, fm.gateNode, fm.gateDatasetNode, fm.ctx.panels[OVERVIEW].node, ...STEPS.map((s) => fm.ctx.panels[s].node), fm.ctx.panels[SETTINGS].node);
  if (fm.sideSlot) fill(fm.sideSlot, fm.stepper);
  fill(fm.root, fm.headerBox, el('div', { class: 'project-body' }, fm.sideSlot ? null : fm.stepper, fm.panelsBox), fm.jobsBox);
  fm.renderJobs();
  const destructured4 = hashParts();
  fm.startStep = destructured4[0]; // read before anything rewrites the address
}

function stage3(fm) {
  /* no step in the address (or #overview) opens the overview (#861); the links to a step (#images...) still work */
  fm.ctx.tab = STEPS.includes(fm.startStep) || fm.startStep === SETTINGS ? fm.startStep : OVERVIEW;
  /* FiftyOne may not be installed (#218): its buttons say so once the server answered (#658) */
  fm.ctx.editedWatchers.push(() => { if (fm.ctx.project) renderHeader(fm); });
  refreshEdited(fm.page).catch(() => { /* the count is a hint: the Annotations step asks again */ });
  watchEdited(fm.page); // and again each time the person comes back from the App
  watchQuickEdits(fm.page, { after: async () => {   // one image edited from the lightbox comes back by itself (#807)
    await refreshProject(fm);
    await refreshEdited(fm.page).catch(() => { /* the count is a hint */ });
    Object.values(fm.ctx.panels).forEach((panel) => panel.mounted && panel.refresh && panel.refresh());
  } });
  loadFeatures(); // the buttons registered with fiftyoneButton are marked when it answers
  refreshProject(fm).then((ok) => {
    if (!ok) return;
    fm.pollJobs();
    fm.ctx.panels.datasets.count().then(() => { if (fm.ctx.tab === 'training') fm.showTab('training'); });
    fm.ctx.panels.training.count();
    fm.ctx.panels.models.count();
  });
  /* back on this tab after a while: the project may have been deleted elsewhere (nothing polls while idle) */
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !fm.ctx.gone) refreshProject(fm); });
  /* leaving (a link, the language switch, closing the tab) in the middle of an upload, with an import report still
     waiting for a decision, or with a form dialog changed (#852), loses it: ask first */
  window.addEventListener('beforeunload', (e) => {
    if (fm.ctx.busy.size || dirtyDialogOpen() || document.querySelector('.report-card .options [data-action]:not([data-action="other"])')) { e.preventDefault(); e.returnValue = ''; }
  });
  /* a link to another step of this page (#annotations...) changes the step without reloading */
  window.addEventListener('hashchange', async () => {
    const [step, tab] = hashParts();
    if (!(STEPS.includes(step) || step === OVERVIEW || step === SETTINGS)) return;
    const tabs = fm.ctx.subtabs[step];
    /* the same step: only its tab may change (a link "#images/tasks", Back or Forward); an unknown tab is ignored */
    if (step === fm.ctx.tab) {
      if (tabs && tab && tab !== tabs.current()) tabs.select(tab);
      return;
    }
    /* a window of the step left must not stay on top of the new one; a form with changes asks first, and
       "Keep editing" stays on this step (#852) */
    if (!(await closeOpenDialogs())) { history.replaceState(null, '', `#${fm.ctx.tab}${fm.ctx.subtabs[fm.ctx.tab] ? `/${fm.ctx.subtabs[fm.ctx.tab].current()}` : ''}`); return; }
    if (tabs && tab) tabs.select(tab);
    fm.showTab(step);
  });
}

/** The Annotations step on the session that holds the edits made in the FiftyOne App. */
function showEdited(fm) {
  const session = editedSession(fm.ctx.fiftyoneEdited);
  fm.showTab('annotations', true);
  setTimeout(() => fm.ctx.panels.annotations.reveal(session ? session.id : null), 80);
}
async function refreshProject(fm) {
  try {
    fm.ctx.project = await api('GET', `/projects/${fm.projectId}`);
  } catch (err) {
    fm.loadingLine.remove();
    if (err.status === 404) { showMissing(fm); return false; }
    toastError(err);
    return false;
  }
  fm.loadingLine.remove();
  document.title = `${fm.ctx.project.name} · ${t('app.name')}`;
  rememberProject(fm.ctx.project.id);
  await fm.loadLinks();
  renderHeader(fm);
  fm.showTab(fm.ctx.tab);  // also opens a gated step once images arrive
  return true;
}
/** Reads the project again and redraws the step summaries, without reopening a step (a step bar click can call it). */
async function refreshCounts(fm) {
  try {
    fm.ctx.project = await api('GET', `/projects/${fm.projectId}`);
  } catch (err) { return; }
  fm.renderStepper();
  renderHeader(fm);  // its Open in FiftyOne button depends on the image count
}
function showMissing(fm) {
  fm.ctx.stopPolling();
  fm.ctx.gone = true;
  if (fm.sideSlot) fill(fm.sideSlot);
  fill(fm.root, emptyState('warning', { title: t('project.gone_title'), text: t('project.gone_text'), level: 1, card: true },
    el('a', { class: 'btn primary', href: '/' }, t('notfound.back'))));
}
function renderHeader(fm) {
  const p = fm.ctx.project;
  /* the page takes the colour of the task type of the project (app.css: data-task, #621) */
  document.documentElement.dataset.task = p.task;
  /* one line: the title of the step, the type and the tools of the project; the primary action of the step goes
     in `.step-primary`, at the right. The classes, the description and Edit are not here (the overview and the
     settings have them). */
  fill(fm.headerBox,
    el('div', { class: 'step-title-row' },
      el('h1', { title: p.description || null }, fm.ctx.tab === OVERVIEW ? p.name : t(`step.${fm.ctx.tab}`)),
      taskBadge(p.task, segModeOf(p)),
      fm.ctx.links.length ? fm.ctx.links.map(linkBadge) : originBadge(p.origin),
      el('div', { class: 'step-primary' })),
    /* edits made in the FiftyOne App that are not in the project yet (#700): the line leads to the session */
    editedNotice(fm.ctx.fiftyoneEdited, { id: 'head-edited', onReview: () => showEdited(fm) }));
}
// ---- edit & delete
function openEdit(fm) {
  const fx = { fm };
  fx.syncModeFn = () => syncMode(fx);
  fx.wordingFn = () => wording(fx);

  openEditStage1(fx);
  openEditStage2(fx);
  openEditStage3(fx);
}

function openEditStage1(fx) {
  fx.p = fx.fm.ctx.project;
  fx.nameInput = el('input', { id: 'e-name', type: 'text', value: fx.p.name, maxlength: '100', required: true,
    'aria-describedby': fx.fm.ctx.links.some((l) => l.tool === 'cvat') ? 'e-name-hint' : null });
  fx.nameError = fieldError(fx.nameInput, 'e-name-error');
  fx.descInput = el('textarea', { id: 'e-desc', rows: '3', maxlength: '2000' }, fx.p.description || '');
  fx.picker = taskPicker('e-task', fx.p.task);
  /* a segmentation project chooses between objects apart and regions by class (#986): the server refuses semantic
     while instance models exist (409) and warns about overlapping objects when going back to instance */
  fx.savedMode = segModeOf(fx.p);
  fx.modes = segModePicker('e-segmode', fx.savedMode || 'instance');
  fx.modeNote = el('p', { class: 'hint seg-mode-note', id: 'e-segmode-note', hidden: true }, t('error.segmentation_mode_overlap'));
  fx.modeError = el('p', { class: 'field-error', id: 'e-segmode-error', role: 'alert', hidden: true });
  fx.modeField = el('fieldset', { class: 'field', id: 'e-segmode-field' }, el('legend', null, t('segmode.field')), fx.modes.node, fx.modeNote, fx.modeError);
  fx.modes.node.addEventListener('segmode', fx.syncModeFn);
  fx.chips = chipsInput('e-classes', fx.p.classes || []);
  /* a keypoints project also names its points and says which ones mirror each other (#315) */
  fx.kp = keypointEditor({ names: fx.p.keypoint_names || [], flip_pairs: fx.p.keypoint_flip_pairs ?? null, skeleton: fx.p.keypoint_skeleton || [] });
  /* label attributes (#702): every type but regression, whose values have none */
  fx.attrs = attributeEditor(fx.p.attributes || [], () => fx.chips.get());
  /* a regression project names its classes targets (#619); the label follows the type chosen here */
  fx.classesLabel = el('label', { for: 'e-classes' }, '');
  fx.picker.node.addEventListener('change', fx.wordingFn);
  fx.picker.node.addEventListener('change', fx.syncModeFn);
  wording(fx);
  syncMode(fx);
  fx.save = el('button', { type: 'submit', class: 'btn primary' }, t('common.save'));
  fx.dlg = el('dialog', { class: 'dialog wide', 'aria-label': t('project.edit') },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', null, t('project.edit')),
      el('div', { class: 'form-cols' },
        el('div', null,
          /* a project linked to CVAT: the new name goes there on the next comparison, like a task name (#587) */
          el('div', { class: 'field' }, el('label', { for: 'e-name' }, t('field.name')), fx.nameInput,
            fx.fm.ctx.links.some((l) => l.tool === 'cvat') ? el('p', { class: 'hint', id: 'e-name-hint' }, t('project.rename_cvat')) : null),
          el('div', { class: 'field' }, el('label', { for: 'e-desc' }, t('field.description')), fx.descInput),
          el('div', { class: 'field' }, fx.classesLabel, fx.chips.node)),
        el('div', null, el('fieldset', { class: 'field' }, el('legend', null, t('field.task')), fx.picker.node), fx.modeField)),
      fx.kp.node,
      fx.attrs.node,
      storageSection(fx.fm.projectId),
      packageSection(fx.fm.page),
      /* deleting is out of the header, where a tap can reach it by mistake: it lives here, with its own confirmation */
      el('section', { class: 'danger-zone', 'aria-labelledby': 'e-danger' },
        el('h3', { id: 'e-danger' }, t('project.danger_title')),
        el('p', { class: 'hint' }, t('project.danger_text')),
        el('button', { type: 'button', class: 'btn danger-outline', 'data-act': 'delete-project', onclick: () => { fx.dlg.close(); openDelete(fx.fm); } }, t('project.delete'))),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => requestClose(fx.dlg) }, t('common.cancel')), fx.save)));
  fx.dlg.querySelector('form').noValidate = true; // the app's own message, in the app's language, not the browser's bubble
}

function openEditStage2(fx) {
  fx.dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!fx.nameInput.value.trim()) { toastError(new Error(t('new.name_required'))); fx.nameError.show(t('new.name_required')); return; }
    fx.save.disabled = true;
    const body = { name: fx.nameInput.value.trim(), description: fx.descInput.value.trim(), task: fx.picker.get(), classes: fx.chips.get(),
      ...(fx.picker.get() === 'keypoints' ? fx.kp.get() : {}), ...(fx.picker.get() === 'regression' ? {} : fx.attrs.get()),
      ...(fx.picker.get() === 'segmentation' ? { segmentation_mode: fx.modes.get() } : {}) };
    try {
      /* the server may ask for decisions (task change, classes still in use); ask them one by one */
      let updated = null;
      const decisions = {};
      for (let round = 0; round < 3 && !updated; round += 1) {
        try {
          updated = await api('PATCH', `/projects/${fx.fm.projectId}`, { json: { ...body, ...decisions } });
        } catch (err) {
          const d = err.detail;
          if (err.status !== 409 || !d || !d.code) throw err;
          if (d.code === 'task_change_annotations') {
            const choice = await choiceDialog({
              title: t('taskchange.title'),
              text: tn('taskchange.text', d.images, { from: taskName(d.from_task), to: taskName(d.to_task), labels: num(d.labels) }),
              choices: [
                ...(d.options.includes('convert') ? [{ value: 'convert', primary: true, label: t('taskchange.convert', { to: taskName(d.to_task) }), help: t(`taskchange.convert_help.${d.to_task}`) }] : []),
                { value: 'discard', danger: true, label: t('taskchange.discard'), help: t('taskchange.discard_help') },
              ],
            });
            if (!choice) { fx.save.disabled = false; return; }
            decisions.annotations = choice;
          } else if (d.code === 'classes_in_use') {
            const list = (d.classes || []).map((c) => tn('classes.in_use_item', c.images, { name: c.name, labels: num(c.labels) })).join('; ');
            const ok = await confirmDialog({
              title: t('classes.in_use_title'),
              text: t('classes.in_use_text', { list }),
              confirmLabel: t('classes.in_use_remove'),
            });
            if (!ok) { fx.save.disabled = false; return; }
            decisions.classes_action = 'remove_annotations';
          } else {
            throw err;
          }
        }
      }
      if (!updated) { fx.save.disabled = false; return; }
      fx.fm.ctx.project = { ...fx.fm.ctx.project, ...updated };
      fx.dlg.close();
      toast(t('project.saved'), 'success', 3000);
      (updated.warnings || []).forEach((w) => toast(tr(`error.${w.code}`, w.message || w.code, w.params || {}), 'warning', 8000));
      await refreshProject(fx.fm);
      Object.values(fx.fm.ctx.panels).forEach((panel) => panel.refresh && panel.refresh());
    } catch (err) {
      fx.save.disabled = false;
      if (err && err.code === 'segmentation_mode_has_instance_models') {
        fx.modeError.textContent = err.message;
        fx.modeError.hidden = false;
        const chosen = fx.modes.node.querySelector('input:checked');
        if (chosen) /** @type {HTMLElement} */ (chosen).focus();
        return;
      }
      if (err && err.code === 'project_name_taken') fx.nameError.show(err.message);
      toastError(err);
    }
  });
  fx.dlg.addEventListener('close', () => fx.dlg.remove());
  document.body.appendChild(fx.dlg);
}

function openEditStage3(fx) {
  /* Esc, X or Back with something changed ask first (#852); the classes, points, attributes and mode are not fields */
  openModal(fx.dlg, { dirty: fieldsChanged(fx.dlg, () => [fx.chips.get(), fx.kp.get(), fx.attrs.get(), fx.modes.get()]) });
  fx.nameInput.focus();
}

function syncMode(fx) {
  fx.modeField.hidden = fx.picker.get() !== 'segmentation';
  fx.modeNote.hidden = !(fx.savedMode === 'semantic' && fx.modes.get() === 'instance');
  fx.modeError.hidden = true;
  fx.picker.setMode(fx.modes.get());
}
function wording(fx) {
  const targets = fx.picker.get() === 'regression';
  fx.classesLabel.textContent = t(targets ? 'field.targets' : 'field.classes');
  const input = fx.chips.node.querySelector('input');
  if (input) input.placeholder = t(targets ? 'targets.placeholder' : 'classes.placeholder');
  fx.kp.node.hidden = fx.picker.get() !== 'keypoints';
  fx.attrs.node.hidden = targets;
}
async function openDelete(fm) {
  const p = fm.ctx.project;
  const ok = await confirmDialog({
    title: t('delete.title'),
    text: t('delete.text', { name: p.name }),
    confirmLabel: t('delete.confirm'),
    requireText: p.name,
  });
  /* the edit dialog closed to open this one: focus goes back to Edit, not to the page body */
  if (!ok) { /** @type {HTMLElement | null} */ (document.querySelector('[data-act="edit-project"]'))?.focus(); return; }
  try {
    await api('DELETE', `/projects/${fm.projectId}`, { json: { confirm_name: p.name } });
    location.href = '/';
  } catch (err) {
    toastError(err);
  }
}
// ---- what the steps share
/* whether a comparison found nothing to review: nothing to bring, send, rename or decide */
/* a plan with only renames (a task, a class or the project renamed on one side) is not empty: Apply sends
   or takes the names (#587) */
function planIsEmpty(plan) {
  const n = (x) => (Array.isArray(x) ? x.length : x && typeof x === 'object' ? 1 : Number(x) || 0);
  return !['pull', 'push', 'add', 'conflicts', 'remove_remote', 'remove_local', 'restore_remote', 'restore_local',
    'tasks_create', 'tasks_new', 'tasks_delete', 'tasks_rename', 'renamed_classes', 'project_rename'].some((k) => n(plan[k]));
}
