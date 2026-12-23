// @ts-check
/* Step 3, Curation: the quality of the images and their labels. Measure the images, flag the ones that may hurt
 * the dataset, exclude or restore them, the thresholds of the checks, the label check and the distribution. The map
 * and what is made from it (search, similar images, uniqueness) are in step 2, Explore (#1397). */
import { chipIsOff, issueTiles, nextChip, tileEnabled, tileOfIssue } from './curation_tiles.js';
import { limitsForm, limitsSig } from './curation_limits.js';
import { distributionPanel } from './dist_empty.js';
import { imageGrid } from '../images/grid.js';
import { openLightbox } from '../images/lightbox.js';
import { fiftyoneButton } from '../../shell/features.js';
import { INFORMATIVE, ISSUES, issueName } from '../common/names.js';
import { mapCanvas } from '../map/map_canvas.js';
import { sideView } from '../map/map_side.js';
import { ALL } from '../map/cluster_scope.js';
import { classColour } from '../common/class_colors.js';
import { clearOnEscape } from './clear_key.js';
import { scopeLabel, selectAll, selectSuggested, selectionLine } from '../explore/selection_line.js';
import { labelCheckBlock } from './label_check.js';
import { GROUPS_PAGE, drawGroups } from './curation_groups.js';
import { analyzed, flaggedCount } from './curation_summary.js';
import { curationFromSearch, curationToUrl } from './curation_address.js';
import { exclude, excludeSuggested, openFiftyOne, pullExclusions, remove, restore } from './curation_actions.js';
import { api } from '../../shell/api.js';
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
 * @property {(id: string, label: string, tabs: {id: string, label: string, nodes: HTMLElement[]}[], first: string) => {node: HTMLElement, select: (id: string, focus?: boolean, address?: boolean) => void, setCount: (id: string, count: number|null) => void}} tabsView Makes a step's tabs.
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
 * @property {boolean} lowOn Whether the low-uniqueness tile is pressed.
 * @property {string} view The tab of the grid: active or excluded.
 * @property {boolean} firstLoad Whether the step was not read yet.
 * @property {HTMLElement} noticeBox The line about the analysis.
 * @property {HTMLElement} chipsBox The chips of the problems.
 * @property {HTMLElement} tilesBox The tiles of the problems.
 * @property {HTMLElement} groupsBox The groups of duplicates.
 * @property {number} groupsShown How many groups are shown.
 * @property {Map<string, string>} groupNames The file names of the images in the groups shown.
 * @property {HTMLElement} limitsBox Where the limits form is drawn.
 * @property {HTMLDetailsElement} limitsPanel The folded Limits panel.
 * @property {ReturnType<typeof mapCanvas>} sideCanvas The canvas of the map preview.
 * @property {HTMLElement} sideMap The preview of the map.
 * @property {HTMLElement} split The grid and the column beside it (the Problems tab).
 * @property {HTMLElement} side The column beside the grid: the map preview and the limits, which only apply to the active images.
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
 * @property {() => Promise<void>} after Reads the project and the step again after a change.
 * @property {() => void} draw Draws the step again.
 * @property {ReturnType<typeof selectionLine>} selLine The selection line.
 * @property {ReturnType<typeof labelCheckBlock>} labelCheck The label check block.
 * @property {ReturnType<typeof imageGrid>} grid The grid of images.
 * @property {boolean} analyzing Whether an analysis is running.
 * @property {HTMLButtonElement} openFoBtn The button that opens FiftyOne.
 * @property {HTMLButtonElement} pullFoBtn The button that pulls the exclusions of FiftyOne.
 * @property {ReturnType<CurationPage['tabsView']>} sections The tabs.
 * @property {{summary: object|null, issue: string, ids: Set<string>}|null} [marked] The images the map preview marks, and what they were read for.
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
    lowOn: false, // the low-uniqueness tile is pressed: the grid keeps the images below the summary's `low_uniqueness_below` (#865)
    view: 'active',
    firstLoad: true,
    noticeBox: el('div', { class: 'cur-notice' }),
    chipsBox: el('div', { class: 'issue-chips', role: 'radiogroup', 'aria-label': t('cur.filter') }),
    tilesBox: el('div', { class: 'cur-tiles', role: 'group', 'aria-label': t('cur.tiles'), hidden: true }),
    groupsBox: el('section', { class: 'cur-groups', 'aria-labelledby': 'h-cur-groups', hidden: true }),
    groupsShown: GROUPS_PAGE,
    /* the file names of the images in the groups shown (#1165), read from the images list by id */
    groupNames: new Map(),
    limitsBox,
    /* the thresholds, folded beside the problems (#865): the histograms with their limits, then the other limits */
    limitsPanel: el('details', { class: 'cur-limits', id: 'cur-limits', hidden: true }, el('summary', null, t('cur.limits')), limitsBox),
    sideCanvas: mapCanvas(),
    sideMap: el('div', { class: 'cur-side-body' }),
    limitsSig: '', // what the limits form was drawn from: it is drawn again only when that changes, so typing is kept
    suggestedCount: null,
    distBox: el('div', { class: 'dist-box' }),
    actionsBar: el('div', { class: 'cur-actions cur-step-actions btn-even' }),
    nextBox: el('div', { class: 'cur-next' }), // the way on to step 4 once the images are measured (#336)
    lastSelected: false, // whether the toolbar had a selection when the actions were drawn
    toolbar: el('div', { class: 'toolbar btn-even' }),
    tabs: el('div', { class: 'tabs', role: 'group', 'aria-label': t('cur.view') }),
    filterTotal: 0, // the images of the filter now shown
    mapHooked: false,
    after: () => after(state),
    draw: () => draw(state),
  }));
  state.panel = { node: state.node, mounted: false };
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
    task: () => (state.ctx.project ? state.ctx.project.task : 'classification'),
    mapReady: () => { const map = exploreOf(state); return map && map.mapRead() ? map.mapReady() : null; },
    compute: (button) => { const map = exploreOf(state); if (map) map.compute(button); },
  });
}

