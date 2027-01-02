// @ts-check
/* Step 2, Curation: the images and their labels on one screen, as in the Continuous Learning (#3973). The head has the
 * scope; a tile per check (the problems of the analysis, the text search, the similar images, the label check, the
 * uniqueness and the distribution) opens its panel; the similarity map with its side column; and one grid, of the
 * images of the chosen check or of what the map part sends (a cluster, a search, the neighbors of an image). */
import { DIST, KEPT, LABELS, LEAKS, LOW, PANEL_TILES, SEARCH, SIMILAR, chipEnabled, leaksChip, nextChip, panelChips, problemChips, zeroLimitsLast } from './curation_tiles.js';
import { checkPanel, checkTile, chipName } from './check_tiles.js';
import { checkLimitsForm, checkLimitsSig } from './check_limits.js';
import { distributionPanel } from './dist_empty.js';
import { imageGrid } from '../images/grid.js';
import { openLightbox } from '../images/lightbox.js';
import { fiftyoneMissing } from '../../shell/features.js';
import { ALL } from '../map/cluster_scope.js';
import { explorePanel } from '../explore/explore.js';
import { changeTask } from '../map/map_task.js';
import { classColour } from '../common/class_colors.js';
import { clearOnEscape } from './clear_key.js';
import { readParts, scopeLabel, selectSuggested, selectionLine } from '../explore/selection_line.js';
import { selectToggle } from '../../shell/select_toggle.js';
import { labelCheckBlock } from './label_check.js';
import { curationSearch, searchSource } from './curation_search.js';
import { drawGroups } from './curation_groups.js';
import { leaksBlock } from './curation_leaks.js';
import { analysisJob, analysisProgress, analyzed, excludedCount, flaggedCount } from './curation_summary.js';
import { ANY, curationFromSearch, curationToUrl } from './curation_address.js';
import { scopeBar, withTask } from './curation_scope.js';
import { tagFilter } from './curation_tag.js';
import { actionIds, exclusionItems, keepButton, keepCount, openFiftyOne, pullExclusions, remove, restore, unkeep } from './curation_actions.js';
import { api } from '../../shell/api.js';
import { confirmDialog, menuButton, once } from '../../shell/dialogs.js';
import { add, el, fill, icon, redraw } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toast, toastError } from '../../shell/toast.js';
import { nextStep } from '../../shell/widgets.js';
import { can, targetsOf } from '../../shell/capabilities.js';
import { SMALL_QUERY } from '../../shell/breakpoints.js';

/** How long the page may keep growing above the grid after the step opens, before its tabs are brought into view again. */
const SETTLE_MS = 600;

/**
 * What the project page gives the step.
 * @typedef {object} CurationPage
 * @property {Record<string, any>} ctx The context the steps share.
 * @property {number} projectId The project.
 * @property {(job: {id?: string}) => Promise<void>|void} jobStarted Tells the page a job started.
 * @property {(kind: string) => boolean} kindActive Whether a job of this kind is running.
 * @property {() => Promise<void>} refreshProject Reads the project again.
 * @property {() => Promise<void>} refreshCounts Reads the project again and redraws the step bar, without reopening a step.
 * @property {() => void} renderStepper Draws the step bar again.
 * @property {(tab: string, keep?: boolean) => void} showTab Opens another step.
 */

/**
 * What the step keeps: the page's fields, its nodes, the summary it read and what is chosen.
 * @typedef {object} CurationState
 * @property {CurationPage} page What the project page gives the step.
 * @property {Record<string, any>} ctx The context the steps share.
 * @property {CurationPage['jobStarted']} jobStarted Tells the page a job started.
 * @property {CurationPage['kindActive']} kindActive Whether a job of a kind is running.
 * @property {number} projectId The project.
 * @property {CurationPage['refreshProject']} refreshProject Reads the project again.
 * @property {CurationPage['refreshCounts']} refreshCounts Reads the project again without reopening a step.
 * @property {CurationPage['renderStepper']} renderStepper Draws the step bar again.
 * @property {HTMLElement} node The step's section.
 * @property {{node: HTMLElement, mounted: boolean, [fn: string]: any}} panel What the page calls.
 * @property {Record<string, any>|null} summary The answer of the Curation endpoint.
 * @property {Record<string, any>|null} dists The distributions of the annotations.
 * @property {string} issue The problem chosen as filter (a key, ANY, or empty).
 * @property {boolean} addressRead Whether the address was read into the filter already (the address is written only after).
 * @property {boolean} lowOn Whether the low-uniqueness chip is chosen.
 * @property {string} tag The tag of the images the grid keeps (#2520); empty for every image.
 * @property {ReturnType<typeof tagFilter>} tagFilter The tag picker above the grid.
 * @property {string} view The tab of the grid: active or excluded.
 * @property {number|null} task The task the step is limited to (#2422), or null for the whole project.
 * @property {ReturnType<typeof scopeBar>} scope The task picker at the top.
 * @property {boolean} firstLoad Whether the step was not read yet.
 * @property {HTMLElement} noticeBox The line about the analysis.
 * @property {HTMLElement} chipsBox The chips of the problems: the one filter of the grid by problem (#2275).
 * @property {HTMLElement} checkBox The panel of the chosen check, under the chips (#3650).
 * @property {HTMLElement} groupsBox The groups of duplicates.
 * @property {import('./curation_groups.js').DupList|null} dupList The groups of duplicates read (#3982).
 * @property {IntersectionObserver|null} groupsWatch What reads the next groups when the end of the list scrolls near.
 * @property {string[]|null} dupShown The images of the near duplicates the grid shows: a group or the copies of every
 *   group (#3982); null until one is chosen, while the grid waits.
 * @property {() => void} syncBrowse Shows or hides the grid for what the step shows now.
 * @property {{ids: string[], query: string}|null} searchShown The best matches of the search at the top, the
 *   selection the grid shows (#3984); null when the grid shows something else.
 * @property {ReturnType<typeof curationSearch>} search The search by text at the top, beside the scope (#3984).
 * @property {{sig: string, form: HTMLFormElement|null}} limits The form of the limits of the check chosen (#4124) and
 *   what it was drawn from: it is drawn again only when that changes, so a moved slider is kept.
 * @property {number|null} suggestedCount How many images the analysis suggests excluding among those the grid shows.
 * @property {string|null} suggestedFor The check that count is of (see suggestionIssue), null before it is read.
 * @property {HTMLElement} distBox Where the distribution is drawn.
 * @property {HTMLElement} actionsBar The actions of the step.
 * @property {HTMLElement} nextBox The way on to the next step.
 * @property {HTMLElement} toolbar The toolbar over the grid.
 * @property {HTMLElement} tabs The Active and Excluded tabs.
 * @property {number} filterTotal The images of the filter now shown.
 * @property {boolean} mapHooked Whether the step follows the map.
 * @property {ReturnType<typeof explorePanel>} explore The map part: the map, the search, the similar images and the uniqueness.
 * @property {HTMLElement} head The head of the screen: the scope.
 * @property {HTMLElement} browse The grid and the lines and buttons over it.
 * @property {{similar: number|null, leaks: number|null}} partCounts The counts of the tiles of the map part and of the leaks.
 * @property {ReturnType<typeof leaksBlock>} leaks The groups of near-copies in different parts of the split (#4117).
 * @property {number} mapPicked How many images are picked on the map.
 * @property {() => Promise<void>} after Reads the project and the step again after a change.
 * @property {() => void} draw Draws the step again.
 * @property {ReturnType<typeof selectionLine>} selLine The selection line.
 * @property {{projectId: number, line: {parts: (text: string) => void}, last: string, onData: (data: object|null) => void}} partsRead
 *   What the selection holds is read for the line once per selection (#3977).
 * @property {number|null} toKeep The images of the selection "Keep" keeps, null while not read (#4574).
 * @property {string} mapVersion The version of the map the tiles were read with (#4574).
 * @property {ReturnType<typeof labelCheckBlock>} labelCheck The label check block.
 * @property {ReturnType<typeof imageGrid>} grid The grid of images.
 * @property {string} analyzing Where the analysis going on is (status and counts), empty without one: the notice is drawn again when it changes.
 */

