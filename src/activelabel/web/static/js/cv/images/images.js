// @ts-check
/* Step 1, Images: the gallery and the tasks and jobs of the project. The New task dialog (files and videos) is in
 * new_task.js, and what opens in CVAT or FiftyOne in task_open.js. */
import { annotatorPath } from '../annotator/annotator_queue.js';
import { bulkClassBar } from './bulk_class.js';
import { folderImportOffer } from './class_folders_offer.js';
import { exploreCard } from './explore_card.js';
import { galleryFilters, noFilters } from './gallery_filters.js';
import { readMap } from './gallery_map.js';
import { imageGrid } from './grid.js';
import { lightboxIsOpen, openLightbox } from './lightbox.js';
import { withImageParam } from './lightbox_address.js';
import { thumbLabels } from './thumb_labels.js';
import { newTaskDialog } from './new_task.js';
import { drawTasks, initTasksTab, loadTasks } from './tasks_tab.js';
import { toastTaskChanged } from './tasks_table.js';
import { taskOpening } from './task_open.js';
import { clearOnPageEscape, drawSelection, refreshDataSteps } from './gallery_selection.js';
import { drawFilter, filterFromUrl, filterToUrl, searchFromUrl, searchToUrl, setFilter } from './task_filter.js';
import { galleryFromSearch, galleryToUrl, splitKey, splitOf, withoutGallery } from './gallery_address.js';
import { readImages } from './id_lists.js';
import { knownClasses, sayDropped, splitExists } from './gallery_stale.js';
import { savedFilters } from './saved_filters.js';
import { api, errorParams } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { refuseTaskWhileBusy } from '../../shell/project_delete.js';
import { fmtBytes, num, t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toast, toastError } from '../../shell/toast.js';
import { can, targetsOf } from '../../shell/capabilities.js';

/**
 * The state of the Images step, shared by its helpers.
 * @typedef {object} ImagesStep
 * @property {*} page The project page.
 * @property {*} ctx The context of the project page (`project`, `links`, `panels`, ...).
 * @property {() => boolean} hasImages Whether the project has images.
 * @property {(job: object) => Promise<void>} jobStarted Follows a job that was started.
 * @property {number} projectId The project.
 * @property {Record<string, any>|null} [askedFilters] The side filters another step asked the gallery to show (classes #3224, status #4094), until the step mounts.
 * @property {() => Promise<void>} refreshCounts Reads the counts of the project again.
 * @property {() => Promise<void>} refreshProject Reads the project again.
 * @property {(step: string, focus?: boolean, fromAddress?: boolean) => void} showTab Shows a step of the page (`fromAddress`: the address already names it, no history entry).
 * @property {(step: string, title: string, tabs: object[], first: string) => *} tabsView Builds the tabs of a step.
 * @property {HTMLElement} node The panel of the step.
 * @property {HTMLElement} gridTitle The heading of the panel (for screen readers).
 * @property {*} panel What the page sees of the step: `node`, `mounted`, `mount`, `refresh`, `show`, ...
 * @property {*} newTask The New task dialog.
 * @property {(entries?: *, title?: string, mode?: 'images'|'video'|null) => void} openNewTask Opens it, with the files dropped if any, the key of the title the button gave it and the tab to open on.
 * @property {() => Promise<void>} offerClassFolders Offers the class folders when a folder import has finished (#3584).
 * @property {(task: *, job?: number|null) => object[]} openItems What a task or job can be opened in.
 * @property {() => boolean} canEditInApp Whether the FiftyOne App can edit the labels.
 * @property {() => boolean} canAnnotate Whether the annotator of the app labels this type (every type but regression).
 * @property {(img: object) => Promise<void>} editImage Edits one image in the App.
 * @property {(ids: string[]) => Promise<void>} editImages Edits the images selected in the App.
 * @property {any[]} tasks The page of tasks the Tasks and jobs tab shows (#1701).
 * @property {{task: *, job: *, dataset: *, ids?: *}} filter The filter of the grid: a task or job, a part of a dataset
 *   version (step 4), or a list of ids (step 6, Next images).
 * @property {{renaming: *, renameDraft: string|null, focusAfter: string|null, busy: Set<string>}} view What the task cards share.
 * @property {Set<number>} expanded The tasks whose jobs are shown.
 * @property {number} mapTotal The images on the similarity map.
 * @property {*} exploreCard The card that leads to the map.
 * @property {HTMLElement} excludedNote The note shown when every image is excluded.
 * @property {boolean} [popstateBound] Whether the listener of the browser's Forward is set (once per step).
 * @property {boolean} [escBound] Whether the Esc listener of the page is set (once per step, #4426).
 * @property {HTMLElement} excludedLink The button of the view controls that opens the Excluded tab while some images are (it
 *   takes a place that already exists, so excluding the first image moves nothing).
 * @property {any[]} versions The dataset versions, newest first.
 * @property {Promise<void>} versionsRead The versions being read (#4532).
 * @property {boolean} [versionsKnown] The versions were read (a part is only left out of the filter then).
 * @property {HTMLElement} tasksBox The Tasks and jobs tab.
 * @property {HTMLElement} filterBox The filter of a task, a part or a list.
 * @property {HTMLElement} taskTabs The task and job pickers over the gallery (#1701).
 * @property {*} [taskPicker] The task picker.
 * @property {*} [jobPicker] The job picker.
 * @property {*} [chosenTask] The task the gallery is filtered by, as the server gave it.
 * @property {*} [chosenJob] The job the gallery is filtered by.
 * @property {number} [taskCount] How many tasks the project has.
 * @property {import('./tasks_list.js').TaskQuery} [taskQuery] The search, filter, sort and page of the Tasks and jobs tab.
 * @property {number} [taskGen] Counts the reads of the tasks (an older answer is dropped).
 * @property {number} [taskTotal] How many tasks the search and the filter keep.
 * @property {boolean} [linked] Whether a task is linked with CVAT.
 * @property {Map<number, *>} [jobsOf] The jobs read so far of each unfolded task.
 * @property {Map<number, {q: string, progress: string}>} [jobQuery] The job number and progress filter typed under each task.
 * @property {HTMLElement} [tasksHead] The head of the Tasks and jobs tab.
 * @property {HTMLElement} [newTaskBtn] The New task button, at the right of the tab row.
 * @property {HTMLElement} [addBtn] The Add images button of the Gallery, at the right of the tab row.
 * @property {HTMLElement} [tasksToolbar] Its search bar.
 * @property {HTMLElement} [tasksBody] Its table and pager.
 * @property {*} thumbs The labels of the thumbnails.
 * @property {string} sort The order of the gallery.
 * @property {HTMLElement} labelsButton The Labels switch.
 * @property {HTMLSelectElement} sortSelect The order.
 * @property {*} grid The grid of the gallery.
 * @property {HTMLElement} tools The view controls.
 * @property {*} side The side filters.
 * @property {*} saved The chip of the saved filters (#3993).
 * @property {number} galleryTotal The images the gallery shows.
 * @property {*} [facets] The counts of the grid by filter option (its tags offered by the tag editor, #4119).
 * @property {string} loadedCounts The counts of the project the grid was drawn with (#1677).
 * @property {HTMLElement} selCount How many images are selected.
 * @property {HTMLElement} selLead The start of the selection bar.
 * @property {HTMLElement} selActions What can be done with the selection.
 * @property {HTMLElement} selBar The selection bar.
 * @property {HTMLElement} selToggle Select all (N) or Clear selection (n), at the top of the gallery.
 * @property {*} bulk The class of the selected images.
 * @property {*} tasksEnv What the table of the tasks needs of the step.
 * @property {*} imageTabs The tabs of the step.
 */

