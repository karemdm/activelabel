// @ts-check
/* Step 1, Images: the gallery and the tasks and jobs of the project. The New task dialog (files and videos) is in
 * new_task.js, and what opens in CVAT or FiftyOne in task_open.js. */
import { ANNOTATOR_TYPES, annotatorPath } from './annotator_queue.js';
import { scopeInfo } from './cluster_scope.js';
import { loadDrawn } from './map_groups.js';
import { bulkClassBar } from './bulk_class.js';
import { exploreCard } from './explore_card.js';
import { galleryFilters } from './gallery_filters.js';
import { columnsControl } from './grid_columns.js';
import { imageGrid } from './grid.js';
import { openLightbox } from './lightbox.js';
import { thumbLabels } from './thumb_labels.js';
import { integrityCard } from './integrity.js';
import { nextTaskNumber, partName } from './names.js';
import { newTaskDialog } from './new_task.js';
import { tasksTable } from './tasks_table.js';
import { taskOpening } from './task_open.js';
import { dropEntries } from './upload_report.js';
import { api, errorParams } from '../shell/api.js';
import { confirmDialog, menuButton, once } from '../shell/dialogs.js';
import { add, el, fill, icon } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { dropZone } from '../shell/widgets.js';

/**
 * The Images step: the gallery with its filters, the tasks and jobs, and the integrity check.
 * @param {object} page What the project page gives each step (`ctx`, `projectId`, `refreshProject`, `tabsView`, ...).
 * @returns {object} The panel: its `node` (the section of the step), `mounted`, and the functions the page calls
 *   (`mount`, `refresh`, `show`, `showDataset`, `showTask`, `showIds`, `forgetDataset`).
 */
export function imagesPanel(page) {
  const fm = { page };

  stage1(fm);
  stage2(fm);
  stage3(fm);
  stage4(fm);
  return fm.panel;
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.hasImages = fm.page.hasImages;
  fm.jobStarted = fm.page.jobStarted;
  fm.projectId = fm.page.projectId;
  fm.refreshCounts = fm.page.refreshCounts;
  fm.refreshProject = fm.page.refreshProject;
  fm.showTab = fm.page.showTab;
  fm.tabsView = fm.page.tabsView;
  fm.node = el('section', { class: 'panel', id: 'panel-images', 'aria-labelledby': 'h-images' });
  /* the one visible title of the step is the h1 of the page; this heading names the panel for screen readers and takes the focus when the selection bar goes away */
  fm.gridTitle = el('h2', { id: 'h-images', class: 'sr-only', tabindex: '-1' }, t('step.images'));
  fm.panel = { node: fm.node, mounted: false };
  /* the dialog that makes a task from files or a video; after a task was made the page redraws itself here */
  fm.newTask = newTaskDialog(fm.page, {
    onTasksChanged: async () => {
      await fm.refreshProject();
      await loadTasks(fm);
      fm.grid.reload();
      refreshDataSteps(fm);
    },
    onClassesApplied: async () => { await fm.refreshProject(); fm.grid.reload(); fm.refreshCounts(); },
  });
  fm.openNewTask = fm.newTask.open;
  const destructured1 = taskOpening(fm.page);
  fm.openItems = destructured1.openItems;
  fm.canEditInApp = destructured1.canEditInApp;
  fm.canEditPoints = destructured1.canEditPoints;
  fm.editImage = destructured1.editImage;
  fm.editImages = destructured1.editImages;
  // ---- tasks (cards), and the filter of the grid
  fm.tasks = [];
  /** @type {{task: *, job: *, dataset: *, ids?: *}} */
  fm.filter = { task: null, job: null, dataset: null, ids: null }; // dataset: {n, part|fold} set from step 4; ids: {list, model, text} the worst images of a model (step 6), or a list named by `text` (next images, #149)
  /* what the task cards share: the id of the task being renamed, the text typed so far (kept if the cards are redrawn) and
     the selector to focus once the cards are drawn */
  fm.view = { renaming: null, renameDraft: null, focusAfter: null };
  fm.expanded = new Set();
  fm.mapTotal = 0; // the images on the similarity map
  fm.exploreCard = exploreCard({ projectId: fm.projectId });
  fm.excludedNote = el('div', { class: 'callout', role: 'status', hidden: true });
  fm.versions = []; // the dataset versions, newest first: their parts filter the gallery (#863)
  fm.tasksBox = el('div', { class: 'tasks-wrap' });
  fm.filterBox = el('div', { class: 'task-filter' });
  fm.taskTabs = el('nav', { class: 'task-tabs', 'aria-label': t('tasks.filter_task'), hidden: true }); // one tab per task, with its images (#863)
}