/**
 * The Curation step: the tiles of the checks and the panel of the chosen one with its limits, the map and one
 * grid with its filters.
 * @param {CurationPage} page What the project page gives the step.
 * @returns {object} The panel: its `node` (the section of the step), `mounted`, and the functions the page calls
 *   (`mount` when the step opens, `refresh`, `showExcluded`, `checkScope`...).
 */
export function curationPanel(page) {
  const state = /** @type {CurationState} */ (/** @type {Partial<CurationState>} */ ({
    page, ctx: page.ctx, jobStarted: page.jobStarted, kindActive: page.kindActive, projectId: page.projectId,
    refreshProject: page.refreshProject, refreshCounts: page.refreshCounts, renderStepper: page.renderStepper,
    node: el('section', { class: 'panel', id: 'panel-curation', hidden: true, 'aria-labelledby': 'h-curation' }),
    summary: null,
    dists: null,
    issue: '',
    addressRead: false,
    lowOn: false, // the low-uniqueness chip is chosen: the grid keeps the images below the summary's `low_uniqueness_below` (#865)
    view: 'active',
    tag: '',
    task: null,
    firstLoad: true,
    noticeBox: el('div', { class: 'cur-notice' }),
    chipsBox: el('div', { class: 'issue-chips', role: 'radiogroup', 'aria-label': t('cur.filter') }),
    checkBox: el('div', { class: 'cur-check-box' }),
    groupsBox: el('section', { class: 'cur-groups', 'aria-labelledby': 'h-cur-groups', hidden: true }),
    dupList: null,
    dupShown: null,
    searchShown: null,
    groupsWatch: null,
    limits: { sig: '', form: null },
    suggestedCount: null,
    suggestedFor: null,
    distBox: el('div', { class: 'dist-box' }),
    /* natural widths (#2275): five labels of very different lengths at one width would wrap beside the notice */
    actionsBar: el('div', { class: 'cur-actions cur-step-actions' }),
    nextBox: el('div', { class: 'cur-next' }), // the way on to step 4 once the images are measured (#336)
    toolbar: el('div', { class: 'toolbar' }),   // each button as wide as its text, one line (#4116)
    tabs: el('div', { class: 'tabs', role: 'group', 'aria-label': t('cur.view') }),
    filterTotal: 0, // the images of the filter now shown
    mapHooked: false,
    toKeep: null,
    mapVersion: '',
    head: el('div', { class: 'cur-top' }),
    partCounts: { similar: null, leaks: null },
    mapPicked: 0,
    after: () => after(state),
    draw: () => draw(state),
    syncBrowse: () => syncBrowse(state),
  }));
  state.panel = { node: state.node, mounted: false };
  state.scope = scopeBar({ projectId: page.projectId, onChange: (task) => scopeTo(state, task) });
  state.search = curationSearch({ projectId: page.projectId, task: () => state.task, jobStarted: page.jobStarted, onResults: (ids, query) => showSearch(state, ids, query) });
  buildParts(state);
  buildMap(state);
  buildPanel(state);
  return state.panel;
}

/**
 * Makes the selection line and the label check, which need the step's functions.
 * @param {CurationState} state The step.
 */
function buildParts(state) {
  state.selLine = selectionLine({ scope: () => (state.view === 'excluded' ? t('sel.excluded') : searchOn(state) ? searchSource(state.searchShown.query) : state.explore && state.explore.query() ? state.explore.sourceText() : scopeLabel(state.scope.name(), ALL, null)), shown: () => shownTile(state) }); // above the grid (#1293)
  state.partsRead = { projectId: state.projectId, line: state.selLine, last: '', onData: (data) => keepCount(state, data) };   // what the selection holds (#3977)
  state.labelCheck = labelCheckBlock({
    projectId: state.projectId, onChange: () => load(state), classification: () => !state.ctx.project || can(state.ctx.project, 'single_class'),
    task: () => (state.ctx.project ? state.ctx.project.task : ''),
    mapReady: () => (state.explore && state.explore.mapRead() ? state.explore.mapReady() : null),
    mapStatus: () => (state.explore && state.explore.mapRead() && state.explore.mapBusy() ? state.explore.mapStatus() || t('sim.phase.environment') : ''),
    compute: (button) => state.explore.compute(button),
  });
  state.leaks = leaksBlock({
    projectId: state.projectId, task: () => state.task, select: (ids) => state.explore.showGroup(ids, true), changed: () => after(state),
    openSplit: () => state.page.showTab('datasets', true),
    count: (n) => { state.partCounts.leaks = n; if (state.panel.mounted) drawChips(state); },
  });
}

/**
 * Makes the map part (#3973): the map, the search, the similar images and the uniqueness, sharing the grid of the step.
 * @param {CurationState} state The step.
 */
function buildMap(state) {
  state.explore = explorePanel(state.page, {
    grid: () => state.grid,
    task: () => state.task,
    taskName: () => state.scope.name(),
    source: () => takeSource(state),
    mapPicked: (n) => { state.mapPicked = n; state.selLine.map(n); if (state.panel.mounted) drawToolbar(state); },   // the actions count it (#3975)
    count: (id, n) => { state.partCounts[id] = n; if (state.panel.mounted) drawChips(state); },
    after: () => after(state),
    checkLabels: (scope, name, task) => { choose(state, LABELS); state.labelCheck.checkScope(scope, name, task); state.labelCheck.node.scrollIntoView({ block: 'start' }); },
  });
}