/**
 * The Images step: the gallery with its filters, the tasks and jobs.
 * @param {object} page What the project page gives each step (`ctx`, `projectId`, `refreshProject`, `tabsView`, ...).
 * @returns {object} The panel: its `node` (the section of the step), `mounted`, and the functions the page calls
 *   (`mount`, `refresh`, `show`, `showDataset`, `showTask`, `showIds`, `showSearch`, `forgetDataset`).
 */
export function imagesPanel(page) {
  /** @type {ImagesStep} */
  const step = /** @type {*} */ ({ page });

  createParts(step);
  buildGallery(step);
  buildSelection(step);
  buildTabs(step);
  wirePanel(step);
  return step.panel;
}

/** what the step reads from the page, the New task dialog, the ways out to CVAT and FiftyOne, and the state of the tasks
 *  @param {ImagesStep} step */
function createParts(step) {
  step.ctx = step.page.ctx;
  step.ctx.gallerySelected = () => [...step.grid.selected];   // the Pre-annotate tab can take the selection (#1809)
  step.hasImages = step.page.hasImages;
  step.jobStarted = step.page.jobStarted;
  step.projectId = step.page.projectId;
  step.refreshCounts = step.page.refreshCounts;
  step.refreshProject = step.page.refreshProject;
  step.showTab = step.page.showTab;
  step.tabsView = step.page.tabsView;
  step.node = el('section', { class: 'panel', id: 'panel-images', 'aria-labelledby': 'h-images' });
  /* the one visible title of the step is the h1 of the page; this heading names the panel for screen readers and takes the focus when the selection bar goes away */
  step.gridTitle = el('span', { id: 'h-images', class: 'sr-only', tabindex: '-1' }, t('step.images'));
  step.panel = { node: step.node, mounted: false };
  /* the dialog that makes a task from files or a video; after a task was made the page redraws itself here */
  step.newTask = newTaskDialog(step.page, {
    onTasksChanged: async () => {
      await step.refreshProject();
      await loadTasks(step);
      step.grid.reload();
      refreshDataSteps(step);
    },
    onClassesApplied: async () => { await step.refreshProject(); step.grid.reload(); step.refreshCounts(); },
  });
  step.openNewTask = step.newTask.open;
  const { openItems, canEditInApp, canAnnotate, editImage, editImages } = taskOpening(step.page);
  Object.assign(step, { openItems, canEditInApp, canAnnotate, editImage, editImages });
  // ---- tasks (cards), and the filter of the grid
  step.tasks = [];
  /** @type {{task: *, job: *, dataset: *, ids?: *}} */
  step.filter = { task: null, job: null, dataset: null, ids: null }; // dataset: {n, part|fold} set from step 4; ids: {list, model, text, evaluation} the worst images of a model (step 6; `evaluation`: the lightbox draws what its evaluation found, #2545), or a list named by `text` (next images, #149)
  /* what the task cards share: the id of the task being renamed, the text typed so far (kept if the cards are redrawn) and
     the selector to focus once the cards are drawn */
  step.view = { renaming: null, renameDraft: null, focusAfter: null, busy: new Set() };
  step.expanded = new Set();
  step.mapTotal = 0; // the images on the similarity map
  step.exploreCard = exploreCard({ projectId: step.projectId });
  step.excludedNote = el('div', { class: 'callout', role: 'status', hidden: true });
  step.excludedLink = el('button', { type: 'button', class: 'btn small', id: 'gallery-view-excluded-some', hidden: true, onclick: () => openExcluded(step) });
  step.versionsRead = Promise.resolve();   // the versions being read: a part of a version is checked once they are (#4532)
  step.versions = []; // the dataset versions, newest first: their parts filter the gallery (#863)
  step.tasksBox = el('div', { class: 'tasks-wrap' });
  step.filterBox = el('div', { class: 'task-filter' });
  step.taskTabs = el('div', { class: 'task-pickers', role: 'group', 'aria-label': t('tasks.filter_task'), hidden: true }); // the task and job pickers (#1701)
}