function stage2(fm) {
  /* the view of the gallery (#863): labels over the thumbnails, their size and the order */
  fm.thumbs = thumbLabels({ projectId: fm.projectId });
  fm.sort = '';
  fm.labelsButton = el('button', { type: 'button', class: fm.thumbs.on() ? 'chip-btn active' : 'chip-btn', id: 'gallery-labels', 'aria-pressed': String(fm.thumbs.on()) }, t('gal.labels'));
  fm.sortSelect = el('select', { id: 'gallery-sort' },
    ...[['', 'gal.sort_default'], ['added', 'gal.sort_added'], ['name', 'gal.sort_name'], ['objects', 'gal.sort_objects']]
      .map(([value, key]) => el('option', { value }, t(key))));
  fm.grid = imageGrid({
    projectId: fm.projectId,
    selectable: true,
    onSelect: () => drawSelection(fm),
    query: () => ({
      status: 'active',
      task: fm.filter.task,
      job: fm.filter.job,
      dataset: fm.filter.dataset,
      ids: fm.filter.ids ? fm.filter.ids.list : null,
      ...fm.side.query(),
      sort: fm.sort,
      facets: true,
      emptyText: fm.side.query().name ? t('gal.search_empty', { name: fm.side.query().name }) : fm.side.active() ? t('gal.empty') : fm.filter.task != null || fm.filter.dataset || fm.filter.ids ? t('tasks.filter_empty') : allExcluded(fm) ? t('images.none_active') : t('grid.no_images'),
    }),
    onOpen: (items, i, where) => openLightbox(fm.projectId, items, i, lightboxOptions(fm, where)),
    targets: () => (fm.ctx.project && fm.ctx.project.task === 'regression' ? fm.ctx.project.classes : null),
    onValue: () => fm.refreshCounts(),
    onLoad: (total, facets) => { drawExcludedNote(fm); fm.side.setFacets(facets, total); fm.galleryTotal = total; fm.columns.refresh(); drawSelection(fm); },
    decorate: fm.thumbs.decorate,
    classes: () => (fm.ctx.project ? fm.ctx.project.classes : []),
    colors: () => (fm.ctx.project ? fm.ctx.project.class_colors : {}),
  });
  fm.columns = columnsControl(fm.grid.node);
  fm.tools = el('div', { class: 'gf-tools' }, fm.labelsButton, fm.columns.node,
    el('label', { class: 'sr-only', for: 'gallery-sort' }, t('gal.sort')), fm.sortSelect);
  /* the side filters (#863): status, classes, size and objects per image, with the counts of the server */
  fm.side = galleryFilters({
    task: () => (fm.ctx.project ? fm.ctx.project.task : ''),
    classes: () => (fm.ctx.project ? fm.ctx.project.classes : []),
    colors: () => (fm.ctx.project ? fm.ctx.project.class_colors : {}),
    onChange: () => fm.grid.reload(),
    tools: fm.tools,
    /* the parts of the newest dataset version (or of the one step 4 sent), as one more group (#863) */
    split: {
      version: () => (fm.filter.dataset && fm.versions.find((v) => v.version === fm.filter.dataset.n)) || fm.versions[0] || null,
      current: () => fm.filter.dataset,
      choose: (part) => { fm.filter = { ...fm.filter, dataset: part }; drawFilter(fm); fm.grid.reload(); },
    },
  });
  fm.grid.node.classList.add('gallery-grid'); // whole images, so the labels near an edge show
  fm.grid.node.classList.toggle('no-labels', !fm.thumbs.on());
  fm.labelsButton.addEventListener('click', () => {
    const on = !fm.thumbs.on();
    fm.thumbs.setOn(on);
    fm.labelsButton.setAttribute('aria-pressed', String(on));
    fm.labelsButton.classList.toggle('active', on);
    fm.grid.node.classList.toggle('no-labels', !on);
  });
  fm.sortSelect.addEventListener('change', () => { fm.sort = fm.sortSelect.value; fm.grid.reload(); });
}