/** @param {CurationState} state The step. */
function buildPanel(state) {
  state.grid = imageGrid({
    projectId: state.projectId,
    selectable: true,
    query: () => gridQuery(state),
    onSelect: (sel) => { state.selLine.selected(sel.size); drawToolbar(state); },
    onLoad: (total) => { state.filterTotal = total; state.explore.gridLoaded(total); state.selLine.draw(); drawToolbar(state); syncAddress(state); },
    onOpen: (items, i, where) => openLightbox(state.projectId, items, i, { ...where, similar: similarIn(state), changed: () => after(state) }),
    targets: () => targetsOf(state.ctx.project),
    cardInfo: () => ({ classes: state.ctx.project ? state.ctx.project.classes : [], class_colors: state.ctx.project ? state.ctx.project.class_colors : {}, single: can(state.ctx.project, 'single_class') }),
    onValue: () => state.refreshProject(),
    quiet: () => (state.view === 'active' && state.ctx.project && state.ctx.project.notes_everywhere) || [],   // #2292
  });
  state.tagFilter = tagFilter({ projectId: state.projectId, task: () => state.task, onChange: (tag) => { state.tag = tag; drawToolbar(state); syncAddress(state); state.grid.reload(); } });
  state.ctx.curationSelected = () => [...state.grid.selected];
  clearOnEscape({ node: state.node, grid: state.grid, map: state.explore.escapeMap });   // Esc: the drawing first, then the picks on the map, then the selection (#1334)
  state.analyzing = '';
  state.ctx.watchers.push(() => {   // the notice follows the analysis: queued, its count of images, then the result (#3990)
    const job = analysisJob(state.ctx.jobs);
    const now = job ? `${job.status}:${job.done || 0}:${job.total || 0}:${job.position || ''}` : '';
    if (state.panel.mounted && state.analyzing !== now) { state.analyzing = now; drawNotice(state); }
  });
  state.chipsBox.addEventListener('keydown', (e) => chipKey(state, e));
  layout(state);
  onLanguage(state.node, () => { if (state.panel.mounted) { state.limits.sig = ''; draw(state); } });   // chips, tabs and buttons name counts and scopes
  panelCalls(state);
}

/**
 * Fills the section of the step, one screen in the order of the Continuous Learning (#3973): the head (the scope, the
 * analysis), the tiles and the panel of the chosen one (with its limits, #4124), the map with its side column (and the selection
 * line, #4114), then the grid with the lines and buttons over it, and the pairs of classes the map mixes up.
 * @param {CurationState} state The step.
 */
function layout(state) {
  fill(state.head, state.scope.node, state.search.node);
  state.browse = el('div', { class: 'cur-browse' }, state.tabs, state.tagFilter.node, state.explore.filterLine, state.groupsBox, state.toolbar, state.grid.node);
  add(state.node,
    el('h2', { id: 'h-curation', class: 'sr-only' }, t('step.curation')),
    state.head,
    el('div', { class: 'cur-head' }, state.noticeBox, state.actionsBar),
    /* the browse part has no box of its own (curation.css): the bar of the actions is then sticky in the whole step,
       at the foot of the window while the map is looked at (#4114); the pairs of classes come after the grid */
    el('div', { class: 'cur-main' }, state.chipsBox, state.checkBox, state.explore.node, state.browse, state.explore.pairsNode),
    state.nextBox);   // the way on closes the step, as in Training and Annotation (#3651)
}

/**
 * What the page and the other steps call: the mount, the way back to the step, and the map (#3973: the map is here).
 * @param {CurationState} state The step.
 */
function panelCalls(state) {
  const map = state.explore;
  Object.assign(state.panel, {
    /** The Images step sends the person here when every image is excluded. */
    showExcluded: () => showExcluded(state),
    /** "See in Curation" of the leak report of a version (#4117): the Leaks tile, with the groups of that version. */
    showLeaks: (version) => { choose(state, LEAKS); state.leaks.load(version ?? null); },
    /** "Check labels" on a scope of the map (#1291). */
    checkScope: (scope, name, task) => { choose(state, LABELS); state.labelCheck.checkScope(scope, name, task); },
    mount: () => mount(state),
    show: () => show(state),
    refresh: () => { load(state); state.leaks.load(); state.labelCheck.load(); loadMap(state); if (map.mounted) map.refresh(); },
    loadMap: (force = false) => map.loadMap(force),
    mapRead: () => map.mapRead(),
    mapReady: () => map.mapReady(),
    mapBusy: () => map.mapBusy(),
    mapStatus: () => map.mapStatus(),
    points: () => map.points(),
    mapInfo: () => map.mapInfo(),
    compute: (button) => map.compute(button),
    onMap: (fn) => map.onMap(fn),
    showSimilar: (img) => map.showSimilar(img),
    showPicks: (ids) => map.showPicks(ids),
  });
}

/**
 * Opens the step: the address chooses the tile (`?problem=`, or `#curation/<tile>` of an old tab, #3973), then the
 * summary, the label check, the map and the tasks are read.
 * @param {CurationState} state The step.
 * @returns {Promise<PromiseSettledResult<unknown>[]>} Settles when everything was read.
 */
function mount(state) {
  const asked = curationFromSearch(window.location.search);   // a reload, Back or a link keeps the chip chosen (the problem, low uniqueness or Excluded)
  if (asked) { Object.assign(state, { issue: asked.issue, lowOn: asked.low, view: asked.view, tag: asked.tag || '', task: asked.task ?? null, firstLoad: asked.decided ? false : state.firstLoad }); state.tagFilter.set(state.tag); state.selLine.draw(); }
  const { location: here, history: past } = window;
  const oldTab = here.hash.split('/')[1] || '';
  if (oldTab) {   // an old address of a tab: its tile, and the address of the step
    if (oldTab === LOW) Object.assign(state, { issue: '', lowOn: true, firstLoad: false });
    else if (PANEL_TILES.includes(oldTab)) Object.assign(state, { issue: oldTab, lowOn: false, firstLoad: false });
    past.replaceState(past.state, '', `${here.pathname}${here.search}#curation`);
  }
  state.addressRead = true;
  state.scope.set(state.task);
  state.explore.setTask(state.task);
  reserve(state);
  state.explore.mounted = true;
  return Promise.allSettled([load(state), state.search.load(), state.leaks.load(), state.labelCheck.load(), loadMap(state), state.scope.load(), state.explore.mount()]);   // a skeleton shows meanwhile (#1103)
}

/**
 * Coming back to the step: images excluded or restored elsewhere meanwhile change the tab count and the grid.
 * @param {CurationState} state The step.
 * @returns {Promise<void>}
 */
async function show(state) {
  const before = excludedCount(state);
  await state.refreshCounts();   // not refreshProject: that one ends by opening this step again (#2053)
  if (excludedCount(state) !== before) after(state);   // reads the step again with the new counts
  else drawTabs(state);
  syncAddress(state);   // the address was cleared on leaving the step (#2281)
}

/**
 * The arrow keys on the tiles: one radio group, a single Tab stop (the chosen tile), the arrows move between them (#340).
 * @param {CurationState} state The step.
 * @param {KeyboardEvent} e The key.
 */