/**
 * One class per image (classification): the count of objects says nothing, so the card and the order leave it out (#1685).
 * @param {ImagesStep} step
 * @returns {boolean} Whether the project has one class per image.
 */
const isSingleClass = (step) => can(step.ctx.project, 'single_class');
/** Takes "Most objects" out of the order of a classification project, and back to the default when it was chosen.
 *  @param {ImagesStep} step */
function syncSort(step) {
  const option = /** @type {HTMLOptionElement} */ (step.sortSelect.querySelector('option[value="objects"]'));
  const single = isSingleClass(step);
  option.hidden = single;
  option.disabled = single;
  if (single && step.sort === 'objects') { step.sort = ''; step.sortSelect.value = ''; step.grid.reload(); }
}

/** the gallery: its view controls, the grid and the side filters
 *  @param {ImagesStep} step */
function buildGallery(step) {
  /* the view of the gallery (#863): labels over the thumbnails, their size and the order */
  step.thumbs = thumbLabels({ projectId: step.projectId });
  step.sort = '';
  step.labelsButton = el('button', { type: 'button', class: step.thumbs.on() ? 'chip-btn active' : 'chip-btn', id: 'gallery-labels', 'aria-pressed': String(step.thumbs.on()) }, t('gal.labels'));
  step.sortSelect = el('select', { id: 'gallery-sort' },
    ...[['', 'gal.sort_default'], ['added', 'gal.sort_added'], ['added_desc', 'gal.sort_added_desc'], ['name', 'gal.sort_name'], ['objects', 'gal.sort_objects']]
      .map(([value, key]) => el('option', { value }, t(key))));
  step.grid = imageGrid({
    projectId: step.projectId,
    selectable: true,
    onSelect: () => drawSelection(step),
    query: () => ({
      status: 'active',
      task: step.filter.task,
      job: step.filter.job,
      dataset: step.filter.dataset,
      partsOf: shownVersion(step) ? shownVersion(step).version : null,   // the parts of the version shown are counted (#4583)
      ids: step.filter.ids ? step.filter.ids.list : null,
      ...step.side.query(),
      sort: step.sort,
      facets: true,
      emptyText: step.side.query().name ? t('gal.search_empty', { name: step.side.query().name }) : step.side.active() ? t('gal.empty') : step.filter.task != null || step.filter.dataset || step.filter.ids ? t('tasks.filter_empty') : allExcluded(step) ? t('images.none_active') : t('grid.no_images'),
    }),
    onOpen: (items, i, where) => openLightbox(step.projectId, items, i, lightboxOptions(step, where)),
    targets: () => targetsOf(step.ctx.project),
    onValue: () => valueSaved(step),
    onLoad: (total, facets) => { step.facets = facets; countParts(step); galleryToUrl({ filters: step.side.state(), sort: step.sort, page: step.grid.page(), split: step.filter.dataset }); step.saved.sync(); syncSort(step); step.loadedCounts = countsKey(step); drawExcludedNote(step); step.side.setFacets(facets, total); step.galleryTotal = total; drawSelection(step); },
    decorate: step.thumbs.decorate,
    classes: () => (step.ctx.project ? step.ctx.project.classes : []),
    colors: () => (step.ctx.project ? step.ctx.project.class_colors : {}),
    single: () => isSingleClass(step),
    jump: true,
  });
  /* one button for the whole selection, always at the top (#3569): Select all (N) or Clear selection (n) */
  step.selToggle = el('span', { class: 'sel-toggle-slot', id: 'gallery-select-toggle' });   // holds the shared Select all / Clear selection button (#3754)
  step.tools = el('div', { class: 'gf-tools' }, step.selToggle, step.excludedLink, step.labelsButton,
    el('label', { class: 'sr-only', for: 'gallery-sort' }, t('gal.sort')), step.sortSelect);
  /* the side filters (#863): status, classes, size and objects per image, with the counts of the server */
  /* the saved filters (#3993): a chip of the bar applies one by its name; the address keeps it */
  step.saved = savedFilters({ projectId: step.projectId, filters: () => ({ ...step.side.state(), split: splitKey(step.filter.dataset) }), apply: (f) => applySaved(step, f) });
  step.side = galleryFilters({
    project: () => step.ctx.project,
    classes: () => (step.ctx.project ? step.ctx.project.classes : []),
    colors: () => (step.ctx.project ? step.ctx.project.class_colors : {}),
    onChange: () => step.grid.reload(),
    tools: step.tools,
    lead: step.taskTabs,   // the Task picker is a control of the same bar (#2268)
    saved: step.saved.node,
    /* the parts of the newest dataset version (or of the one step 4 sent), as one more group (#863) */
    split: {
      version: () => shownVersion(step),
      current: () => step.filter.dataset,
      choose: (part) => { step.filter = { ...step.filter, dataset: part }; drawFilter(step); step.grid.reload(); },
    },
  });
  step.grid.node.classList.add('gallery-grid'); // whole images, so the labels near an edge show
  step.grid.node.classList.toggle('no-labels', !step.thumbs.on());
  step.labelsButton.addEventListener('click', () => {
    const on = !step.thumbs.on();
    step.thumbs.setOn(on);
    step.labelsButton.setAttribute('aria-pressed', String(on));
    step.labelsButton.classList.toggle('active', on);
    step.grid.node.classList.toggle('no-labels', !on);
  });
  step.sortSelect.addEventListener('change', () => { step.sort = step.sortSelect.value; step.grid.reload(); });
}

