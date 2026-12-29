// @ts-check
/* Step 3, Curation: the quality of the images and their labels. Measure the images, flag the ones that may hurt
 * the dataset, exclude or restore them, the thresholds of the checks, the label check and the distribution. The map
 * and what is made from it (search, similar images, uniqueness) are in step 2, Explore (#1397). */
import { KEPT, LOW, chipEnabled, nextChip, problemChips } from './curation_tiles.js';
import { limitsForm, limitsSig } from './curation_limits.js';
import { distributionPanel } from './dist_empty.js';
import { imageGrid } from '../images/grid.js';
import { openLightbox } from '../images/lightbox.js';
import { fiftyoneButton } from '../../shell/features.js';
import { issueName } from '../common/names.js';
import { ALL } from '../map/cluster_scope.js';
import { classColour } from '../common/class_colors.js';
import { clearOnEscape } from './clear_key.js';
import { scopeLabel, selectAll, selectSuggested, selectionLine } from '../explore/selection_line.js';
import { labelCheckBlock } from './label_check.js';
import { GROUPS_PAGE, drawGroups } from './curation_groups.js';
import { analyzed, excludedCount, flaggedCount } from './curation_summary.js';
import { curationFromSearch, curationToUrl } from './curation_address.js';
import { scopeBar, withTask } from './curation_scope.js';
import { tagFilter } from './curation_tag.js';
import { exclude, excludeSuggested, keep, openFiftyOne, pullExclusions, remove, restore, unkeep } from './curation_actions.js';
import { api } from '../../shell/api.js';
import { poll } from '../../shell/poll.js';
import { confirmDialog, once } from '../../shell/dialogs.js';
import { add, el, fill, icon, redraw } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toast, toastError } from '../../shell/toast.js';
import { nextStep } from '../../shell/widgets.js';
import { can, targetsOf } from '../../shell/capabilities.js';
import { keepEven } from '../../shell/even.js';

const ANY = '*'; // the quick filter "only with issues": the server filter issue=any

/** How long the page may keep growing above the tabs after the step opens, before they are brought into view again. */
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
 * @property {(id: string, label: string, tabs: {id: string, label: string, nodes: HTMLElement[], onShow?: () => void, primary?: Node[]}[], first: string) => {node: HTMLElement, select: (id: string, focus?: boolean, address?: boolean) => void, setCount: (id: string, count: number|null) => void, current: () => string|null}} tabsView Makes a step's tabs.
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
 * @property {CurationPage['tabsView']} tabsView Makes the tabs of the step.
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
 * @property {HTMLElement} groupsBox The groups of duplicates.
 * @property {number} groupsShown How many groups are shown.
 * @property {Map<string, string>} groupNames The file names of the images in the groups shown.
 * @property {HTMLElement} limitsBox Where the limits form is drawn.
 * @property {HTMLDetailsElement} limitsPanel The folded Limits panel.
 * @property {string} limitsSig What the limits form was drawn from.
 * @property {number|null} suggestedCount How many images the analysis suggests excluding.
 * @property {HTMLElement} distBox Where the distribution is drawn.
 * @property {HTMLElement} actionsBar The actions of the step.
 * @property {HTMLElement} nextBox The way on to the next step.
 * @property {boolean} lastSelected Whether the toolbar had a selection when the actions were drawn.
 * @property {HTMLElement} toolbar The toolbar over the grid.
 * @property {HTMLElement} tabs The Active and Excluded tabs.
 * @property {number} filterTotal The images of the filter now shown.
 * @property {boolean} mapHooked Whether the map preview follows the map.
 * @property {ReturnType<typeof poll>|null} mapFollow Reads the map again while it is computed and Explore is closed (its own reads stop then).
 * @property {() => Promise<void>} after Reads the project and the step again after a change.
 * @property {() => void} draw Draws the step again.
 * @property {ReturnType<typeof selectionLine>} selLine The selection line.
 * @property {ReturnType<typeof labelCheckBlock>} labelCheck The label check block.
 * @property {ReturnType<typeof imageGrid>} grid The grid of images.
 * @property {boolean} analyzing Whether an analysis is running.
 * @property {HTMLButtonElement} openFoBtn The button that opens FiftyOne.
 * @property {HTMLButtonElement} pullFoBtn The button that pulls the exclusions of FiftyOne.
 * @property {ReturnType<CurationPage['tabsView']>} sections The tabs.
 */