function chipKey(state, e) {
  const keys = [.../** @type {NodeListOf<HTMLElement>} */ (state.chipsBox.querySelectorAll('button:not(:disabled):not([aria-disabled="true"])'))].map((b) => b.dataset.issue);
  const at = document.activeElement && state.chipsBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.issue : chosenChip(state);
  const to = nextChip(keys, at, e.key);
  if (to == null) return;
  e.preventDefault();
  choose(state, to);
}

/**
 * The query of the one grid: what the map part sends (a cluster, a search, similar images) while the Active images are
 * shown, else the images of the chosen tile, within the task and the tag.
 * @param {CurationState} state The step.
 * @returns {object} The query of the grid (see grid.js).
 */
function gridQuery(state) {
  const fromMap = state.view === 'active' ? state.explore.query() : null;
  if (fromMap) return { ...fromMap, tags: state.tag ? [state.tag] : [], label: state.explore.sourceText() };
  if (searchOn(state)) return { task: state.task, status: 'active', ids: state.searchShown.ids, tags: state.tag ? [state.tag] : [], label: searchSource(state.searchShown.query), emptyText: t('cur.no_match') };   // the best matches of the search (#3984)
  if (dupWaits(state) === false) return { task: state.task, status: 'active', ids: state.dupShown, tags: state.tag ? [state.tag] : [], label: filterName(state), emptyText: t('cur.no_match') };   // a group of near duplicates, or their copies (#3982)
  const issue = state.view !== 'active' || PANEL_TILES.includes(state.issue) ? '' : state.issue === ANY ? 'any' : state.issue;
  const uniq = state.lowOn && state.view === 'active' ? state.explore.uniqQuery() : { sort: '', uniqueBelow: null };
  const below = state.lowOn && state.view === 'active' && state.summary ? state.summary.low_uniqueness_below : null;
  return { task: state.task, sort: uniq.sort, uniqueBelow: uniq.uniqueBelow ?? below, status: state.view, tags: state.view === 'active' && state.tag ? [state.tag] : [], issue, label: filterName(state), emptyText: state.view === 'excluded' ? t('cur.no_excluded') : t('cur.no_match') };
}

/**
 * The map part changed what the grid shows (a cluster, a search, the neighbors of an image): a tile that filters the
 * grid lets go, so the grid shows one thing; a tile with its own panel (the similar images) stays open (#3973).
 * @param {CurationState} state The step.
 */
function takeSource(state) {
  if (!state.grid) return;   // the map part reports its first map while the step is built
  if (state.grid.selected.size) state.grid.setSelected([]);   // the ticks of the grid before belong to other images
  leaveSearch(state);   // one selection: the map's replaces the search's (#3984)
  if (state.explore.query()) {
    if (!PANEL_TILES.includes(state.issue)) { state.issue = ''; state.lowOn = false; }
    state.firstLoad = false;
    if (state.view !== 'active') { state.view = 'active'; drawTabs(state); }
  }
  if (state.panel.mounted) { drawChips(state); syncBrowse(state); drawToolbar(state); loadSuggested(state); }
  state.selLine.draw();
  state.grid.reload();
}

/**
 * Whether the grid shows the best matches of the search at the top (#3984): only the Active images do.
 * @param {CurationState} state The step.
 * @returns {boolean} True while it does.
 */
function searchOn(state) {
  return !!state.searchShown && state.view === 'active';
}

/**
 * The search at the top found images (#3984): they become the selection, best first, as a cluster does; the check
 * chosen lets go (a tile with its own panel stays open) and the map's source with it, so the grid shows one thing.
 * @param {CurationState} state The step.
 * @param {string[]} ids The best matches, best first.
 * @param {string} query The text searched.
 * @returns {Promise<void>}
 */
async function showSearch(state, ids, query) {
  state.explore.clearSource();
  if (!PANEL_TILES.includes(state.issue)) { state.issue = ''; state.lowOn = false; }
  Object.assign(state, { searchShown: { ids, query }, dupShown: null, firstLoad: false });
  if (state.view !== 'active') { state.view = 'active'; drawTabs(state); }
  drawChips(state); drawGroups(state); drawToolbar(state); syncBrowse(state); syncAddress(state);
  await state.grid.reload();
  state.grid.setSelected(ids);
  state.selLine.draw();
  if (typeof state.toolbar.scrollIntoView === 'function') state.toolbar.scrollIntoView({ block: 'nearest' });
}

/**
 * Another source took the selection: the search lets go of it, and its box is cleared (#3984).
 * @param {CurationState} state The step.
 */
function leaveSearch(state) {
  state.searchShown = null;
  if (state.search) state.search.leave();
}

/**
 * Whether the grid of the near duplicates waits for a group (#3982): as in the Continuous Learning it shows the
 * selection, a group or the copies of every group, never the same images again under the groups.
 * @param {CurationState} state The step.
 * @returns {boolean|null} True while it waits, false while it shows a group, null outside the near duplicates.
 */
function dupWaits(state) {
  if (state.view !== 'active' || state.issue !== 'near_duplicate' || state.groupsBox.hidden) return null;
  return !state.dupShown;
}

/**
 * Hides the grid while the chosen tile is a panel with its own list (the label check, the distribution, the groups of
 * similar images) and the map part sends nothing: the grid would only repeat every image under it. Under the groups of
 * near duplicates the grid and its bar wait until a group is chosen (#3982).
 * @param {CurationState} state The step.
 */
function syncBrowse(state) {
  const own = state.view === 'active' && PANEL_TILES.includes(state.issue) && !state.explore.query() && !searchOn(state);
  const waits = !own && dupWaits(state) === true && !state.explore.query();   // the groups stay, the grid waits for one (#3982)
  state.browse.hidden = own;
  state.toolbar.hidden = waits;
  state.grid.node.hidden = waits;
  if ((own || waits) && state.grid.selected.size) state.grid.setSelected([]);   // images nobody sees are not selected (#3760)
}

/**
 * Writes the step's address while the step is the one on screen (another step keeps its own, #2281), and only once the
 * address was read into the filter: the stepper shows the open tab just before mounting the step, and writing then
 * would erase the problem chosen before F5.
 * @param {CurationState} state The step.
 */
function syncAddress(state) {
  if (state.addressRead && state.ctx.tab === 'curation') curationToUrl(addressOf(state));
}

/**
 * What the step keeps in the address: the tile chosen, the Excluded tab, the tag and the task.
 * @param {CurationState} state The step.
 * @returns {import('./curation_address.js').CurationAddress} The address state.
 */
function addressOf(state) {
  return { issue: state.issue, low: state.lowOn, view: state.view, decided: !state.firstLoad, task: state.task, tag: state.tag };
}
/**
 * The task picker chose a task (or all of them): the numbers, groups, limits and grid are read again for it (#2422).
 * @param {CurationState} state The step.
 * @param {number|null} task The task, or null for the whole project.
 */