/** The dataset version whose parts the filters offer: the one of the part in use, else the newest (#863).
 *  @param {ImagesStep} step
 *  @returns {*} The version, or null without one. */
function shownVersion(step) {
  return (step.filter.dataset && step.versions.find((v) => v.version === step.filter.dataset.n)) || step.versions[0] || null;
}

/** Counts the parts of the version again when the last counts came before the versions were read (#4583).
 *  @param {ImagesStep} step */
function countParts(step) {
  if (!step.facets || step.facets.split || !shownVersion(step)) return;
  step.grid.facets().then((facets) => { if (facets && facets.split) { step.facets = facets; step.side.setFacets(facets, step.galleryTotal); } });
}

/** Puts a saved filter on the gallery: the side filters and the part of a dataset version it kept (#4394).
 *  @param {ImagesStep} step
 *  @param {Record<string, any>} f The filters, with `split` as `splitKey` wrote it.
 *  @returns {Promise<Record<string, any>>} The filters put, without the values that no longer exist (#4586). */
function applySaved(step, f) {
  const { split, ...side } = f;
  step.side.restore(/** @type {*} */ (withKnownClasses(step, side)));
  step.filter = { ...step.filter, dataset: splitOf(split) };
  drawFilter(step);
  return Promise.resolve(step.versionsRead).then(() => {
    dropGoneSplit(step);   // a deleted version leaves the filter (#4532)
    step.grid.reload();
    return { ...step.side.state(), split: splitKey(step.filter.dataset) };
  });
}

/** The filters without the classes the project no longer has, which are said (#4532).
 *  @param {ImagesStep} step
 *  @param {Record<string, any>} f The side filters.
 *  @returns {Record<string, any>} The filters kept. */
function withKnownClasses(step, f) {
  if (!step.ctx.project || !Array.isArray(f.classes)) return f;
  const { kept, dropped } = knownClasses(f.classes, step.ctx.project.classes || []);
  sayDropped(dropped);
  return dropped.length ? { ...f, classes: kept } : f;
}

/** Leaves the part of a dataset version that no longer exists out of the filter and says so (#4532).
 *  @param {ImagesStep} step
 *  @returns {boolean} True when it left. */
function dropGoneSplit(step) {
  const split = step.filter.dataset;
  if (!step.versionsKnown || splitExists(split, step.versions)) return false;
  step.filter = { ...step.filter, dataset: null };
  drawFilter(step);
  sayDropped([t('gal.split', { n: split.n })]);
  return true;
}

/** the bar of the images selected and the class of the selected images
 *  @param {ImagesStep} step */
function buildSelection(step) {
  /* the images selected in the gallery and what can be done with them (#863): the bar shows once one is selected and
     stays at the bottom of the view while the grid scrolls */
  step.galleryTotal = 0;
  step.selCount = el('span', { class: 'sel-count', 'aria-live': 'polite' });
  step.selLead = el('span', { class: 'sel-lead' });
  step.selActions = el('span', { class: 'sel-actions' });
  step.selBar = el('div', { class: 'sel-bar', id: 'gallery-selection', role: 'region', 'aria-label': t('gal.selection'), hidden: true },
    step.selLead, step.selActions);
  onLanguage(step.selBar, () => drawSelection(step));   // the count and "Select all (n)" join numbers and words
  /* the class of the selected images (#1415) */
  step.bulk = bulkClassBar({
    projectId: step.projectId, project: () => step.ctx.project, grid: step.grid,
    changed: () => { step.refreshProject(); step.refreshCounts(); refreshDataSteps(step); },
  });
}

/** the two tabs of the step, Gallery and Tasks and jobs, under the title of the panel
 *  @param {ImagesStep} step */