/**
 * The Curation step: the tiles of the problems, the grid with its filters, the groups of duplicates, the preview of
 * the map, the limits of the checks, the label check and the distribution.
 * @param {CurationPage} page What the project page gives the step.
 * @returns {object} The panel: its `node` (the section of the step), `mounted`, and the functions the page calls
 *   (`mount` when the step opens, `refresh`, `showExcluded`, `checkScope`...).
 */
export function curationPanel(page) {
  const limitsBox = el('div', { class: 'cur-limits-box' });
  const state = /** @type {CurationState} */ (/** @type {Partial<CurationState>} */ ({
    page, ctx: page.ctx, jobStarted: page.jobStarted, kindActive: page.kindActive, projectId: page.projectId,
    refreshProject: page.refreshProject, refreshCounts: page.refreshCounts, renderStepper: page.renderStepper, tabsView: page.tabsView,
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
    groupsBox: el('section', { class: 'cur-groups', 'aria-labelledby': 'h-cur-groups', hidden: true }),
    groupsShown: GROUPS_PAGE,
    /* the file names of the images in the groups shown (#1165), read from the images list by id */
    groupNames: new Map(),
    limitsBox,
    /* the thresholds, folded beside the problems (#865): the histograms with their limits, then the other limits */
    limitsPanel: el('details', { class: 'cur-limits', id: 'cur-limits', hidden: true }, el('summary', null, t('cur.limits')), limitsBox),
    limitsSig: '', // what the limits form was drawn from: it is drawn again only when that changes, so typing is kept
    suggestedCount: null,
    distBox: el('div', { class: 'dist-box' }),
    /* natural widths (#2275): five labels of very different lengths at one width would wrap beside the notice */
    actionsBar: el('div', { class: 'cur-actions cur-step-actions' }),
    nextBox: el('div', { class: 'cur-next' }), // the way on to step 4 once the images are measured (#336)
    lastSelected: false, // whether the toolbar had a selection when the actions were drawn
    toolbar: el('div', { class: 'toolbar btn-even' }),
    tabs: el('div', { class: 'tabs', role: 'group', 'aria-label': t('cur.view') }),
    filterTotal: 0, // the images of the filter now shown
    mapHooked: false,
    mapFollow: null,
    after: () => after(state),
    draw: () => draw(state),
  }));
  state.panel = { node: state.node, mounted: false };
  state.scope = scopeBar({ projectId: page.projectId, onChange: (task) => scopeTo(state, task) });
  buildParts(state);
  buildPanel(state);
  return state.panel;
}

/**
 * Makes the selection line and the label check, which need the step's functions.
 * @param {CurationState} state The step.
 */
function buildParts(state) {
  state.selLine = selectionLine({ scope: () => (state.view === 'excluded' ? t('sel.excluded') : scopeLabel('', ALL, null)) }); // above the grid (#1293)
  state.labelCheck = labelCheckBlock({
    projectId: state.projectId, onChange: () => load(state), classification: () => !state.ctx.project || can(state.ctx.project, 'single_class'),
    task: () => (state.ctx.project ? state.ctx.project.task : ''),
    mapReady: () => { const map = exploreOf(state); return map && map.mapRead() ? map.mapReady() : null; },
    mapStatus: () => { const map = exploreOf(state); return map && map.mapRead() && map.mapBusy() ? map.mapStatus() || t('sim.phase.environment') : ''; },
    compute: async (button) => { const map = exploreOf(state); if (map) { await map.compute(button); followMap(state, map); } },
  });
}