async function scopeTo(state, task) {
  state.limits.sig = '';
  await changeTask({ projectId: state.projectId, grid: state.grid, setTask: (k) => { state.task = k; state.explore.setTask(k); }, reload: () => { state.leaks.load(); return load(state); }, onKept: (n) => state.selLine.from('task', n) }, task);   // the map, the checks and the grid follow; the selection keeps the images of the task
}
/**
 * "Show similar" of the lightbox: the neighbors of an image go to the grid, once a map exists.
 * @param {CurationState} state The step.
 * @returns {((img: {id: string, name: string}) => void)|null} What shows them, or null without a map.
 */
function similarIn(state) {
  return state.explore.mapReady() ? (img) => state.explore.showSimilar(img) : null;
}
/**
 * "Show on the map" (#2251): the images of the chosen problem become the selection of the map, on this screen.
 * @param {CurationState} state The step.
 * @returns {Promise<void>} Resolves once the map was asked.
 */
async function showOnMap(state) {
  const map = state.explore;
  if (!state.issue || PANEL_TILES.includes(state.issue)) return;
  const params = new URLSearchParams({ status: 'active', issue: state.issue === ANY ? 'any' : state.issue, ids_only: 'true', limit: '1' });
  if (state.task != null) params.set('task', String(state.task));
  try {
    const answer = await api('GET', `/projects/${state.projectId}/images?${params}`);
    await map.showPicks((answer && answer.ids) || []);
  } catch (e) { toastError(e); }
}
/**
 * The button that starts the first analysis, in the notice (analyzing again is in the ⋯ menu, #3979).
 * @param {CurationState} state The step.
 * @returns {HTMLElement} The button.
 */
function analyzeBtn(state) {
  return el('button', { type: 'button', class: 'btn primary', disabled: state.kindActive('analyze'), onclick: once(() => analyze(state, false), () => state.kindActive('analyze')) }, t('cur.analyze'));
}
/**
 * Starts the analysis of the images and follows its job.
 * @param {CurationState} state The step.
 * @param {boolean} [recompute] Whether it analyzes again what was analyzed.
 * @returns {Promise<void>}
 */
async function analyze(state, recompute) {
  try {
    const job = await api('POST', `/projects/${state.projectId}/curation/analyze`, { json: { recompute: !!recompute } });
    await state.jobStarted(job);
  } catch (err) {
    toastError(err);
  }
}
/** @param {CurationState} state The step. */
async function resetAnalysis(state) {
  const ok = await confirmDialog({ title: t('cur.reset_title'), text: t('cur.reset_text'), confirmLabel: t('cur.reset') });
  if (!ok) return;
  try {
    await api('DELETE', `/projects/${state.projectId}/curation`);
    toast(t('cur.reset_done'), 'success', 4000);
    await state.refreshProject();
    load(state);
  } catch (err) { toastError(err); }
}
/* the distribution of the annotations (#623): it does not depend on the analysis, a failure only hides it */
/** @param {CurationState} state The step. */
async function loadDistributions(state) {
  try {
    state.dists = await api('GET', withTask(`/projects/${state.projectId}/curation/distributions`, state.task));
  } catch {
    state.dists = null;
  }
  fill(state.distBox, distributionPanel(state.dists, () => state.page.showTab('annotations', true), (name) => classColour(state.ctx.project, name).color));
}
/** @param {CurationState} state The step. */
async function load(state) {
  loadDistributions(state);
  try {
    state.summary = await api('GET', withTask(`/projects/${state.projectId}/curation`, state.task));
  } catch (err) {
    state.summary = null;
    if (err.status !== 404) toastError(err);
  }
  if (state.summary && state.ctx.project && state.task == null) {   // the step bar counts the whole project, not a task
    state.ctx.project.counts = { ...(state.ctx.project.counts || {}), analyzed: (state.summary.totals || {}).measured || 0, with_issues: flaggedCount(state) };
    state.renderStepper();
  }
  if (state.firstLoad && analyzed(state)) { state.firstLoad = false; if (flaggedCount(state)) state.issue = ANY; }  // problems first
  else if (state.issue === ANY && !flaggedCount(state)) state.issue = '';
  await loadSuggested(state, false);   // of the tile chosen now (#4115)
  draw(state);
  state.tagFilter.load();   // the tags and their counts of the task
  const shown = searchOn(state) ? state.searchShown : null;
  const reading = state.grid.reload();
  if (shown) reading.then(() => { if (state.searchShown === shown) state.grid.setSelected(shown.ids); });   // the search stays the selection when the step is read again (#3984)
}
/**
 * The check whose images "Select suggested" keeps (#4115): the suggestions stay inside the tile the grid shows.
 * @param {CurationState} state The step.
 * @returns {string|null} 'any', a flag, '' for every image, or null while the grid shows something else (a cluster,
 *   a search, the panel of a tile, the low uniqueness): then the button is not offered.
 */
export function suggestionIssue(state) {
  if (state.view !== 'active' || state.lowOn || PANEL_TILES.includes(state.issue) || state.explore.query()) return null;
  return state.issue === ANY ? 'any' : state.issue;
}
/**
 * The query of the suggestions of what the grid shows: its task and its check.
 * @param {CurationState} state The step.
 * @param {string} issue The check (see {@link suggestionIssue}).
 * @returns {string} The query, '' for every image of every task.
 */
function suggestedQuery(state, issue) {
  const params = new URLSearchParams();
  if (state.task != null) params.set('task', String(state.task));
  if (issue) params.set('issue', issue);
  const q = params.toString();
  return q ? `?${q}` : '';
}
/**
 * Counts the suggestions of what the grid shows (the button says how many), then draws the bar again.
 * @param {CurationState} state The step.
 * @param {boolean} [redrawBar] Whether to draw the bar once counted (load draws the whole step itself).
 * @returns {Promise<void>}
 */
async function loadSuggested(state, redrawBar = true) {
  const issue = suggestionIssue(state);
  state.suggestedCount = null;
  state.suggestedFor = null;
  if (issue == null || !analyzed(state)) return;
  const query = suggestedQuery(state, issue);
  try {
    const answer = await api('GET', `/projects/${state.projectId}/curation/suggested${query ? `${query}&` : '?'}count=1`);
    if (suggestionIssue(state) !== issue) return;   // another tile was chosen meanwhile: its own count follows
    state.suggestedCount = answer.total;
    state.suggestedFor = issue;
  } catch { state.suggestedCount = null; }
  if (redrawBar) drawToolbar(state);
}
/**
 * "Select suggested" (#4115): the suggestions of the images the grid shows; inside a tile, only while it has some.
 * @param {CurationState} state The step.
 * @returns {HTMLElement|null} The button, or null.
 */