function buildTabs(step) {  /* what the table of the tasks needs of the step */
  step.tasksEnv = {
    projectId: step.projectId, view: step.view, expanded: step.expanded, openItems: step.openItems, canAnnotate: step.canAnnotate, filter: () => step.filter, select: (task, job) => taskSelectSync(step, task, job), redraw: () => drawTasks(step), reload: (refresh) => loadTasks(step, refresh),
    remove: (task) => deleteTask(step, task), changed: (err) => reloadIfChanged(step, err),
  };
  initTasksTab(step);
  step.addBtn = el('button', { type: 'button', class: 'btn primary', id: 'gallery-add', onclick: () => step.openNewTask(undefined, 'images.add') }, icon('plus', 16), t('images.add'));
  step.imageTabs = step.tabsView('images', t('step.images'), [
    /* the gallery's one primary action (#336): adding images opens the New task dialog, as in Tasks and jobs */
    { id: 'gallery', label: t('images.tab_gallery'), primary: [step.addBtn], nodes: [el('div', { class: 'grid-head' },
      el('div', { class: 'grid-head-actions' }, step.filterBox)), step.excludedNote, step.exploreCard.node,
      el('div', { class: 'gf-layout' }, step.side.panel, el('div', { class: 'gf-main' }, step.side.bar, step.bulk.notice, step.grid.node, step.selBar))] },   // the bar after the grid, held at the foot of the window: a click that selects never moves the thumbnails (#4118)
    { id: 'tasks', label: t('images.tab_tasks'), nodes: [step.tasksBox], primary: [step.newTaskBtn] },
  ], 'gallery');
  const offer = folderImportOffer({
    ctx: step.ctx, projectId: step.projectId,
    onApplied: async () => { await step.refreshProject(); step.grid.reload(); step.refreshCounts(); },
  });
  step.offerClassFolders = offer.watch;
  step.ctx.watchers.push(offer.watch);   // a folder imported by path may hold class folders (#3584)
  add(step.node,
    step.gridTitle,
    offer.box,
    step.imageTabs.node,
    ...step.newTask.nodes);
}

/** The Overview's "Add images" asked for the dialog: it opens now that the step is on screen (#1686).
 *  @param {ImagesStep} step */
function openAsked(step) {
  if (!step.ctx.openNewTask) return;
  step.ctx.openNewTask = false;
  step.openNewTask(undefined, 'images.add');
}

/**
 * Shows the whole gallery with some side filters set, as another step asks (classes #3224, status #4094).
 * @param {ImagesStep} step
 * @param {Record<string, any>} filters The side filters to set (the others are cleared).
 * @returns {void}
 */
function showFiltered(step, filters) {
  step.filter = { task: null, job: null, dataset: null };
  step.chosenTask = null;
  step.chosenJob = null;
  step.side.clear();
  step.side.restore({ ...noFilters(), ...filters });
  if (!step.panel.mounted) step.askedFilters = filters;   // the first mount of the step reads the address, which does not have them yet
  step.imageTabs.select('gallery', false, true);
  drawFilter(step);
  step.grid.reload();
}

/** Counts the images of a list read from the address (a link or a search) that the gallery still finds: the chip then
 *  shows that count and how many of the list are gone (#4590). A failed count leaves the count of the list.
 *  @param {ImagesStep} step
 *  @returns {Promise<void>} Resolves once counted. */
async function countFound(step) {
  const ids = step.filter.ids;
  let found;
  try {
    found = await readImages(step.projectId, new URLSearchParams({ status: 'active', offset: '0', limit: '1', ids_only: 'true' }), ids.list);
  } catch { return; }
  if (step.filter.ids !== ids) return;   // another filter came meanwhile
  ids.found = Number(found.total) || 0;
  drawFilter(step);
}

/** what the project page calls on the panel, and the ways other steps send the person here
 *  @param {ImagesStep} step */