/** @param {CurationState} state The step. */
function buildPanel(state) {
  state.grid = imageGrid({
    projectId: state.projectId,
    selectable: true,
    query: () => ({ uniqueBelow: state.lowOn && state.view === 'active' && state.summary ? state.summary.low_uniqueness_below : null, status: state.view, issue: state.view === 'active' ? (state.issue === ANY ? 'any' : state.issue) : '', emptyText: state.view === 'excluded' ? t('cur.no_excluded') : t('cur.no_match') }),
    onSelect: (sel) => { state.selLine.selected(sel.size); drawToolbar(state); },
    onLoad: (total) => { state.filterTotal = total; drawToolbar(state); curationToUrl({ issue: state.issue, low: state.lowOn, view: state.view, decided: !state.firstLoad }); },
    onOpen: (items, i, where) => openLightbox(state.projectId, items, i, { ...where, similar: similarIn(state), changed: () => after(state) }),
    targets: () => targetsOf(state.ctx.project),
    onValue: () => state.refreshProject(),
  });
  state.ctx.curationSelected = () => [...state.grid.selected];
  clearOnEscape({ node: state.node, grid: state.grid });   // Esc clears the selection (#1334)
  state.analyzing = false;
  state.ctx.watchers.push(() => {
    if (state.panel.mounted && state.analyzing !== state.kindActive('analyze')) { state.analyzing = !state.analyzing; drawNotice(state); }
  });
  state.chipsBox.addEventListener('keydown', (e) => {
    const keys = [.../** @type {NodeListOf<HTMLElement>} */ (state.chipsBox.querySelectorAll('button:not(:disabled)'))].map((b) => b.dataset.issue);
    const at = document.activeElement && state.chipsBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.issue : state.issue;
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
    /* the limits take the whole width above the problems, their histograms side by side; beside the grid only the
       compact map, which fits the screen without a scroll of its own (#2248) */
    { id: 'problems', label: t('cur.tab.problems'), nodes: [state.noticeBox, state.limitsPanel, state.split = el('div', { class: 'cur-split' },
      el('div', { class: 'cur-main' }, state.tabs, state.chipsBox, state.groupsBox, state.toolbar, state.selLine.node, state.grid.node),
      state.side = el('aside', { class: 'cur-side', 'aria-label': t('cur.side') },
        el('section', { class: 'cur-side-map', 'aria-labelledby': 'h-cur-side-map' },
          el('div', { class: 'cur-side-head' }, el('h3', { id: 'h-cur-side-map' }, t('sim.title')),
            el('button', { type: 'button', class: 'btn small', 'data-act': 'open-map', onclick: () => openMap(state) }, t('cur.side_map_open'))),
          state.sideMap)))] },
    { id: 'labelcheck', label: t('cur.tab.labelcheck'), nodes: [state.labelCheck.node] },
    { id: 'distribution', label: t('cur.tab.distribution'), nodes: [state.distBox] },
  ], 'problems');
  add(state.node,
    el('span', { id: 'h-curation', class: 'sr-only' }, t('step.curation')),
    state.actionsBar,
    state.nextBox,
    state.tilesBox,
    state.sections.node);
  onLanguage(state.node, () => { if (state.panel.mounted) { state.limitsSig = ''; draw(state); } });   // chips, tabs and buttons name counts and scopes
  /** The Images step sends the person here when every image is excluded. */
  state.panel.showExcluded = () => showExcluded(state);
  /** "Check labels" on a scope of the map (#1291): Explore sends it here. */
  state.panel.checkScope = (scope, name, task) => state.labelCheck.checkScope(scope, name, task);
  state.panel.mount = () => {
    const asked = curationFromSearch(window.location.search);   // a reload, Back or a link keeps the tile pressed (the problem, low uniqueness or Excluded)
    if (asked) { Object.assign(state, { issue: asked.issue, lowOn: asked.low, view: asked.view, firstLoad: false }); state.selLine.draw(); }
    return Promise.allSettled([load(state), state.labelCheck.load(), loadMap(state)]);   // a skeleton shows meanwhile (#1103)
  };
  /** Coming back to the step: images excluded or restored elsewhere meanwhile change the tab count and the grid. */
  state.panel.show = async () => {
    const before = excludedCount(state);
    await state.refreshCounts();   // not refreshProject: that one ends by opening this step again (#2053)
    if (excludedCount(state) !== before) after(state);   // reads the step again with the new counts
    else drawTabs(state);
  };
  state.panel.refresh = () => { load(state); state.labelCheck.load(); loadMap(state); };
}