function suggestedButton(state) {
  const issue = suggestionIssue(state);
  if (issue == null || !analyzed(state) || state.suggestedFor !== issue) return null;
  if (state.suggestedCount === 0) return null;   // no suggestion among these images: nothing to offer (#4115, #4116)
  const n = state.suggestedCount;
  /* the suggestions come from the analysis: the button waits for it, the notice above says so (#2636) */
  return el('button', { type: 'button', class: 'btn', 'data-act': 'suggested', title: t('cur.select_suggested'), onclick: () => selectSuggested(state.projectId, state.grid, state.selLine, suggestedQuery(state, issue)) },
    n == null ? t('cur.select_suggested') : t('cur.select_suggested_n', { n: num(n) }));
}
/* reads the map of the map part (once): the toolbar and the label check follow each of its changes, the map's own
   reads follow a map being computed (#2930) */
/** @param {CurationState} state The step. */
async function loadMap(state) {
  const map = state.explore;
  if (!state.mapHooked) { state.mapHooked = true; map.onMap(() => { newMap(state); drawToolbar(state); state.labelCheck.refresh(); }); }
  try { await map.loadMap(); } finally { drawToolbar(state); state.labelCheck.refresh(); }
}
/**
 * A map computed again (another model, #4574): its near pairs flag other near duplicates and other groups leak, so the
 * tiles are read again; the first map read changes nothing.
 * @param {CurationState} state The step.
 */
function newMap(state) {
  if (!state.explore.mapReady() || state.explore.mapBusy()) return;   // a map being computed: the last version counts
  const version = state.explore.mapVersion();
  const before = state.mapVersion;
  state.mapVersion = version;
  if (!before || !version || before === version) return;
  load(state);
  state.leaks.load();
}
/** @param {CurationState} state The step. */
function draw(state) {
  drawNotice(state);
  drawActions(state);
  drawChips(state);
  drawGroups(state);
  drawTabs(state);
  drawToolbar(state);
  state.chipsBox.hidden = state.view !== 'active';   // before the analysis the checks show what they look for (#3319)
  state.checkBox.hidden = state.view !== 'active';
  state.tagFilter.hide(state.view !== 'active');
  syncBrowse(state);
}
/**
 * The line of what was measured, only when images wait for the analysis (#2275): "50 of 50 measured" says nothing.
 * @param {number} measured The images measured.
 * @param {number} active The active images.
 * @returns {HTMLElement|null} The line, or null when every image was measured.
 */
function measuredLine(measured, active) {
  return measured < active ? el('p', { class: 'muted' }, tn('cur.measured', active, { measured: num(measured) })) : null;
}
/** @param {CurationState} state The step. */
function drawNotice(state) {
  if (analyzed(state)) {
    const totals = state.summary.totals || {};
    const kept = state.summary.kept || 0;   // every flagged image kept as it is: there were problems, none is left (#2939)
    const clean = flaggedCount(state) === 0
      ? el('p', { class: 'muted', 'data-testid': 'cur-clean' }, kept ? tn('cur.clean_kept', kept, { n: num(kept) }) : t('cur.clean'))
      : null;   /* no problem is good news: say so */
    fill(state.noticeBox, measuredLine(totals.measured || 0, totals.active || 0), clean);
  } else {
    /* one line, only in the Problems tab (#1399) */
    /* FiftyOne opens after the analysis (#3319): before it there is nothing of the curation to look at there */
    const job = analysisJob(state.ctx.jobs);   // while it runs the notice says where it is, not "not analyzed yet" (#3990)
    fill(state.noticeBox, el('div', { class: 'callout cur-callout-line' }, icon('info'), job ? analysisProgress(job) : el('strong', null, t('cur.not_analyzed')),
      el('span', { class: 'cur-callout-actions' }, analyzeBtn(state))));
  }
}
/**
 * The actions of the step, at the top right (#3979): once the images are analyzed one ⋯ menu, as in the Continuous
 * Learning, so that nothing that analyzes again, opens another app or erases the analysis is a click away by mistake;
 * before the analysis the notice offers it (#2636).
 * @param {CurationState} state The step.
 */
function drawActions(state) {
  redraw(state.actionsBar, analyzed(state) ? menuButton('more', t('cur.more_actions'), () => stepItems(state), 'cur-more') : null);
  fill(state.nextBox, analyzed(state) ? nextStep(t('step.annotations'), () => state.page.showTab('annotations', true)) : null);
}
/**
 * The items of the ⋯ menu of the step (#3979): analyze again, the two ways to FiftyOne (off with the reason while it
 * is not installed or already opening) and, apart and in red, erase the analysis (it asks first).
 * @param {CurationState} state The step.
 * @returns {object[]} The items, as `menuButton` takes them.
 */
function stepItems(state) {
  const missing = fiftyoneMissing() ? t('cur.fo_missing') : '';
  const opening = state.kindActive('fiftyone') ? t('cur.fo_opening') : '';
  const analyzing = state.kindActive('analyze') ? t('cur.analyzing') : '';
  return [
    { id: 'cur-reanalyze', label: t('cur.reanalyze'), disabled: !!analyzing, reason: analyzing, onclick: () => analyze(state, true) },
    { id: 'cur-open-fo', label: t('cur.open_fo'), title: t('cur.open_fo_title'), disabled: !!(missing || opening), reason: missing || opening, onclick: () => openFiftyOne(state) },
    { id: 'cur-pull-fo', label: t('cur.pull_fo'), title: t('cur.fo_hint'), disabled: !!missing, reason: missing, onclick: () => pullExclusions(state) },
    { separator: true },
    { id: 'cur-reset', label: t('cur.reset'), danger: true, onclick: () => resetAnalysis(state) },
  ];
}
/**
 * Before the summary comes, the blocks above the grid take the place they will have once it is read, from what the
 * project already says (#2318): the grid and the map beside it do not jump down while the tab loads.
 * @param {CurationState} state The step.
 */
function reserve(state) {
  const project = state.ctx.project;
  if (state.summary || !project || (project.steps || {}).curation === 'not_analyzed') return;
  const counts = project.counts || {};
  fill(state.nextBox, nextStep(t('step.annotations'), () => state.page.showTab('annotations', true)));
  fill(state.noticeBox, measuredLine(counts.analyzed || 0, counts.active || 0));
  state.chipsBox.hidden = state.view !== 'active';
}
/** The chip chosen now: the low uniqueness, or the problem filter. @param {CurationState} state The step. @returns {string} Its key. */
const chosenChip = (state) => (state.lowOn ? LOW : state.issue);
/**
 * The name of the filter the grid shows, for the line over it ('' for every image, #3590).
 * @param {CurationState} state The step.
 * @returns {string} The name of the chosen chip.
 */
function filterName(state) {
  const key = state.view === 'active' ? chosenChip(state) : '';
  if (!key) return '';
  return chipName(key, false);
}
/* the one filter of the grid by problem (#2275): "All", "Only with issues", then a chip per check with its count. One
   radio group: a single Tab stop (the chosen chip) and the arrow keys move between the chips (#340) */