/** @param {CurationState} state The step. */
function buildPanel(state) {
  state.grid = imageGrid({
    projectId: state.projectId,
    selectable: true,
    query: () => ({ task: state.task, uniqueBelow: state.lowOn && state.view === 'active' && state.summary ? state.summary.low_uniqueness_below : null, status: state.view, tags: state.view === 'active' && state.tag ? [state.tag] : [], issue: state.view === 'active' ? (state.issue === ANY ? 'any' : state.issue) : '', label: filterName(state), emptyText: state.view === 'excluded' ? t('cur.no_excluded') : t('cur.no_match') }),
    onSelect: (sel) => { state.selLine.selected(sel.size); drawToolbar(state); },
    onLoad: (total) => { state.filterTotal = total; drawToolbar(state); syncAddress(state); },
    onOpen: (items, i, where) => openLightbox(state.projectId, items, i, { ...where, similar: similarIn(state), changed: () => after(state) }),
    targets: () => targetsOf(state.ctx.project),
    cardInfo: () => ({ classes: state.ctx.project ? state.ctx.project.classes : [], class_colors: state.ctx.project ? state.ctx.project.class_colors : {}, single: can(state.ctx.project, 'single_class') }),
    onValue: () => state.refreshProject(),
    quiet: () => (state.view === 'active' && state.ctx.project && state.ctx.project.notes_everywhere) || [],   // #2292
  });
  state.tagFilter = tagFilter({ projectId: state.projectId, task: () => state.task, onChange: (tag) => { state.tag = tag; drawToolbar(state); syncAddress(state); state.grid.reload(); } });
  state.ctx.curationSelected = () => [...state.grid.selected];
  clearOnEscape({ node: state.node, grid: state.grid });   // Esc clears the selection (#1334)
  state.analyzing = false;
  state.ctx.watchers.push(() => {
    if (state.panel.mounted && state.analyzing !== state.kindActive('analyze')) { state.analyzing = !state.analyzing; drawNotice(state); }
  });
  state.chipsBox.addEventListener('keydown', (e) => {
    const keys = [.../** @type {NodeListOf<HTMLElement>} */ (state.chipsBox.querySelectorAll('button:not(:disabled)'))].map((b) => b.dataset.issue);
    const at = document.activeElement && state.chipsBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.issue : chosenChip(state);
    const to = nextChip(keys, at, e.key);
    if (to == null) return;
    e.preventDefault();
    choose(state, to);
  });
  state.openFoBtn = fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: once(() => openFiftyOne(state), () => state.kindActive('fiftyone')) }, t('cur.open_fo')));
  state.ctx.watchers.push(() => { state.openFoBtn.disabled = state.kindActive('fiftyone'); });
  state.pullFoBtn = fiftyoneButton(el('button', { type: 'button', class: 'btn', title: t('cur.fo_hint'), onclick: once(() => pullExclusions(state)) }, t('cur.pull_fo')));
  /* one subject per tab under the tiles (#865): the problems and their images first; the map is in Explore (#1397) */
  state.sections = state.tabsView('curation', t('cur.sections'), [
    /* the limits take the whole width above the problems, their histograms side by side; the grid takes the rest:
       one map only, in Explore (#2248, #2251), which "Show on the map" opens with the images of the problem */
    /* the actions of the analysis are about the problems: they share a line with the notice, in this tab only (#2275) */
    /* the task picker scopes every tab: it sits at the right of the tabs, as the gallery's sits on its own bar (#2636) */
    { id: 'problems', label: t('cur.tab.problems'), primary: [state.scope.node], onShow: () => syncAddress(state), nodes: [el('div', { class: 'cur-head' }, state.noticeBox, state.actionsBar), state.limitsPanel,
      el('div', { class: 'cur-main' }, state.tabs, state.chipsBox, state.tagFilter.node, state.groupsBox, state.toolbar, state.grid.node)] },
    { id: 'labelcheck', label: t('cur.tab.labelcheck'), primary: [state.scope.node], onShow: () => syncAddress(state), nodes: [state.labelCheck.node] },
    { id: 'distribution', label: t('cur.tab.distribution'), primary: [state.scope.node], onShow: () => syncAddress(state), nodes: [state.distBox] },
  ], 'problems');
  add(state.node,
    el('span', { id: 'h-curation', class: 'sr-only' }, t('step.curation')),
    state.nextBox,
    state.sections.node);
  onLanguage(state.node, () => { if (state.panel.mounted) { state.limitsSig = ''; draw(state); } });   // chips, tabs and buttons name counts and scopes
  /** The Images step sends the person here when every image is excluded. */
  state.panel.showExcluded = () => showExcluded(state);
  /** "Check labels" on a scope of the map (#1291): Explore sends it here. */
  state.panel.checkScope = (scope, name, task) => state.labelCheck.checkScope(scope, name, task);
  state.panel.mount = () => {
    const asked = curationFromSearch(window.location.search);   // a reload, Back or a link keeps the chip chosen (the problem, low uniqueness or Excluded)
    if (asked) { Object.assign(state, { issue: asked.issue, lowOn: asked.low, view: asked.view, tag: asked.tag || '', task: asked.task ?? null, firstLoad: asked.decided ? false : state.firstLoad }); state.tagFilter.set(state.tag); state.selLine.draw(); }
    state.addressRead = true;
    state.scope.set(state.task);
    reserve(state);
    return Promise.allSettled([load(state), state.labelCheck.load(), loadMap(state), state.scope.load()]);   // a skeleton shows meanwhile (#1103)
  };
  /** Coming back to the step: images excluded or restored elsewhere meanwhile change the tab count and the grid. */
  state.panel.show = async () => {
    const before = excludedCount(state);
    await state.refreshCounts();   // not refreshProject: that one ends by opening this step again (#2053)
    if (excludedCount(state) !== before) after(state);   // reads the step again with the new counts
    else drawTabs(state);
    syncAddress(state);   // the address was cleared on leaving the step (#2281)
  };
  state.panel.refresh = () => { load(state); state.labelCheck.load(); loadMap(state); };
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
 * What the step keeps in the address: the filter of the problems only while the Problems tab is open (Label check and
 * Distribution have none), the task always.
 * @param {CurationState} state The step.
 * @returns {import('./curation_address.js').CurationAddress} The address state.
 */