function stage3(fm) {
  /* the images selected in the gallery and what can be done with them (#863): the bar shows once one is selected and
     stays at the bottom of the view while the grid scrolls */
  fm.galleryTotal = 0;
  fm.selCount = el('span', { class: 'sel-count', 'aria-live': 'polite' });
  fm.selLead = el('span', { class: 'sel-lead' });
  fm.selActions = el('span', { class: 'sel-actions' });
  fm.selBar = el('div', { class: 'sel-bar', id: 'gallery-selection', role: 'region', 'aria-label': t('gal.selection'), hidden: true },
    fm.selLead, fm.selActions);
  /* the class of the selected images (#1415) */
  fm.bulk = bulkClassBar({
    projectId: fm.projectId, project: () => fm.ctx.project, grid: fm.grid,
    changed: () => { fm.refreshProject(); fm.refreshCounts(); refreshDataSteps(fm); },
  });
  /* what the table of the tasks needs of the step */
  fm.tasksEnv = {
    projectId: fm.projectId, view: fm.view, expanded: fm.expanded, openItems: fm.openItems, canAnnotate: () => ANNOTATOR_TYPES.includes(fm.ctx.project && fm.ctx.project.task), filter: () => fm.filter, select: (task, job) => taskSelectSync(fm, task, job), redraw: () => drawTasks(fm), reload: (refresh) => loadTasks(fm, refresh),
    remove: (task) => deleteTask(fm, task), changed: (err) => reloadIfChanged(fm, err),
  };
  /* check of files, versions and annotations, with its two repairs (#847) */
  fm.integrity = integrityCard(fm.page, () => {
    fm.refreshProject();
    loadTasks(fm);
    fm.grid.reload();
    if (fm.ctx.panels.datasets.mounted) fm.ctx.panels.datasets.refresh(); else fm.ctx.panels.datasets.count();
  });
  fm.imageTabs = fm.tabsView('images', t('step.images'), [
    /* the gallery's one primary action (#336): adding images opens the New task dialog, as in Tasks and jobs */
    { id: 'gallery', label: t('images.tab_gallery'), nodes: [el('div', { class: 'grid-head' },
      el('div', { class: 'grid-head-actions' }, fm.filterBox,
        el('button', { type: 'button', class: 'btn primary', id: 'gallery-add', onclick: () => fm.openNewTask() }, icon('plus', 16), t('images.add')))), fm.excludedNote, fm.exploreCard.node,
      fm.taskTabs, el('div', { class: 'gf-layout' }, fm.side.panel, el('div', { class: 'gf-main' }, fm.side.bar, fm.grid.node, fm.bulk.notice, fm.selBar))] },
    { id: 'tasks', label: t('images.tab_tasks'), nodes: [fm.tasksBox] },
    { id: 'integrity', label: t('images.tab_integrity'), nodes: [fm.integrity.node], onShow: () => fm.integrity.showOnce() },
  ], 'gallery');
  add(fm.node,
    fm.gridTitle,
    fm.imageTabs.node,
    ...fm.newTask.nodes);
  /* a project without images opens on its tasks, where images are added (unless the person chose a tab before) */
  fm.panel.mount = () => {
    const linked = new URLSearchParams(window.location.search).has('image');
    if (!linked && !fm.imageTabs.remembered && !fm.hasImages()) fm.imageTabs.select('tasks');
    loadMap(fm);
    const reading = Promise.allSettled([loadTasks(fm), fm.grid.reload()]);   // the step shows a skeleton until both answered (#1103)
    openFromLink(fm);
    return reading;
  };
  fm.panel.refresh = () => reload(fm);
  fm.panel.show = async () => { await fm.refreshCounts(); drawExcludedNote(fm); loadTasks(fm); loadVersions(fm); loadMap(fm); }; // coming back from another step (an import, an apply, a sync changed the counts)
  /** Step 4 sends the person here to see one part of a dataset version. */
  fm.panel.showDataset = (n, part, fold = null) => {
    fm.filter = { task: null, job: null, dataset: { n, part, fold } };
    fm.side.clear();   // the list another step sends is shown whole
    fm.imageTabs.select('gallery');
    drawFilter(fm);
    fm.grid.reload();
  };
  /** The pre-annotation tab sends the person here to review the values a model suggested for a task (#712). */
  fm.panel.showTask = (taskId) => {
    fm.filter = { task: taskId, job: null, dataset: null, ids: null };
    fm.side.clear();   // the list another step sends is shown whole
    fm.imageTabs.select('gallery');
    drawFilter(fm);
    fm.grid.reload();
  };
  /** Step 6 sends the person here to see the worst images of a model's evaluation (#611); the Next images tab
   *  (#149) sends a round or the review order, named by `text` (the images keep the order given). */
  fm.panel.showIds = (ids, model, text = '') => {
    fm.filter = { task: null, job: null, dataset: null, ids: { list: ids, model, text } };
    fm.side.clear();   // the list another step sends is shown whole
    fm.imageTabs.select('gallery');
    drawFilter(fm);
    fm.grid.reload();
  };
}