function wirePanel(step) {  /* a project without images opens on its tasks, where images are added (unless the person chose a tab before) */
  step.panel.mount = () => {
    const linked = new URLSearchParams(window.location.search).has('image');
    if (!linked && !step.imageTabs.remembered && !step.hasImages()) {
      step.imageTabs.select('tasks');
      if (window.location.hash.startsWith('#images')) window.history.replaceState(null, '', '#images/tasks');   // the address follows the tab that opened
    }
    const asked = filterFromUrl(window.location.search);   // a reload or a link keeps the gallery filtered by a task and job
    if (asked) setFilter(step, asked.task, asked.job, { load: false });
    const searched = searchFromUrl(window.location.search);   // ... or by the images of a search by text or of a link (#3984)
    if (searched) { step.filter = { task: null, job: null, dataset: null, ids: { list: searched.list, model: null, text: '', search: searched.text, evaluation: false, found: null, more: searched.more } }; drawFilter(step); countFound(step); }
    const shown = galleryFromSearch(window.location.search);   // ... and by the side filters, the order and the page (#1870)
    if (shown.split && !step.filter.dataset) { step.filter = { ...step.filter, dataset: shown.split }; drawFilter(step); }   // ... and by the part of a dataset version (#4394)
    step.side.restore(withKnownClasses(step, step.askedFilters ? { ...shown.filters, ...step.askedFilters } : shown.filters));
    step.askedFilters = null;
    step.sort = shown.sort;
    step.sortSelect.value = shown.sort;
    const versions = loadVersions(step, false);   // the parts of the dataset versions are a group of the filters from the first load, not only after another step (#863)
    loadMap(step);
    step.saved.load();   // a saved filter the address names is applied once the list is read
    const first = step.filter.dataset ? versions.then(() => step.grid.reload(shown.page)) : step.grid.reload(shown.page);   // a part of a deleted version leaves first (#4532)
    const reading = Promise.allSettled([loadTasks(step), first]);   // the step shows a skeleton until both answered (#1103)
    reading.then(() => { openFromLink(step); step.offerClassFolders(); });   // the jobs may have been read before the project was   // once the page of the grid is there, the window can turn through it
    if (!step.escBound) { step.escBound = true; clearOnPageEscape(step); }   // Esc clears the selection from anywhere on the page (#4426)
    if (!step.popstateBound) {   // once per step, however many times it is reloaded
      step.popstateBound = true;
      const onPop = () => {
        if (!step.grid.node.isConnected) { window.removeEventListener('popstate', onPop); return; }   // the gallery was left
        if (!lightboxIsOpen() && window.location.hash.startsWith('#images')) openFromLink(step);   // Forward onto an image of the address
      };
      window.addEventListener('popstate', onPop);
    }
    reading.then(() => openAsked(step));
    return reading;
  };
  step.panel.refresh = () => reload(step);
  step.panel.show = async () => { await step.refreshCounts(); openAsked(step);   // coming back from another step: an import, an apply, a sync or the Excluded tab changed the counts
    /* the grid and its facets are read again when the counts are not the ones the grid was drawn with, so a plain tab
       switch keeps the scroll and the selection (#1677) */
    drawExcludedNote(step); loadTasks(step); loadVersions(step); loadMap(step);
    if (step.loadedCounts !== countsKey(step)) step.grid.reload();
  };
  /** Step 4 sends the person here to see one part of a dataset version. */
  step.panel.showDataset = (n, part, fold = null) => {
    step.filter = { task: null, job: null, dataset: { n, part, fold } };
    step.chosenTask = null;
    step.chosenJob = null;
    step.side.clear();   // the list another step sends is shown whole
    step.imageTabs.select('gallery', false, true);
    drawFilter(step);
    step.grid.reload();
  };
  /** The summary of the annotations sends the person here to see the images of the classes under the goal (#3224). */
  step.panel.showClasses = (classes) => showFiltered(step, { classes });
  /** The panel "Labels" of the summary shows the images of a status: annotated, or still to annotate (#4094). */
  step.panel.showStatus = (annotated) => showFiltered(step, { annotated });
  /** The pre-annotation tab sends the person here to review the values a model suggested for a task (#712); the tasks
   *  and jobs of Annotate show the images of a task or of one of its jobs (#4094). */
  step.panel.showTask = (taskId, job = null) => {
    step.side.clear();   // the list another step sends is shown whole
    step.imageTabs.select('gallery', false, true);
    setFilter(step, taskId, job, { taskItem: step.tasks.find((x) => x.id === taskId) || null });
  };
  /** Step 6 sends the person here to see the worst images of a model's evaluation (#611); the Next images tab
   *  (#149) sends a round or the review order, named by `text` (the images keep the order given); `evaluation` is true for the worst images, whose window says what the model found (#2545). */
  step.panel.showIds = (ids, model, text = '', evaluation = false) => {
    step.filter = { task: null, job: null, dataset: null, ids: { list: ids, model, text, evaluation } };
    filterToUrl(null, null);   // the address no longer names a task, nor the images of a search (#3984)
    step.chosenTask = null;
    step.chosenJob = null;
    step.side.clear();   // the list another step sends is shown whole
    step.imageTabs.select('gallery', false, true);
    drawFilter(step);
    step.grid.reload();
  };
  /** Curation sends the best matches of its search by text (#3984): the chip names the search, and the address keeps
   *  it (`?ids=&text=`), as in the Continuous Learning. */
  step.panel.showSearch = (ids, text) => {
    step.panel.showIds(ids, null);
    step.filter.ids.search = text;
    step.filter.ids.more = searchToUrl(ids, text);   // the open gallery keeps every image; the chip says the address could not (#4591)
    drawFilter(step);
  };
  /** A deleted dataset version can no longer filter the gallery (every load would answer 404). */
  step.panel.forgetDataset = (n) => {
    step.versions = step.versions.filter((v) => v.version !== n);
    step.side.redraw();
    if (!step.filter.dataset || step.filter.dataset.n !== n) return;
    step.filter = { ...step.filter, dataset: null };
    drawFilter(step);
    if (step.panel.mounted) step.grid.reload();
  };
}

/** the counts of the project as one string, to tell whether the grid was drawn with the current ones (#1677)
 *  @param {ImagesStep} step
 *  @returns {string} */
function countsKey(step) {
  return JSON.stringify((step.ctx.project || {}).counts || {});
}

/**
 * The gallery shows how many images are excluded (#1628) and sends the person to the Excluded tab of Curation to restore them;
 * when every image is excluded the note also says there is nothing active to show.
 * @param {ImagesStep} step
 * @returns {number} The excluded images of the project.
 */
function excludedCount(step) {
  return ((step.ctx.project || {}).counts || {}).excluded || 0;
}
/**
 * @param {ImagesStep} step
 * @returns {boolean} Whether the project has images and every one is excluded.
 */
function allExcluded(step) {
  return excludedCount(step) > 0 && !((step.ctx.project || {}).counts || {}).active;
}
/** Opens the Excluded tab of Curation.
 *  @param {ImagesStep} step */
function openExcluded(step) {
  /* a history entry of its own (Back returns to the gallery as it was) whose address keeps nothing of the gallery: the
     step then takes it as its own address (#4597) */
  window.history.pushState(null, '', `${window.location.pathname}${withoutGallery(window.location.search)}${window.location.hash}`);
  step.showTab('curation', true, true);
  if (step.ctx.panels.curation) step.ctx.panels.curation.showExcluded();
}
/** Says how many images are excluded. With every image excluded there is no grid to move, so a note says it with a
 *  button; with only some, one button with the count joins the view controls (the toast of excluding already said
 *  where to restore them, and a block above the filters would push the grid down, #2749).
 *  @param {ImagesStep} step */