function addressOf(state) {
  if (state.sections && state.sections.current() !== 'problems') return { issue: '', low: false, view: 'active', decided: false, task: state.task };
  return { issue: state.issue, low: state.lowOn, view: state.view, decided: !state.firstLoad, task: state.task, tag: state.tag };
}
/**
 * The task picker chose a task (or all of them): the numbers, groups, limits and grid are read again for it (#2422).
 * @param {CurationState} state The step.
 * @param {number|null} task The task, or null for the whole project.
 */
function scopeTo(state, task) {
  state.task = task;
  state.limitsSig = '';
  load(state);
}
/** The Explore step, owner of the map (#1397); null on a page without it. @param {CurationState} state The step. */
function exploreOf(state) { return (state.ctx.panels && state.ctx.panels.explore) || null; }
/** "Show similar" of the lightbox: the neighbors of an image are shown in Explore, once a map exists. @param {CurationState} state The step. */
function similarIn(state) {
  const map = exploreOf(state);
  return map && map.mapReady() ? (img) => map.showSimilar(img) : null;
}
/**
 * "Show on the map" (#2251): the images of the chosen problem become the selection of the one map, in Explore.
 * @param {CurationState} state The step.
 * @returns {Promise<void>} Resolves once Explore was asked.
 */
async function showOnMap(state) {
  const map = exploreOf(state);
  if (!map || !state.issue) return;
  const params = new URLSearchParams({ status: 'active', issue: state.issue === ANY ? 'any' : state.issue, ids_only: 'true', limit: '1' });
  if (state.task != null) params.set('task', String(state.task));
  try {
    const answer = await api('GET', `/projects/${state.projectId}/images?${params}`);
    await map.showPicks((answer && answer.ids) || []);
  } catch (e) { toastError(e); }
}
/**
 * The button that starts the analysis (or the new one, when there is a result already).
 * @param {CurationState} state The step.
 * @param {boolean} [recompute] Whether it analyzes again what was analyzed.
 * @returns {HTMLElement} The button.
 */
function analyzeBtn(state, recompute) {
  return el('button', { type: 'button', class: `btn${recompute ? '' : ' primary'}`, disabled: state.kindActive('analyze'), onclick: once(() => analyze(state, recompute), () => state.kindActive('analyze')) },
    recompute ? t('cur.reanalyze') : t('cur.analyze'));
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
  state.suggestedCount = null;
  if (analyzed(state)) {
    try { state.suggestedCount = (await api('GET', withTask(`/projects/${state.projectId}/curation/suggested?count=1`, state.task))).total; } catch { state.suggestedCount = null; }
  }
  if (state.firstLoad && analyzed(state)) { state.firstLoad = false; if (flaggedCount(state)) state.issue = ANY; }  // problems first
  else if (state.issue === ANY && !flaggedCount(state)) state.issue = '';
  draw(state);
  state.tagFilter.load();   // the tags and their counts of the task
  state.grid.reload();
}
/* asks Explore for the map (read once there): the preview and the label check follow each of its changes */
/** @param {CurationState} state The step. */
async function loadMap(state) {
  const map = exploreOf(state);
  if (!map) return;
  if (!state.mapHooked) { state.mapHooked = true; map.onMap(() => { drawToolbar(state); state.labelCheck.refresh(); }); }
  try { await map.loadMap(); } finally { drawToolbar(state); state.labelCheck.refresh(); }
  followMap(state, map);
}
/**
 * Follows a map being computed while Explore is closed (#2930: the label check said "Not computed yet" all along):
 * reads it again every 2 s until it is done; each read redraws the preview and the label check through `onMap`.
 * @param {CurationState} state The step.
 * @param {*} map The Explore panel.
 */