function stage4(fm) {
  /** A deleted dataset version can no longer filter the gallery (every load would answer 404). */
  fm.panel.forgetDataset = (n) => {
    fm.versions = fm.versions.filter((v) => v.version !== n);
    fm.side.redraw();
    if (!fm.filter.dataset || fm.filter.dataset.n !== n) return;
    fm.filter = { ...fm.filter, dataset: null };
    drawFilter(fm);
    if (fm.panel.mounted) fm.grid.reload();
  };
}

/* every image of the project is excluded: the gallery says so and sends the person to the Excluded tab */
function excludedCount(fm) {
  return ((fm.ctx.project || {}).counts || {}).excluded || 0;
}
function allExcluded(fm) {
  return excludedCount(fm) > 0 && !((fm.ctx.project || {}).counts || {}).active;
}
function drawExcludedNote(fm) {
  fm.exploreCard.update((fm.ctx.project || {}).counts, fm.mapTotal);
  fm.excludedNote.hidden = !allExcluded(fm);
  if (fm.excludedNote.hidden) return;
  fill(fm.excludedNote, icon('info'), el('div', null,
    el('p', null, tn('images.all_excluded', excludedCount(fm))),
    el('button', { type: 'button', class: 'btn primary', id: 'gallery-view-excluded', onclick: () => { fm.showTab('curation', true); if (fm.ctx.panels.curation) fm.ctx.panels.curation.showExcluded(); } }, t('images.view_excluded'))));
}
/** Reads the dataset versions again (one may have been made or deleted in step 4). */
async function loadVersions(fm) {
  try {
    fm.versions = (await api('GET', `/projects/${fm.projectId}/datasets`)).versions || [];
  } catch (err) {
    fm.versions = [];   // the gallery works without the parts; step 4 says what is wrong
  }
  fm.side.redraw();
}
/** Reads the clusters of the similarity map (#1288): the Cluster group of the filters, while the project has a map. */
async function loadMap(fm) {
  try {
    const [state, drawn] = await Promise.all([api('GET', `/projects/${fm.projectId}/curation/similarity?points=0`), loadDrawn(fm.projectId)]);
    fm.mapTotal = scopeInfo(state).total;
    fm.side.setMap({ ...scopeInfo(state), drawn: drawn.groups });
  } catch (err) {
    fm.mapTotal = 0;
    fm.side.setMap(null);   // no map, or it cannot be read now: the gallery works without the group
  }
  drawExcludedNote(fm);
}
function taskById(fm, id) {
  return fm.tasks.find((x) => x.id === id);
}
function drawSelection(fm) {
  const n = fm.grid.selected.size;
  fm.selBar.hidden = !n;
  fm.selCount.textContent = n ? tn('cur.selected', n) : '';
  if (!n) { fill(fm.selActions); fill(fm.selLead); return; }
  fm.bulk.update();
  /* one 44 px line (#1395): clear and count on the left, the class in the middle, the rare actions behind the menu and
     the one primary action at the right */
  fill(fm.selLead,
    el('button', { type: 'button', class: 'icon-btn small', id: 'gallery-clear-selection', 'aria-label': t('cur.clear'), title: t('cur.clear'), onclick: () => clearSelection(fm) }, icon('close', 16)),
    fm.selCount);
  fill(fm.selActions,
    fm.bulk.node,
    n < fm.galleryTotal
      ? el('button', { type: 'button', class: 'btn small', id: 'gallery-select-all', onclick: once(() => selectAllImages(fm)) }, t('cur.select_all_n', { n: num(fm.galleryTotal) }))
      : null,
    menuButton('more', t('gal.more_actions'), () => [{ label: t('cur.exclude'), onclick: () => excludeSelected(fm) }], 'sel-menu'),
    fm.canEditInApp()
      ? el('button', { type: 'button', class: 'btn small primary', id: 'gallery-edit', onclick: once(() => fm.editImages([...fm.grid.selected])) }, t('tasks.menu_edit_fo'))
      : null);
}
/** Selects every image of the gallery filter, on every page (one request for the ids, #855). */
async function selectAllImages(fm) {
  try {
    const ids = await fm.grid.allIds();
    if (ids) fm.grid.setSelected(ids);
  } catch (err) { toastError(err); }
}
/** Excludes the images selected (the Excluded tab of Curation can restore them). */
async function excludeSelected(fm) {
  const ids = [...fm.grid.selected];
  try {
    const r = await api('POST', `/projects/${fm.projectId}/images/exclude`, { json: { ids, reason: 'manual' } });
    toast(tn('cur.excluded_n', (r && r.changed) ?? ids.length), 'success', 8000);
  } catch (err) {
    toastError(err);
    return;
  }
  fm.grid.reload();
  fm.refreshCounts();
  refreshDataSteps(fm);
}
/** Clears the selection; the bar goes away, so the focus goes to the title of the grid. */
function clearSelection(fm) {
  fm.grid.setSelected([]);
  fm.gridTitle.focus();
}
/** Reads the tasks; `refresh` makes the server ask CVAT for the job states again instead of reusing a read of the last minute. */
async function loadTasks(fm, refresh = false) {
  try {
    fm.tasks = (await api('GET', `/projects/${fm.projectId}/tasks${refresh ? '?refresh=true' : ''}`)).tasks || [];
  } catch (err) {
    toastError(err);
    return;
  }
  const current = taskById(fm, fm.filter.task);
  if (!current) fm.filter = { task: null, job: null, dataset: fm.filter.dataset, ids: fm.filter.ids };
  else if (fm.filter.job != null && !current.jobs.some((j) => j.n === fm.filter.job)) fm.filter.job = null;
  if (!fm.tasks.some((x) => x.id === fm.view.renaming)) fm.view.renaming = null;
  fm.newTask.setNamePlaceholder(t('tasks.name_placeholder', { id: nextTaskNumber(fm.tasks) }));
  drawTasks(fm);
  drawFilter(fm);
  fm.imageTabs.setCount('tasks', fm.tasks.length);
}
/** After a chip went away: the focus goes to the tab of every task, or to the title of the grid. */
function focusTasks(fm) {
  const all = document.getElementById('filter-task-all');
  if (all && !fm.taskTabs.hidden) all.focus(); else fm.gridTitle.focus();
}
function setFilter(fm, task, job, { reveal = false, dataset = null } = {}) {
  fm.filter = { task, job, dataset };
  drawFilter(fm);
  fm.grid.reload();
  if (reveal) {
    fm.imageTabs.select('gallery');
    fm.gridTitle.scrollIntoView({ behavior: 'smooth', block: 'start' });
    fm.gridTitle.focus({ preventScroll: true });
  }
}
function drawFilter(fm) {
  const task = taskById(fm, fm.filter.task);
  const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest('.task-filter') ? document.activeElement.id : null;
  const tabFocused = document.activeElement && fm.taskTabs.contains(document.activeElement) ? document.activeElement.id : null;
  const everyTask = { id: null, name: t('tasks.filter_all_tasks'), images: fm.tasks.reduce((n, x) => n + (x.images || 0), 0) };
  fill(fm.taskTabs, ...[everyTask, ...fm.tasks].map((x) => el('button', {
    type: 'button', class: 'task-tab', id: x.id == null ? 'filter-task-all' : `filter-task-${x.id}`,
    'aria-pressed': String(fm.filter.task === x.id), onclick: () => setFilter(fm, x.id, null, { dataset: fm.filter.dataset }),
  }, el('span', { class: 'task-tab-name' }, x.name), el('span', { class: 'count' }, num(x.images || 0)))));
  fm.taskTabs.hidden = fm.tasks.length < 2;   // one task: the tab would say the same as "every task"
  if (tabFocused) { const again = document.getElementById(tabFocused); if (again) again.focus(); }
  const jobSelect = task && task.jobs.length > 1
    ? el('select', {
      id: 'filter-job',
      onchange: (e) => setFilter(fm, fm.filter.task, e.target.value === '' ? null : Number(e.target.value), { dataset: fm.filter.dataset }),
    },
    el('option', { value: '' }, t('tasks.filter_all_jobs')),
    ...task.jobs.map((j) => el('option', { value: String(j.n), selected: j.n === fm.filter.job }, t('tasks.job_option', { n: j.n, first: num(j.first), last: num(j.last) }))))
    : null;
  const chipText = task && (fm.filter.job != null || fm.taskTabs.hidden)
    ? (fm.filter.job != null ? t('tasks.filter_chip_job', { name: task.name, n: fm.filter.job }) : t('tasks.filter_chip', { name: task.name }))
    : null;
  fill(fm.filterBox,
    el('div', { class: 'task-filter-row' },
      jobSelect ? el('div', { class: 'field inline' }, el('label', { for: 'filter-job', class: 'sr-only' }, t('tasks.filter_job')), jobSelect) : null,
      chipText
        ? el('span', { class: 'chip filter-chip', role: 'status' }, chipText,
          el('button', { type: 'button', class: 'chip-x', id: 'filter-clear', 'aria-label': t('tasks.filter_clear'), title: t('tasks.filter_clear'), onclick: () => { setFilter(fm, null, null, { dataset: fm.filter.dataset }); focusTasks(fm); } }, icon('close', 14)))
        : null,
      fm.filter.dataset
        ? el('span', { class: 'chip filter-chip', role: 'status', id: 'filter-dataset-chip' },
          t('ds.filter_chip', { n: fm.filter.dataset.n, part: fm.filter.dataset.fold != null ? t('ds.fold', { n: fm.filter.dataset.fold + 1 }) : partName(fm.filter.dataset.part) }),
          el('button', { type: 'button', class: 'chip-x', id: 'filter-dataset-clear', 'aria-label': t('ds.filter_clear'), title: t('ds.filter_clear'), onclick: () => { setFilter(fm, fm.filter.task, fm.filter.job); focusTasks(fm); } }, icon('close', 14)))
        : null,
      fm.filter.ids
        ? el('span', { class: 'chip filter-chip', role: 'status', id: 'filter-ids-chip' },
          fm.filter.ids.text || t('md.eval_worst_chip', { n: fm.filter.ids.model, count: fm.filter.ids.list.length }),
          el('button', { type: 'button', class: 'chip-x', id: 'filter-ids-clear', 'aria-label': t('md.eval_worst_clear'), title: t('md.eval_worst_clear'), onclick: () => { setFilter(fm, fm.filter.task, fm.filter.job, { dataset: fm.filter.dataset }); focusTasks(fm); } }, icon('close', 14)))
        : null));
  if (focused) { const f = document.getElementById(focused); if (f) f.focus(); }
}
function taskSelectSync(fm, task, job) {
  return setFilter(fm, task, job, { reveal: true });
}
/** The Update button: reads the tasks again, CVAT job states included, and keeps the focus on it. */
async function refreshTasks(fm) {
  fm.view.focusAfter = '#tasks-refresh';
  await loadTasks(fm, true);
  toast(t('tasks.refreshed'), 'success', 2500);   // a visible answer even when nothing changed
}
function drawTasks(fm) {
  const head = el('div', { class: 'tasks-head' },
    el('h3', { class: 'tasks-title sr-only' }, t('tasks.title'), fm.tasks.length ? el('span', { class: 'count-badge' }, num(fm.tasks.length)) : null),   // the tab already names and counts them
    fm.tasks.length ? el('div', { class: 'tasks-head-actions' },
      fm.tasks.some((x) => x.remote)   // only tasks linked to CVAT have job states to read again
        ? el('button', { type: 'button', class: 'btn', id: 'tasks-refresh', title: t('tasks.refresh_help'), onclick: () => refreshTasks(fm) }, icon('refresh', 16), t('tasks.refresh'))
        : null,
      el('button', { type: 'button', class: 'btn primary', id: 'new-task-btn', onclick: () => fm.openNewTask() }, icon('plus', 16), t('tasks.new_title'))) : null);
  let body;
  if (fm.tasks.length) {
    body = tasksTable(fm.tasks, fm.tasksEnv);
  } else {
    body = dropZone({ iconName: 'images', title: t('tasks.none'), className: 'empty-tasks' },
      dropEntries((entries) => fm.openNewTask(entries)),
      el('button', { type: 'button', class: 'btn primary', id: 'new-task-btn', onclick: () => fm.openNewTask() }, icon('plus', 16), t('tasks.new_title')));
  }
  fill(fm.tasksBox, head, body);
  if (fm.view.focusAfter) {
    const f = fm.tasksBox.querySelector(fm.view.focusAfter);
    fm.view.focusAfter = null;
    if (f) f.focus();
  }
}
/** What the lightbox of this step offers: edit in FiftyOne, or the link to the annotator (keypoints projects). */
function lightboxOptions(fm, where) {
  return { ...where, edit: fm.canEditInApp() ? fm.editImage : null, annotate: fm.canEditPoints(),
    changed: () => { fm.refreshCounts(); fm.grid.reload(); } };
}
/** The link of "Editar no ActiveLabel" in the FiftyOne App (#807): `?image=<id>&edit=points` opens that image with
 *  the annotator on it (#1483); without `edit` the image opens in the lightbox. The parameters are taken out of the
 *  address, so a reload does not open it again. */