function drawExcludedNote(step) {
  step.exploreCard.update((step.ctx.project || {}).counts, step.mapTotal);
  const count = excludedCount(step);
  const all = allExcluded(step);
  step.excludedLink.hidden = count === 0 || all;
  step.excludedLink.textContent = `${t('images.view_excluded')} (${num(count)})`;
  step.excludedNote.hidden = !all;
  if (!all) return;
  const view = el('button', { type: 'button', class: 'btn primary', id: 'gallery-view-excluded', onclick: () => openExcluded(step) }, t('images.view_excluded'));
  fill(step.excludedNote, icon('info'), el('div', null, el('p', null, tn('images.all_excluded', count)), view));
}
/** Reads the dataset versions again (one may have been made or deleted in step 4); a part of a version that no longer
 *  exists leaves the filter (#4532).
 *  @param {ImagesStep} step
 *  @param {boolean} [reload] Read the grid again when a part left (the first load reads it afterwards).
 *  @returns {Promise<void>} Resolves once they are read and checked. */
function loadVersions(step, reload = true) {
  step.versionsRead = readVersions(step).then(() => { if (dropGoneSplit(step) && reload) step.grid.reload(); });
  return step.versionsRead;
}
/** Reads the dataset versions of the project.
 *  @param {ImagesStep} step
 *  @returns {Promise<void>} Resolves once they are read (none when they cannot be). */
async function readVersions(step) {
  try {
    step.versions = (await api('GET', `/projects/${step.projectId}/datasets`)).versions || [];
    step.versionsKnown = true;
  } catch (err) {
    step.versions = [];   // the gallery works without the parts; step 4 says what is wrong
    step.versionsKnown = false;   // not read: a part of a version is not left out on a guess
  }
  step.side.redraw();
  countParts(step);
}
/** Reads the clusters of the similarity map (#1288): the Cluster group of the filters, while the project has a map.
 *  @param {ImagesStep} step */
async function loadMap(step) {
  step.mapTotal = await readMap({ projectId: step.projectId, side: step.side });
  drawExcludedNote(step);
}
/**
 * Filters the gallery by the task (and job) a picker chose, and shows the gallery.
 * @param {ImagesStep} step
 * @param {number|null} task The task id, or null for every task.
 * @param {number|null} job The job number inside the task, or null for every job.
 */
function taskSelectSync(step, task, job) {
  return setFilter(step, task, job, { reveal: true, taskItem: step.tasks.find((x) => x.id === task) || null });
}
/**
 * After a value of a regression image is saved (on its card or in the viewer): the counts and the side filter follow it (#3137).
 * @param {ImagesStep} step
 */
function valueSaved(step) {
  step.refreshCounts();
  step.grid.facets().then((facets) => { if (facets) step.side.setFacets(facets, step.galleryTotal); });
}
/**
 * What the lightbox of this step offers: the link to the annotator, and the edit in FiftyOne.
 * @param {ImagesStep} step
 * @param {Record<string, any>} where Where the lightbox opens and what to do when it closes (see openingAt of the grid).
 * @returns {Record<string, any>} The options of the lightbox.
 */
function lightboxOptions(step, where) {
  const ids = step.filter.ids;
  return { ...where, gallery: true, targets: targetsOf(step.ctx.project), onValue: () => { valueSaved(step); step.grid.refresh(); }, evaluation: ids && ids.evaluation ? ids.model : null, edit: step.canEditInApp() ? step.editImage : null, annotate: step.canAnnotate(),
    changed: () => { step.refreshCounts(); step.grid.refresh(); } };   // the grid keeps its page and selection (#4531)
}
/** The link of "Editar no ActiveLabel" in the FiftyOne App (#807): `?image=<id>&edit=points` opens that image with
 *  the annotator on it (#1483); without `edit` the image opens in the lightbox, which keeps `image` in the address
 *  (#2516: F5 reopens it, Back closes it).
 *  @param {ImagesStep} step */
async function openFromLink(step) {
  const params = new URLSearchParams(window.location.search);
  const id = params.get('image');
  if (!id) return;
  if (params.get('edit') === 'points') {
    window.location.replace(annotatorPath(step.projectId, { image: id }));
    return;
  }
  const at = step.grid.items().findIndex((img) => img.id === id);
  if (at >= 0) { step.grid.open(at); return; }   // the image is on the page of the grid: the window turns through its neighbors
  try {
    const found = await api('GET', `/projects/${step.projectId}/images?status=all&limit=1&ids=${encodeURIComponent(id)}`);
    const items = (found && found.items) || [];
    if (items.length) openLightbox(step.projectId, items, 0, lightboxOptions(step, {}));
    else { toast(t('error.image_not_found'), 'error', 8000); window.history.replaceState(window.history.state, '', withImageParam(window.location.href, '')); }
  } catch (err) { toastError(err); }
}
/**
 * A 404/409 means the task changed elsewhere (another tab): show the real state instead of a dead card.
 * @param {ImagesStep} step
 * @param {{status?: number}} err The error of the request.
 * @returns {Promise<boolean>} True when the task had changed and the step was read again.
 */