function followMap(state, map) {
  if (!map.mapBusy() || (state.mapFollow && state.mapFollow.running)) return;
  state.mapFollow = poll(async () => { await map.loadMap(true); return map.mapBusy(); }, { every: 2000, node: state.labelCheck.node });
  state.mapFollow.start(2000);
}
/** @param {CurationState} state The step. */
function draw(state) {
  drawNotice(state);
  drawActions(state);
  drawChips(state);
  drawGroups(state);
  drawLimits(state);
  drawTabs(state);
  drawToolbar(state);
  state.limitsPanel.hidden = !(analyzed(state) && state.summary.thresholds);
  state.chipsBox.hidden = state.view !== 'active';   // before the analysis the checks show what they look for (#3319)
  state.tagFilter.hide(state.view !== 'active');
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
    fill(state.noticeBox, el('div', { class: 'callout cur-callout-line' }, icon('info'), el('strong', null, t('cur.not_analyzed')),
      el('span', { class: 'cur-callout-actions' }, analyzeBtn(state, false))));
  }
}
/* the actions of the step, at the top right (#336, #2086): "Exclude suggested" is the one primary while nothing is selected
   (a selection has its own primary in the toolbar) and ends the row; the safe ones are outlined and "reset" (asks first) comes last of them */
/** @param {CurationState} state The step. */
function drawActions(state) {
  const lead = analyzed(state) && state.view === 'active' && !state.grid.selected.size && state.suggestedCount > 0
    ? el('button', { type: 'button', class: 'btn primary', 'data-act': 'exclude-suggested', onclick: once(() => excludeSuggested(state)) }, t('cur.exclude_suggested', { n: num(state.suggestedCount) }))
    : null;
  labelFiftyOne(state);
  /* before the analysis only what works without it is offered (#340), in the notice (#2636) */
  redraw(state.actionsBar,
    analyzed(state) ? state.pullFoBtn : null, analyzed(state) ? state.openFoBtn : null, analyzed(state) ? analyzeBtn(state, true) : null,
    analyzed(state) ? el('button', { type: 'button', class: 'btn danger-outline cur-reset', 'data-act': 'reset-analysis', onclick: () => resetAnalysis(state) }, t('cur.reset')) : null, lead);   // the step's primary is the last, at the right (#2086)
  fill(state.nextBox, analyzed(state) ? nextStep(t('step.annotations'), () => state.page.showTab('annotations', true)) : null);
}
/**
 * Writes the FiftyOne buttons in the language now in use (#2298): they are kept between draws, and one left out of the
 * page (the pull before the analysis) misses the in-place switch of the language.
 * @param {CurationState} state The step.
 */
function labelFiftyOne(state) {
  state.openFoBtn.textContent = t('cur.open_fo');
  state.pullFoBtn.textContent = t('cur.pull_fo');
  if (!state.pullFoBtn.classList.contains('is-unavailable')) state.pullFoBtn.title = t('cur.fo_hint');   // else it says how to install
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
  state.limitsPanel.hidden = false;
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
  return key === ANY ? t('cur.only_issues') : chipName(key, false);
}
/**
 * The name of a problem chip.
 * @param {string} key The filter of the chip.
 * @param {boolean} info Whether the check only describes the image.
 * @returns {string} The name.
 */