/** The Explore step, owner of the map (#1397); null on a page without it. @param {CurationState} state The step. */
function exploreOf(state) { return (state.ctx.panels && state.ctx.panels.explore) || null; }
/** "Show similar" of the lightbox: the neighbours of an image are shown in Explore, once a map exists. @param {CurationState} state The step. */
function similarIn(state) {
  const map = exploreOf(state);
  return map && map.mapReady() ? (img) => map.showSimilar(img) : null;
}
/** "Open in Explore": the map tab of step 2. @param {CurationState} state The step. */
function openMap(state) {
  const tabs = state.ctx.subtabs && state.ctx.subtabs.explore;
  if (tabs) tabs.select('map');
  state.page.showTab('explore');
}
/** @param {CurationState} state The step. */
function analyzeBtn(state, recompute) {
  return el('button', { type: 'button', class: `btn${recompute ? '' : ' primary'}`, disabled: state.kindActive('analyze'), onclick: once(() => analyze(state, recompute), () => state.kindActive('analyze')) },
    recompute ? t('cur.reanalyze') : t('cur.analyze'));
}
/** @param {CurationState} state The step. */
async function analyze(state, recompute) {
  try {
    const job = await api('POST', `/projects/${state.projectId}/curation/analyze`, { json: { recompute: !!recompute } });
    toast(t('cur.started'), 'info', 3000);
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
    state.dists = await api('GET', `/projects/${state.projectId}/curation/distributions`);
  } catch {
    state.dists = null;
  }
  fill(state.distBox, distributionPanel(state.dists, () => state.page.showTab('annotations', true), (name) => classColour(state.ctx.project, name).color));
}
/** @param {CurationState} state The step. */
async function load(state) {
  loadDistributions(state);
  try {
    state.summary = await api('GET', `/projects/${state.projectId}/curation`);
  } catch (err) {
    state.summary = null;
    if (err.status !== 404) toastError(err);
  }
  if (state.summary && state.ctx.project) {
    state.ctx.project.counts = { ...(state.ctx.project.counts || {}), analyzed: (state.summary.totals || {}).measured || 0, with_issues: flaggedCount(state) };
    state.renderStepper();
  }
  state.suggestedCount = null;
  if (analyzed(state)) {
    try { state.suggestedCount = (await api('GET', `/projects/${state.projectId}/curation/suggested?count=1`)).total; } catch { state.suggestedCount = null; }
  }
  if (state.firstLoad && analyzed(state)) { state.firstLoad = false; if (flaggedCount(state)) state.issue = ANY; }  // problems first
  else if (state.issue === ANY && !flaggedCount(state)) state.issue = '';
  draw(state);
  state.grid.reload();
}
/* asks Explore for the map (read once there): the preview and the label check follow each of its changes */
/** @param {CurationState} state The step. */
async function loadMap(state) {
  const map = exploreOf(state);
  if (!map) return;
  if (!state.mapHooked) { state.mapHooked = true; map.onMap(() => { drawSide(state); state.labelCheck.refresh(); }); }
  try { await map.loadMap(); } finally { drawSide(state); state.labelCheck.refresh(); }
}
/** @param {CurationState} state The step. */
function draw(state) {
  drawNotice(state);
  drawActions(state);
  drawChips(state);
  drawTiles(state);
  drawGroups(state);
  drawLimits(state);
  drawTabs(state);
  drawToolbar(state);
  state.limitsPanel.hidden = !(analyzed(state) && state.summary.thresholds);
  state.chipsBox.hidden = !analyzed(state) || state.view !== 'active';
  state.side.hidden = state.view !== 'active';   // the map preview and the limits are about the active images (#1742)
  state.split.classList.toggle('cur-split-solo', state.view !== 'active');
  drawSide(state);
}
/** @param {CurationState} state The step. */
function drawNotice(state) {
  if (analyzed(state)) {
    const totals = state.summary.totals || {};
    fill(state.noticeBox, el('p', { class: 'muted' }, tn('cur.measured', totals.active || 0, { measured: num(totals.measured || 0) })));
  } else {
    /* one line, only in the Problems tab (#1399) */
    fill(state.noticeBox, el('div', { class: 'callout cur-callout-line' }, icon('info'), el('strong', null, t('cur.not_analyzed')), analyzeBtn(state, false)));
  }
}
/* the actions of the step, at the top right (#336, #2086): "Exclude suggested" is the one primary while nothing is selected
   (a selection has its own primary in the toolbar) and ends the row; the safe ones are outlined and "reset" (asks first) starts it */