/** @param {CurationState} state The step. */
function drawChips(state) {
  const totals = (state.summary && state.summary.totals) || {};
  const counts = (state.summary && state.summary.counts) || {};
  const fromMap = !!state.explore.query() && !PANEL_TILES.includes(state.issue);   // the map fills the grid: no tile is chosen (#3973)
  const current = fromMap ? '' : chosenChip(state);
  const isChosen = (key) => !fromMap && current === key;
  const flagged = flaggedCount(state);
  /* a tile per check, as the tiles of the Continuous Learning (#3650): the icon, the count, the name and one short line */
  const tile = (c, enabled) => checkTile({ key: c.key, info: c.info, count: c.count, chosen: isChosen(c.key), enabled, panel: c.panel, onPick: () => choose(state, c.key) });
  /* before the analysis its checks say what they look for, disabled (#3319); the others work without it (#3973) */
  const done = analyzed(state);
  const problem = (c) => (done || c.panel ? tile(c, chipEnabled(c, isChosen(c.key))) : tile({ ...c, count: null }, false));
  const { first, last } = zeroLimitsLast(problemChips(done ? state.summary : null, done ? current : ''));   // a limit that found nothing goes last (#4221)
  const parts = panelChips({ similar: state.partCounts.similar, labels: counts.suspicious_annotations ?? null }).map((c) => tile(c, true));
  redraw(state.chipsBox,
    tile(leaksChip(state.partCounts.leaks), true),   // the first tile, as in the Continuous Learning (#4117)
    done ? tile({ key: '', info: false, count: totals.active || 0 }, true) : null,
    done ? tile({ key: ANY, info: false, count: flagged }, flagged > 0 || isChosen(ANY)) : null,
    ...first.map(problem), ...parts, ...last.map(problem));
  if (fromMap) { const first = /** @type {HTMLElement|null} */ (state.chipsBox.querySelector('[role="radio"]:not([aria-disabled="true"])')); if (first) first.tabIndex = 0; }   // the group keeps one Tab stop
  const chosen = problemChips(state.summary, current).find((c) => c.key === current);
  fill(state.checkBox, !fromMap && (done || PANEL_TILES.includes(current) || current === LOW) ? checkPanel({ key: current, info: !!(chosen && chosen.info), limits: done ? limitsOf(state, current) : null }) : null, ...(fromMap ? [] : panelNodes(state, current)));
}

/**
 * The block a tile with its own panel shows under the description (#3973): the groups of similar images, the label
 * check, the uniqueness, the distribution or the text search; nothing for a tile that only filters the grid.
 * @param {CurationState} state The step.
 * @param {string} key The tile chosen.
 * @returns {HTMLElement[]} The nodes of the panel.
 */
function panelNodes(state, key) {
  if (key === LEAKS) return [state.leaks.node];
  if (key === SEARCH) return [state.explore.searchNode];
  if (key === SIMILAR) { state.explore.showBand(); return [state.explore.similarNode]; }   // its thumbnails only once open
  if (key === LABELS) return [state.labelCheck.node];
  if (key === DIST) return [state.distBox];
  if (key === LOW) return state.explore.uniqNodes;
  return [];
}
/**
 * Shows the images of one issue (or the low-quality ones) and updates chips, groups and toolbar.
 * @param {CurationState} state The step.
 * @param {string} key The issue, or the key of the low-quality filter.
 * @returns {void}
 */
function choose(state, key) {
  if (state.view !== 'active') { state.view = 'active'; draw(state); }
  state.lowOn = key === LOW;
  state.issue = key === LOW ? '' : key;
  state.dupShown = null;   // the grid of the near duplicates waits for a group again (#3982)
  leaveSearch(state);   // a check replaces the selection of the search (#3984)
  state.firstLoad = false;
  state.explore.clearSource();   // a check replaces the cluster, the search or the similar images in the grid (#3973)
  drawChips(state); drawGroups(state); drawToolbar(state); syncBrowse(state); state.selLine.draw(); syncAddress(state); state.grid.reload();
  loadSuggested(state);   // "Select suggested" counts the suggestions of this tile (#4115)
  const chosen = /** @type {HTMLElement|null} */ (state.chipsBox.querySelector(`[data-issue="${key}"]`));
  if (chosen && state.chipsBox.contains(document.activeElement)) chosen.focus();
}
/**
 * The form of the limits of a check (#4124, check_limits.js), kept while what it is drawn from stays the same.
 * @param {CurationState} state The step.
 * @param {string} key The check chosen.
 * @returns {HTMLFormElement|null} The form, or null for a check without limits.
 */
function limitsOf(state, key) {
  const sig = checkLimitsSig(key, state.summary, state.task);
  if (sig !== state.limits.sig) {
    state.limits = { sig, form: checkLimitsForm({ key, summary: state.summary, projectId: state.projectId, task: state.task, saved: async (summary) => { state.summary = summary; await load(state); } }) };
  }
  return state.limits.form;
}
/**
 * Opens the Active or the Excluded tab (the other filters of the step are left).
 * @param {CurationState} state The step.
 * @param {string} v The tab: 'active' or 'excluded'.
 * @returns {void}
 */
function openView(state, v) {
  state.view = v;
  state.selLine.draw();   // its scope names the view: the images excluded, or every image
  draw(state);
  state.grid.reload();
  loadSuggested(state);
}
/** Opens the Excluded tab and brings it into view: the images excluded can be restored there. @param {CurationState} state The step. */
function showExcluded(state) {
  openView(state, 'excluded');
  const bring = () => state.tabs.scrollIntoView({ block: 'start' });
  bring();
  setTimeout(() => { if (state.view === 'excluded') bring(); }, SETTLE_MS);   // the blocks above the tabs grow as they load
}
/** @param {CurationState} state The step. */
function drawTabs(state) {
  const excluded = excludedCount(state);
  redraw(state.tabs,
    ...['active', 'excluded'].map((v) =>
      el('button', {
        type: 'button', class: `tab${state.view === v ? ' active' : ''}`, 'aria-pressed': state.view === v ? 'true' : 'false', 'data-view': v, 'data-act': v,
        onclick: () => openView(state, v),
      }, v === 'active' ? t('cur.tab_active') : `${t('cur.tab_excluded')} (${num(excluded)})`)));
}
/**
 * "Show on the map", while a problem is chosen and the map exists (#2251).
 * @param {CurationState} state The step.
 * @returns {HTMLElement|null} The button, or null.
 */
function onMapButton(state) {
  if (!state.issue || PANEL_TILES.includes(state.issue) || !state.filterTotal || !state.explore.mapReady()) return null;
  return el('button', { type: 'button', class: 'btn', 'data-act': 'on-map', title: t('cur.on_map_hint'), onclick: once(() => showOnMap(state)) }, t('cur.on_map'));
}
/**
 * The first buttons of the bar (#3569, #3975, #4399): Select all (N) until every image of the filter is selected, then
 * Clear selection (n); with a partial selection the × that clears the ticks of the grid or the selection of the map
 * (as Esc) follows it, as in the Continuous Learning (#3977). With no image to select there is nothing to offer (#4116).
 * @param {CurationState} state The step.
 * @param {number} n The images the actions touch.
 * @returns {(HTMLElement|null)[]} The buttons.
 */