function chipName(key, info) {
  if (key === 'exact_duplicate') return t('cur.tile.exact_duplicates');
  if (key === LOW) return t('cur.tile.low_uniqueness');
  if (key === KEPT) return t('cur.chip_kept');
  const name = key.split(',').map(issueName).join(' / ');
  return info ? t('cur.chip_info', { name }) : name;
}
/**
 * Help of a problem chip.
 * @param {string} key The filter of the chip.
 * @returns {string|null} The text, or null.
 */
function chipHelp(key) {
  if (key === 'exact_duplicate') return tr('cur.tile.exact_duplicates.help', '') || null;
  if (key === LOW) return t('uniq.value_help');
  if (key === KEPT) return t('cur.chip_kept.help');
  return tr(`issue.${key}.help`, '') || null;
}
/* the one filter of the grid by problem (#2275): "All", "Only with issues", then a chip per check with its count. One
   radio group: a single Tab stop (the chosen chip) and the arrow keys move between the chips (#340) */
/** @param {CurationState} state The step. */
function drawChips(state) {
  const totals = (state.summary && state.summary.totals) || {};
  const counts = (state.summary && state.summary.counts) || {};
  if (!analyzed(state)) { drawPendingChecks(state); return; }
  const current = chosenChip(state);
  const all = Math.max(1, totals.active || 0);
  /* a card per check, as the checks of the Continuous Learning (#3319): the count, the name and its share of the images */
  const mk = (key, label, n, help, enabled = true) =>
    el('button', {
      type: 'button', role: 'radio', class: `chip-btn cur-check${current === key ? ' active' : ''}${n ? '' : ' is-empty'}`, 'aria-checked': current === key ? 'true' : 'false',
      tabindex: current === key ? '0' : '-1', title: help || null, 'data-issue': key, 'data-act': key, disabled: !enabled,
      onclick: () => choose(state, key),
    }, el('span', { class: 'cur-check-name' }, label), el('span', { class: 'count' }, num(n)), findLine(help), shareBar(Math.min(100, Math.round((100 * n) / all))));
  const flagged = flaggedCount(state);
  redraw(state.chipsBox,
    mk('', t('cur.all'), totals.active || 0, t('cur.all.help')),
    mk(ANY, t('cur.only_issues'), flagged, t('cur.only_issues.help'), flagged > 0 || current === ANY),
    ...problemChips(state.summary, current).map((c) => mk(c.key, chipName(c.key, c.info), c.count, chipHelp(c.key), chipEnabled(c, current === c.key))));
  state.sections.setCount('problems', flaggedCount(state) || null);
  state.sections.setCount('labelcheck', counts.suspicious_annotations || null);   // the label check has its own tab
}
/**
 * What a check looks for, under its name (the whole text, #3539).
 * @param {string|null} help The help of the check.
 * @returns {HTMLElement|null} The line, or null without a help.
 */
function findLine(help) {
  return help ? el('span', { class: 'cur-check-find' }, help) : null;
}
/**
 * The bar of a check: the share of the images it found.
 * @param {number|null} share The percent, or null before the check ran (no bar: an empty track reads "none found").
 * @returns {HTMLElement} The bar.
 */
function shareBar(share) {
  return el('span', { class: `cur-check-bar${share == null ? ' is-unknown' : ''}`, 'aria-hidden': 'true' },
    el('span', { style: `inline-size:${share || 0}%` }));
}
/**
 * The checks before the analysis (#3319): every check the analysis runs, with what it looks for, so the person sees
 * what will be looked for before pressing Analyze, as in the Continuous Learning. None says "Not run" (#3539): the
 * banner above already says nothing was analyzed.
 * @param {CurationState} state The step.
 */