/** @param {CurationState} state The step. */
function drawActions(state) {
  const lead = analyzed(state) && state.view === 'active' && !state.grid.selected.size && state.suggestedCount > 0
    ? el('button', { type: 'button', class: 'btn primary', 'data-act': 'exclude-suggested', onclick: once(() => excludeSuggested(state)) }, t('cur.exclude_suggested', { n: num(state.suggestedCount) }))
    : null;
  labelFiftyOne(state);
  /* before the analysis only what works without it is offered (#340) */
  redraw(state.actionsBar,
    analyzed(state) ? el('button', { type: 'button', class: 'btn danger-outline cur-reset', 'data-act': 'reset-analysis', onclick: () => resetAnalysis(state) }, t('cur.reset')) : null,
    analyzed(state) ? state.pullFoBtn : null, state.openFoBtn, analyzed(state) ? analyzeBtn(state, true) : null, lead);   // the step's primary is the last, at the right (#2086)
  keepEven(state.actionsBar);   // one width for the whole row (#2243)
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
/** @param {CurationState} state The step. */
function drawChips(state) {
  const totals = (state.summary && state.summary.totals) || {};
  const counts = (state.summary && state.summary.issues) || {};
  /* one radio group: a single Tab stop (the chosen chip) and the arrow keys move between the chips (#340) */
  const mk = (key, label, n, help) =>
    el('button', {
      type: 'button', role: 'radio', class: `chip-btn${state.issue === key ? ' active' : ''}`, 'aria-checked': state.issue === key ? 'true' : 'false',
      tabindex: state.issue === key ? '0' : '-1', title: help || null, 'data-issue': key, 'data-act': key,
      onclick: () => choose(state, key),
    }, el('span', null, label), el('span', { class: 'count' }, num(n)));
  const flagged = flaggedCount(state);
  /* a filter no image has is left out (#1735), unless it is the one chosen */
  const keys = ISSUES.concat(Object.keys(counts).filter((k) => !ISSUES.includes(k))).filter((k) => !chipIsOff(k, counts[k], state.issue));
  /* the filter of a tile no single chip stands for ("Dark or bright", "Exact copies") gets its own pressed chip (#2249) */
  const tile = state.issue && state.issue !== ANY && !keys.includes(state.issue) ? tileOfIssue(state.summary, state.issue) : null;
  redraw(state.chipsBox,
    mk('', t('cur.all'), totals.active || 0, t('cur.all.help')),
    flagged || state.issue === ANY ? mk(ANY, t('cur.only_issues'), flagged, t('cur.only_issues.help')) : null,
    ...keys.map((k) => mk(k, INFORMATIVE.includes(k) ? t('cur.chip_info', { name: issueName(k) }) : issueName(k), counts[k] || 0, tr(`issue.${k}.help`, ''))),
    tile ? mk(state.issue, t(`cur.tile.${tile.key}`), tile.count, tr(`cur.tile.${tile.key}.help`, '')) : null);
}
/* the result first (#865): a tile per problem with its count and share; it filters the grid like its chip (the label
   check opens its tab), and pressing the chosen one again shows every image */
/** @param {CurationState} state The step. */
function drawTiles(state) {
  state.tilesBox.hidden = !analyzed(state);
  if (state.tilesBox.hidden) return;
  const tiles = issueTiles(state.summary);
  state.tilesBox.style.setProperty('--cur-tiles', String(tiles.length));   // one row, never a lone tile below (#1735)
  redraw(state.tilesBox, ...tiles.map((x) => tileButton(state, x)));
  state.sections.setCount('problems', flaggedCount(state) || null);
}
/**
 * The button of one tile.
 * @param {CurationState} state The step.
 * @param {ReturnType<typeof issueTiles>[number]} x The tile.
 * @returns {HTMLElement} The button.
 */
function tileButton(state, x) {
  const pressed = x.uniqueness ? state.lowOn : !!x.issue && state.issue === x.issue;
  return el('button', {
    type: 'button', class: `cur-tile tone-${x.tone}`, 'aria-pressed': x.tab ? null : String(pressed), 'data-tile': x.key,
    disabled: !tileEnabled(x, pressed),   // a tile without images would only empty the grid (#2249)
    title: tr(`cur.tile.${x.key}.help`, '') || tr(`issue.${x.key}.help`, '') || null,
    onclick: () => {
      if (x.tab) { state.sections.select(x.tab, false, true); return; }
      if (state.view !== 'active') { state.view = 'active'; draw(state); }
      if (x.uniqueness) {  // the "below" filter of the uniqueness, alone
        state.issue = ''; state.lowOn = !pressed; drawChips(state); drawTiles(state); drawGroups(state); drawSide(state); state.grid.reload();
      } else {
        choose(state, pressed ? '' : /** @type {string} */ (x.issue));
      }
      state.sections.select('problems', false, true);
      /** @type {HTMLElement} */ (state.tilesBox.querySelector(`[data-tile="${x.key}"]`)).focus();
    },
  },
  el('span', { class: 'cur-tile-top' }, el('span', { class: 'cur-tile-icon', 'aria-hidden': 'true' }, icon(x.icon, 16)), t(`cur.tile.${x.key}`)),
  el('span', { class: 'cur-tile-value' }, num(x.count), el('small', null, tn('cur.tile_images', x.count))),
  el('span', { class: 'cur-tile-meter', 'aria-hidden': 'true' }, el('span', { style: `width: ${(x.share * 100).toFixed(1)}%` })));
}
/** @param {CurationState} state The step. */
function choose(state, key) {
  state.issue = key; drawChips(state); drawTiles(state); drawGroups(state); drawSide(state); state.grid.reload();
  const chosen = /** @type {HTMLElement|null} */ (state.chipsBox.querySelector(`[data-issue="${key}"]`));
  if (chosen && state.chipsBox.contains(document.activeElement)) chosen.focus();
}
/** The folded Limits panel (#865, curation_limits.js), drawn again only when its data changed. @param {CurationState} state The step. */
function drawLimits(state) {
  const sig = limitsSig(state.summary);
  if (sig === state.limitsSig) return;
  state.limitsSig = sig;
  fill(state.limitsBox, limitsForm({
    summary: state.summary, projectId: state.projectId, open: () => { state.limitsPanel.open = true; },
    saved: async (summary) => { state.summary = summary; await load(state); },
  }));
}
/** The preview of the map beside the problems (#865): the images of the chosen problem stand out on it
 *  (map_side.js). The map itself is drawn in Explore (#1397).
 * @param {CurationState} state The step.
 */
function drawSide(state) {
  const map = exploreOf(state);
  if (!map || !map.mapReady()) {
    fill(state.sideMap, el('p', { class: 'muted cur-side-empty' }, t('cur.side_map_empty')));
    return;
  }
  const problem = state.view !== 'active' ? null : sideMarked(state);
  const view = sideView(map.points(), ALL, map.mapInfo(), problem);
  state.sideCanvas.show(map.points(), view.marked, view.look);
  fill(state.sideMap, state.sideCanvas, el('p', { class: 'cur-side-legend' },
    view.count ? el('span', { class: 'cur-side-mark', 'aria-hidden': 'true' }) : null, view.legend));
}
/**
 * The images of the chosen problem the map preview marks (#865): read from the image list once per problem and
 * summary (#1743), the preview drawn again when they come.
 * @param {CurationState} state The step.
 * @returns {Set<string>} The ids (empty while they are read).
 */
function sideMarked(state) {
  if (!state.issue) return new Set();
  const kept = state.marked;
  if (kept && kept.summary === state.summary && kept.issue === state.issue) return kept.ids;
  const want = { summary: state.summary, issue: state.issue, ids: new Set() };
  state.marked = want;
  const params = new URLSearchParams({ status: 'active', issue: state.issue === ANY ? 'any' : state.issue, ids_only: 'true', limit: '1' });
  api('GET', `/projects/${state.projectId}/images?${params}`).then((answer) => {
    if (state.marked !== want) return;
    want.ids = new Set((answer && answer.ids) || []);
    drawSide(state);
  }, toastError);
  return want.ids;
}
/** Opens the Active or the Excluded tab (the other filters of the step are left). @param {CurationState} state The step. */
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
/** How many images of the project are excluded, as the project says now. @param {CurationState} state The step. @returns {number} The count. */
function excludedCount(state) { return ((state.ctx.project || {}).counts || {}).excluded || 0; }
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
/** @param {CurationState} state The step. */
function drawToolbar(state) {
  const n = state.grid.selected.size;
  if (state.lastSelected !== n > 0) { state.lastSelected = n > 0; drawActions(state); }   // the primary moves to the selection and back
  const buttons = [];
  /* the actions on a selection appear once something is selected (no greyed-out buttons) */
  if (state.view === 'active') {
    buttons.push(
      el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !state.filterTotal, title: t('cur.select_all'), onclick: () => selectAll(state.grid, state.selLine) }, t('cur.select_all_n', { n: num(state.filterTotal) })),
      el('button', { type: 'button', class: 'btn', 'data-act': 'suggested', disabled: !analyzed(state) || state.suggestedCount === 0, 'aria-describedby': analyzed(state) ? null : 'cur-suggested-hint', title: t('cur.select_suggested'), onclick: () => selectSuggested(state.projectId, state.grid, state.selLine) }, state.suggestedCount == null ? t('cur.select_suggested') : t('cur.select_suggested_n', { n: num(state.suggestedCount) })));
    if (n) {
      buttons.push(
        el('button', { type: 'button', class: 'btn', 'data-act': 'clear', onclick: () => state.grid.setSelected([]) }, t('cur.clear')),
        el('button', { type: 'button', class: 'btn primary', 'data-act': 'exclude', onclick: once(() => exclude(state)) }, t('cur.exclude')));
    }
  } else {
    buttons.push(el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !state.filterTotal, onclick: () => selectAll(state.grid, state.selLine) }, t('cur.select_all_n', { n: num(state.filterTotal) })));
    if (n) {
      buttons.push(
        el('button', { type: 'button', class: 'btn', 'data-act': 'clear', onclick: () => state.grid.setSelected([]) }, t('cur.clear')),
        el('button', { type: 'button', class: 'btn primary', 'data-act': 'restore', onclick: once(() => restore(state)) }, t('cur.restore')),
        el('button', { type: 'button', class: 'btn danger-outline', 'data-act': 'delete', onclick: once(() => remove(state)) }, t('cur.delete')));
    }
  }
  const needsAnalysis = state.view === 'active' && !analyzed(state);  // "suggested" comes from the analysis
  const hint = n && !needsAnalysis ? null : el('span', { class: 'muted cur-select-hint', id: needsAnalysis ? 'cur-suggested-hint' : null },
    t(needsAnalysis ? 'cur.suggested_needs_analysis' : state.view === 'active' ? 'cur.select_hint' : 'cur.select_hint_excluded'));
  redraw(state.toolbar, ...buttons, hint);
  keepEven(state.toolbar);
}
/** @param {CurationState} state The step. */
async function after(state) {
  await state.refreshProject();
  await load(state);
  const map = exploreOf(state);
  if (map && map.mounted) map.refresh();   // its grid shows the active images
}