function clearOrSelect(state, n) {
  if (!n && !state.filterTotal) return [];
  const toggle = state.filterTotal ? selectToggle(state.grid, state.selLine, state.filterTotal, state.toolbar.querySelector('[data-act="all"], [data-act="clear"]:not(.icon-btn)')) : null;
  if (!n || (toggle && toggle.dataset.act === 'clear')) return [toggle];
  const clear = () => (state.grid.selected.size ? state.grid.setSelected([]) : state.explore.clearPicks());
  return [toggle, el('button', { type: 'button', class: 'icon-btn cur-clear', 'data-act': 'clear', 'aria-label': t('cur.clear_selection'), title: t('cur.clear_selection'), 'aria-keyshortcuts': 'Escape', onclick: clear }, icon('close', 16))];
}
/**
 * "Exclude N ▾" in red, with the reasons (#3977): the menu keeps the reason the Excluded tab shows.
 * @param {CurationState} state The step.
 * @param {number} n The images it excludes.
 * @returns {HTMLElement} The button with its menu.
 */
function excludeMenu(state, n) {
  const label = tn('cur.exclude_n', n, { n: num(n) });
  const wrap = menuButton('trash', label, () => exclusionItems(state), 'danger-outline cur-exclude', { text: `${label} ▾`, head: () => t('cur.exclude_head') });
  /** @type {HTMLElement} */ (wrap.firstElementChild).dataset.act = 'exclude';
  return wrap;
}
/**
 * The actions on the selection of the Active images, as in the Continuous Learning (#3974): Annotate N is the primary
 * one, then View images and the Actions menu (save as group, open in Images, tag, check labels), Keep N (or its way back
 * among the images kept) and Exclude N ▾ in red, with the reasons (#3977). They show only with a selection (#4116).
 * @param {CurationState} state The step.
 * @param {number} n The images the actions touch (at least one).
 * @returns {(HTMLElement|null)[]} The buttons.
 */
function selectionButtons(state, n) {
  const ids = () => actionIds(state);
  const fromMap = !state.grid.selected.size;
  return [
    el('button', { type: 'button', class: 'btn primary', 'data-act': 'annotate', onclick: once(() => state.explore.annotate(ids())) }, tn('sel.annotate', n, { n: num(n) })),
    el('button', { type: 'button', class: 'btn', 'data-act': 'view', onclick: () => state.explore.view(ids(), fromMap) }, tn('sel.view', n, { n: num(n) })),
    state.explore.actionsMenu(ids(), fromMap, () => openInImages(state, ids())),
    !analyzed(state) ? null
      : state.issue === KEPT   // the images kept: the way back, so they count as problems again (#2939)
        ? el('button', { type: 'button', class: 'btn', 'data-act': 'unkeep', title: t('cur.unkeep_hint'), onclick: once(() => unkeep(state)) }, t('cur.unkeep'))
        : keepButton(state),
    excludeMenu(state, n),
  ];
}
/**
 * The buttons of the bar (#4116): with nothing selected only the ways to select (the problem on the map, the
 * suggestions), with a selection only its actions; no button waits disabled for a selection.
 * @param {CurationState} state The step.
 * @param {number} n The images the actions touch.
 * @returns {(HTMLElement|null)[]} The buttons after Select all or Clear selection.
 */
function barButtons(state, n) {
  if (state.view === 'active') return n ? selectionButtons(state, n) : [onMapButton(state), suggestedButton(state)];
  return n ? [
    el('button', { type: 'button', class: 'btn primary', 'data-act': 'restore', onclick: once(() => restore(state)) }, t('cur.restore')),
    el('button', { type: 'button', class: 'btn danger-outline', 'data-act': 'delete', onclick: once(() => remove(state)) }, t('cur.delete')),
  ] : [];
}
/**
 * Whether the selection line goes in the side column of the map (#4114): while the Active images are shown with a
 * map, on a screen wide enough for the column to be open.
 * @param {CurationState} state The step.
 * @returns {boolean} True beside the map, false above the grid.
 */
export function lineBesideMap(state) {
  const narrow = typeof window.matchMedia === 'function' && window.matchMedia(SMALL_QUERY).matches;
  return state.view === 'active' && !narrow && !!state.explore.mapReady();
}
/** @param {CurationState} state The step. */
function drawToolbar(state) {
  const n = actionIds(state).length;   // the images ticked, else the selection of the map (#3975)
  const buttons = barButtons(state, n);
  /* the scope and selection line sits beside the map, as in the Continuous Learning (#4114); without a map it ends the
     row of the buttons that change it: one line above the grid, not three (#2636) */
  const beside = lineBesideMap(state);
  if (beside) fill(state.explore.sideSlot, state.selLine.node);
  redraw(state.toolbar, ...clearOrSelect(state, n), ...buttons, beside ? null : state.selLine.node);   // Select all, or Clear selection with one (#3569), first of the actions on the selection (#3771)
  state.toolbar.classList.toggle('has-selection', n > 0);   // with a selection the bar stays in the window, at its foot over the map (#4114)
  readParts(state.partsRead, state.view === 'active' ? actionIds(state) : [], state.task);   // the line says what the selection holds (#3977)
}
/**
 * The tile the grid shows, for the selection line (#3977): "Blurry (4 images)"; none for every image, the Excluded tab,
 * what the map sends or the search (its line says it, #3984).
 * @param {CurationState} state The step.
 * @returns {{name: string, n: number}|null} Its name and images.
 */
function shownTile(state) {
  /* a tile with its own panel (Leaks, Similar…) does not filter the grid: the grid is not its images (#4574) */
  const panel = PANEL_TILES.includes(state.issue);
  const name = panel || (state.explore && state.explore.query()) || searchOn(state) ? '' : filterName(state);
  return name ? { name, n: state.filterTotal } : null;
}
/**
 * Opens the images of the selection in the Images step (#3977), as "Open in Images" of the Continuous Learning.
 * @param {CurationState} state The step.
 * @param {string[]} ids The images.
 */
function openInImages(state, ids) {
  if (searchOn(state)) state.ctx.panels.images.showSearch(ids, state.searchShown.query);   // Images says it is a search: `?ids=&text=` (#3984)
  else state.ctx.panels.images.showIds(ids, null, t('sel.gallery_title'));
  state.page.showTab('images', true);
}
/** @param {CurationState} state The step. */
async function after(state) {
  await state.refreshProject();
  await load(state);
  state.leaks.load();   // an image excluded or brought back changes the groups that still leak (#4117)
  if (state.explore.mounted) state.explore.refresh();   // the map, its clusters and the groups of similar images lose the images that went
}