function drawPendingChecks(state) {
  redraw(state.chipsBox, ...problemChips(null, '').map((c) => el('button', {
    type: 'button', role: 'radio', class: 'chip-btn cur-check is-pending', 'aria-checked': 'false', tabindex: '-1', disabled: true,
    title: chipHelp(c.key), 'data-issue': c.key,
  }, el('span', { class: 'cur-check-name' }, chipName(c.key, c.info)), findLine(chipHelp(c.key)), shareBar(null))));
  state.sections.setCount('problems', null);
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
  drawChips(state); drawGroups(state); drawToolbar(state); state.grid.reload();
  const chosen = /** @type {HTMLElement|null} */ (state.chipsBox.querySelector(`[data-issue="${key}"]`));
  if (chosen && state.chipsBox.contains(document.activeElement)) chosen.focus();
}
/** The folded Limits panel (#865, curation_limits.js), drawn again only when its data changed. @param {CurationState} state The step. */
function drawLimits(state) {
  const sig = limitsSig(state.summary, state.task);
  if (sig === state.limitsSig) return;
  state.limitsSig = sig;
  fill(state.limitsBox, limitsForm({
    summary: state.summary, projectId: state.projectId, task: state.task, open: () => { state.limitsPanel.open = true; },
    saved: async (summary) => { state.summary = summary; await load(state); },
  }));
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
}
/** Opens the Excluded tab and brings it into view: the images excluded can be restored there. @param {CurationState} state The step. */
function showExcluded(state) {
  state.sections.select('problems', false, true);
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
  const map = exploreOf(state);
  if (!state.issue || !state.filterTotal || !map || !map.mapReady()) return null;
  return el('button', { type: 'button', class: 'btn', 'data-act': 'on-map', title: t('cur.on_map_hint'), onclick: once(() => showOnMap(state)) }, t('cur.on_map'));
}
/** @param {CurationState} state The step. */
function drawToolbar(state) {
  const n = state.grid.selected.size;
  if (state.lastSelected !== n > 0) { state.lastSelected = n > 0; drawActions(state); }   // the primary moves to the selection and back
  const buttons = [];
  /* the actions on a selection are always there, disabled until something is selected (and primary only then: one
   primary at a time, #2086): the row does not change size */
  if (state.view === 'active') {
    buttons.push(
      el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !state.filterTotal, title: t('cur.select_all'), onclick: () => selectAll(state.grid, state.selLine) }, t('cur.select_all_n', { n: num(state.filterTotal) })),
      onMapButton(state),
      /* the suggestions come from the analysis: the button waits for it, the notice above says so (#2636) */
      analyzed(state) ? el('button', { type: 'button', class: 'btn', 'data-act': 'suggested', disabled: state.suggestedCount === 0, title: t('cur.select_suggested'), onclick: () => selectSuggested(state.projectId, state.grid, state.selLine) }, state.suggestedCount == null ? t('cur.select_suggested') : t('cur.select_suggested_n', { n: num(state.suggestedCount) })) : null);
    buttons.push(
      el('button', { type: 'button', class: 'btn', 'data-act': 'clear', disabled: !n, onclick: () => state.grid.setSelected([]) }, t('cur.clear')),
      !analyzed(state) ? null
        : state.issue === KEPT   // the images kept: the way back, so they count as problems again (#2939)
          ? el('button', { type: 'button', class: 'btn', 'data-act': 'unkeep', disabled: !n, title: t('cur.unkeep_hint'), onclick: once(() => unkeep(state)) }, t('cur.unkeep'))
          : el('button', { type: 'button', class: 'btn', 'data-act': 'keep', disabled: !n, title: t('cur.keep_hint'), onclick: once(() => keep(state)) }, t('cur.keep')),
      el('button', { type: 'button', class: n ? 'btn primary' : 'btn', 'data-act': 'exclude', disabled: !n, onclick: once(() => exclude(state)) }, t('cur.exclude')));
  } else {
    buttons.push(el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !state.filterTotal, onclick: () => selectAll(state.grid, state.selLine) }, t('cur.select_all_n', { n: num(state.filterTotal) })));
    buttons.push(
      el('button', { type: 'button', class: 'btn', 'data-act': 'clear', disabled: !n, onclick: () => state.grid.setSelected([]) }, t('cur.clear')),
      el('button', { type: 'button', class: n ? 'btn primary' : 'btn', 'data-act': 'restore', disabled: !n, onclick: once(() => restore(state)) }, t('cur.restore')),
      el('button', { type: 'button', class: 'btn danger-outline', 'data-act': 'delete', disabled: !n, onclick: once(() => remove(state)) }, t('cur.delete')));
  }
  /* the scope and selection line ends the row of the buttons that change it: one line above the grid, not three (#2636) */
  redraw(state.toolbar, ...buttons, state.selLine.node);
  keepEven(state.toolbar);
}
/** @param {CurationState} state The step. */
async function after(state) {
  await state.refreshProject();
  await load(state);
  const map = exploreOf(state);
  if (map && map.mounted) map.refresh();   // its grid shows the active images
}