async function reloadIfChanged(step, err) {
  if (err.status !== 404 && err.status !== 409) return false;
  step.view.renaming = null;
  step.view.renameDraft = null;
  await step.refreshProject();
  await loadTasks(step);
  step.grid.reload();
  return true;
}
/** Marks a task row as being deleted (dimmed, no menu) or not, and draws the table.
 *  @param {ImagesStep} step
 *  @param {string} id The task.
 *  @param {boolean} on Whether it is busy. */
function markBusy(step, id, on) {
  if (on) step.view.busy.add(id); else step.view.busy.delete(id);
  drawTasks(step);
}
/** What else goes with a task that split versions hold images of (#875): the versions, then the runs and the models that touches.
 *  @param {any} p The `params` of the `task_used_by_versions` error.
 *  @returns {string[]} One line each. */
function versionLines(p) {
  return [
    tn('tasks.delete_versions_text', p.images, errorParams({ versions: p.versions })),
    p.runs && p.runs.length ? tn('tasks.delete_versions_runs', p.runs.length, errorParams({ runs: p.runs })) : null,
    p.models && p.models.length ? tn('tasks.delete_versions_models', p.models.length, errorParams({ models: p.models })) : null,
  ].filter(Boolean);
}
/** The one question of a task: what goes with it, and, when split versions hold its images, which versions go too
 *  and which runs and models that touches, a line each (read before asking, so the person confirms once, #1826).
 *  A task made from a video that no other task uses offers a box, unticked, to delete the video too (#3114).
 *  @param {any} task The task.
 *  @param {any} impact The answer of `.../delete-impact`.
 *  @returns {{title: string, text: string, lines: string[], confirmLabel: string, versions: boolean, option: {label: string, checked: boolean}|null}} The question; `option.checked` says, once it is answered, whether the video goes too.
 */
function taskQuestion(task, impact) {
  const versions = !!(impact && impact.versions && impact.versions.length);
  const cvat = task.remote || task.cvat === 'ready' ? t('tasks.delete_text_cvat') : null;   // it stays in CVAT unless the comparison deletes it too (#684)
  const video = impact && impact.video;
  const keptVideo = video ? t('tasks.delete_video_kept') : null;   // it stays in the project unless the box is ticked
  const option = video ? { label: t('tasks.delete_video_option', { name: video.name, size: fmtBytes(video.bytes) }), checked: false } : null;
  if (versions) return { title: t('tasks.delete_versions_title', { name: task.name }), text: tn('tasks.delete_text', task.images), lines: [...versionLines(impact), cvat, keptVideo].filter(Boolean), confirmLabel: t('tasks.delete_versions_confirm'), versions, option };
  return { title: t('tasks.delete_title', { name: task.name }), text: [tn('tasks.delete_text', task.images), cvat].filter(Boolean).join(' '), lines: keptVideo ? [keptVideo] : [], confirmLabel: t('tasks.delete_confirm'), versions, option };
}
/**
 * Asks for confirmation and deletes a task (and the versions that hold its images, when the person agrees), then reads the step again.
 * @param {ImagesStep} step
 * @param {Record<string, any>} task The task (`id`, `name`, `images`).
 * @returns {Promise<void>} Settles when the task is gone and the lists were read again, or the person gave up.
 */
async function deleteTask(step, task) {
  /** @type {{checked: boolean}|null} */
  let video = null;   // the box of the question that deletes the source video too (#3114)
  const send = (extra) => api('DELETE', `/projects/${step.projectId}/tasks/${task.id}`, { json: { confirm: true, ...(video && video.checked ? { delete_video: true } : {}), ...extra } });
  if (await refuseTaskWhileBusy(step.projectId)) return;   // before the question, naming the activity
  /** @type {any} */
  let r = null;
  let withVersions = false;   // the versions went with the task: their step reads itself again
  try {
    const impact = await api('GET', `/projects/${step.projectId}/tasks/${task.id}/delete-impact`).catch(() => null);   // unread: the plain question, and the refusal names the versions if there are any
    const question = taskQuestion(task, impact);
    video = question.option;
    withVersions = question.versions;
    const ok = await confirmDialog({
      ...question,
      work: async () => { r = await send(question.versions ? { delete_versions: true } : {}); },
    }).catch(async (err) => {
      /* versions were frozen on this task meanwhile (another tab): ask again with the versions named (#875) */
      if (err.code !== 'task_used_by_versions') throw err;
      withVersions = true;
      const retry = taskQuestion(task, { ...err.params, video: impact && impact.video });
      video = retry.option;
      const again = await confirmDialog({
        ...retry,
        work: async () => { r = await send({ delete_versions: true }); },
      });
      return again;
    });
    if (!ok) return;
    if (withVersions) { if (step.ctx.panels.datasets.mounted) step.ctx.panels.datasets.refresh(); else step.ctx.panels.datasets.count(); }
    markBusy(step, task.id, true);   // the row stays dimmed while the lists are read again
  } catch (err) { toastTaskChanged(err); await reloadIfChanged(step, err); return; }
  step.expanded.delete(task.id);
  try {
    await step.refreshProject();
    await loadTasks(step);
    step.grid.reload();
    refreshDataSteps(step);
  } finally { markBusy(step, task.id, false); }
  toast(tn('tasks.deleted', Number(r && r.deleted) || 0), 'success', 5000);   // the row is already gone
}
/** @param {ImagesStep} step */
function reload(step) { loadTasks(step); loadVersions(step); loadMap(step); step.grid.reload(); }