async function openFromLink(fm) {
  const params = new URLSearchParams(window.location.search);
  const id = params.get('image');
  if (!id) return;
  if (params.get('edit') === 'points') {
    window.location.replace(annotatorPath(fm.projectId, { image: id }));
    return;
  }
  params.delete('image');
  const query = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  try {
    const found = await api('GET', `/projects/${fm.projectId}/images?status=all&limit=1&ids=${encodeURIComponent(id)}`);
    const items = (found && found.items) || [];
    if (items.length) openLightbox(fm.projectId, items, 0, lightboxOptions(fm, {}));
    else toast(t('kpedit.not_found'), 'error', 8000);
  } catch (err) { toastError(err); }
}
/** A 404/409 means the task changed elsewhere (another tab): show the real state instead of a dead card. */
async function reloadIfChanged(fm, err) {
  if (err.status !== 404 && err.status !== 409) return false;
  fm.view.renaming = null;
  fm.view.renameDraft = null;
  await fm.refreshProject();
  await loadTasks(fm);
  fm.grid.reload();
  return true;
}
async function deleteTask(fm, task) {
  const ok = await confirmDialog({
    title: t('tasks.delete_title', { name: task.name }),
    /* a task that is also in CVAT stays there unless the comparison with CVAT is told to delete it too (#684) */
    text: [tn('tasks.delete_text', task.images), task.remote || task.cvat === 'ready' ? t('tasks.delete_text_cvat') : null].filter(Boolean).join(' '),
    confirmLabel: t('tasks.delete_confirm'),
  });
  if (!ok) return;
  try {
    const send = (extra) => api('DELETE', `/projects/${fm.projectId}/tasks/${task.id}`, { json: { confirm: true, ...extra } });
    let r;
    try {
      r = await send({});
    } catch (err) {
      /* frozen data split versions hold images of the task: name them and delete the task only if the person also deletes them (#875) */
      if (err.code !== 'task_used_by_versions') throw err;
      const p = err.params || {};
      const text = [
        tn('tasks.delete_versions_text', p.images, errorParams({ versions: p.versions })),
        p.runs && p.runs.length ? t('tasks.delete_versions_runs', errorParams({ runs: p.runs })) : null,
        p.models && p.models.length ? t('tasks.delete_versions_models', errorParams({ models: p.models })) : null,
      ].filter(Boolean).join(' ');
      const again = await confirmDialog({ title: t('tasks.delete_versions_title', { name: task.name }), text, confirmLabel: t('tasks.delete_versions_confirm') });
      if (!again) return;
      r = await send({ delete_versions: true });
      if (fm.ctx.panels.datasets.mounted) fm.ctx.panels.datasets.refresh(); else fm.ctx.panels.datasets.count();
    }
    toast(tn('tasks.deleted', Number(r && r.deleted) || 0), 'success', 5000);
  } catch (err) { toastError(err); await reloadIfChanged(fm, err); return; }
  fm.expanded.delete(task.id);
  await fm.refreshProject();
  await loadTasks(fm);
  fm.grid.reload();
  refreshDataSteps(fm);
}
function reload(fm) { loadTasks(fm); loadVersions(fm); loadMap(fm); fm.grid.reload(); }
/* the steps that show the images (Explore, Curation) read them again once the images changed */
function refreshDataSteps(fm) {
  for (const step of ['explore', 'curation']) { const panel = fm.ctx.panels[step]; if (panel && panel.mounted) panel.refresh(); }
}
