// @ts-check
/* Step 3, Curation: measure the images, flag the ones that may hurt the dataset, exclude or restore them, and
 * the thresholds of the checks. */
import { HIST_LIMITS, LOW_UNIQUENESS, chipIsOff, contradictoryLimits, issueTiles, keepReason, limitMarkers, markedIds, nextChip } from './curation_tiles.js';
import { borderText, classPairsBlock } from './class_pairs.js';
import { limitField, mountLimitCounts } from './limit_counts.js';
import { similarBandBlock } from './similar_band.js';
import { distributionsBlock } from './distributions.js';
import { imageGrid } from './grid.js';
import { openLightbox } from './lightbox.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../shell/features.js';
import { ISSUES, issueName } from './names.js';
import { mapCanvas } from './map_canvas.js';
import { sideView } from './map_side.js';
import { similarityBlock } from './similarity.js';
import { ALL, NONE, scopeExists, scopeRow } from './cluster_scope.js';
import { changeTask, gridScope, taskPicker } from './map_task.js';
import { clearOnEscape } from './clear_key.js';
import { emptyHint } from './empty_hint.js';
import { scopeLabel, selectAll, selectSuggested, selectionLine, suggestedIds } from './selection_line.js';
import { textSearchBlock } from './text_search.js';
import { labelCheckBlock } from './label_check.js';
import { scopeActions } from './map_actions.js';
import { uniquenessBlock } from './uniqueness.js';
import { videoClipsBlock } from './video_clips.js';
import { api } from '../shell/api.js';
import { confirmDialog, once } from '../shell/dialogs.js';
import { add, el, esc, fill, icon, redraw } from '../shell/dom.js';
import { LOCALE, fmt, nf1, num, t, tn, tr } from '../shell/i18n.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { toast, toastError } from '../shell/toast.js';
import { nextStep } from '../shell/widgets.js';

const ANY = '*'; // the quick filter "only with issues": the server filter issue=any
const GROUPS_PAGE = 8;

/** How long the page may keep growing above the tabs after the step opens, before they are brought into view again. */
const SETTLE_MS = 600;

/**
 * The Curation step: the tiles of the problems, the grid with its filters, the groups of duplicates, the compact map
 * and the limits of the checks.
 * @param {object} page What the project page gives each step (`ctx`, `projectId`, `renderStepper`, `tabsView`, ...).
 * @returns {object} The panel: its `node` (the section of the step), `mounted`, and the functions the page calls
 *   (`mount` when the step opens, `refresh`, `showExcluded`...).
 */
export function curationPanel(page) {
  const fm = { page };

  stage1(fm);
  stage2(fm);
  return fm.panel;
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.jobStarted = fm.page.jobStarted;
  fm.kindActive = fm.page.kindActive;
  fm.projectId = fm.page.projectId;
  fm.refreshProject = fm.page.refreshProject;
  fm.renderStepper = fm.page.renderStepper;
  fm.tabsView = fm.page.tabsView;
  fm.node = el('section', { class: 'panel', id: 'panel-curation', hidden: true, 'aria-labelledby': 'h-curation' });
  fm.panel = { node: fm.node, mounted: false };
  fm.summary = null;
  fm.dists = null;
  fm.issue = '';
  fm.exactOn = false; // the "Exact duplicates" tile was the one pressed: it shares the near-duplicate filter with its neighbour
  fm.similar = null; // {id, name}: the grid shows the images most similar to this one (#613); {pair}: the border of a pair of classes (#969)
  fm.textFilter = null; // the grid shows a text search or the images of one zero-shot class (#624)
  fm.mapKey = ''; // the map and its model: the text search depends on them
  fm.view = 'active';
  fm.firstLoad = true;
  fm.noticeBox = el('div', { class: 'cur-notice' });
  fm.chipsBox = el('div', { class: 'issue-chips', role: 'radiogroup', 'aria-label': t('cur.filter') });
  fm.tilesBox = el('div', { class: 'cur-tiles', role: 'group', 'aria-label': t('cur.tiles'), hidden: true });
  /* where the exact copies are: the grid has no filter of its own for them */
  fm.exactNote = el('p', { class: 'hint', role: 'status', hidden: true }, t('cur.exact_where'));
  fm.groupsBox = el('section', { class: 'cur-groups', 'aria-labelledby': 'h-cur-groups', hidden: true });
  fm.groupsShown = GROUPS_PAGE;
  /* the file names of the images in the groups shown (#1165), read from the images list by id */
  fm.groupNames = new Map();
  fm.limitsBox = el('div', { class: 'cur-limits-box' });
  /* the thresholds, folded beside the problems (#865): the histograms with their limits, then the other limits */
  fm.limitsPanel = el('details', { class: 'cur-limits', id: 'cur-limits', hidden: true },
    el('summary', null, t('cur.limits')), fm.limitsBox);
  fm.sideCanvas = mapCanvas();
  fm.sideMap = el('div', { class: 'cur-side-body' });
  fm.limitsSig = ''; // what the limits form was drawn from: it is drawn again only when that changes, so typing is kept
  fm.suggestedCount = null;
  fm.distBox = el('div', { class: 'dist-box' });
  fm.actionsBar = el('div', { class: 'cur-actions' });
  fm.nextBox = el('div', { class: 'cur-next' }); // the way on to step 4 once the images are measured (#336)
  fm.lastSelected = false; // whether the toolbar had a selection when the actions were drawn
  fm.toolbar = el('div', { class: 'toolbar' });
  fm.tabs = el('div', { class: 'tabs', role: 'group', 'aria-label': t('cur.view') });
  fm.selLine = selectionLine({ scope: () => scopeLabel(fm.taskPicker.name(), fm.scope, fm.mapInfo) }); // above the grid (#1293)
  fm.hint = emptyHint({ onPick: (issue, exact) => choose(fm, issue, exact), scope: () => fm.scope });   // what to do while nothing is selected (#1334)
  fm.scope = ALL; // the cluster of the map the grid shows (#1288), see cluster_scope.js
  fm.task = null; // the task whose map and images are shown (#1293; null: every image), see map_task.js
  fm.mapInfo = { total: 0, clusters: [], noise: 0 };
  fm.scopeActions = scopeActions({ projectId: fm.projectId, task: () => fm.task, onDone: () => after(fm), onCheck: (scope, name) => { setScope(fm, scope); fm.sections.select('labelcheck', false, true); fm.labelCheck.checkScope(scope, name, fm.task); } });
  fm.scopeRow = scopeRow({ id: 'cur-scope', onChange: (scope) => setScope(fm, scope), actions: fm.scopeActions });
  fm.mapScope = scopeRow({ id: 'sim-scope', bar: true, onChange: (scope) => setScope(fm, scope) }); // the same scope, in the bar of the map
  fm.taskPicker = taskPicker({ projectId: fm.projectId, task: () => fm.task, onChange: (task) => changeTask({ projectId: fm.projectId, grid: fm.grid, setTask: (k) => { fm.task = k; fm.taskPicker.draw(); }, reload: () => { fm.sim.load(); return fm.grid.reload(); }, onKept: (n) => fm.selLine.from('task', n) }, task) });
  fm.filterTotal = 0; // the images of the filter now shown
  fm.uniq = uniquenessBlock({ projectId: fm.projectId, onChange: () => { fm.grid.reload(); fm.videoClips.load(); } });
  fm.labelCheck = labelCheckBlock({
    projectId: fm.projectId, onChange: () => load(fm), classification: () => !fm.ctx.project || fm.ctx.project.task === 'classification',
    mapReady: () => (fm.sim && fm.mapRead ? fm.sim.ready() : null), compute: (button) => fm.sim.compute(button),   // the map block is built after this one
  });
  fm.similarBand = similarBandBlock({ projectId: fm.projectId, compute: (button) => fm.sim.compute(button) });
  fm.videoClips = videoClipsBlock({
    projectId: fm.projectId, ctx: fm.ctx, jobStarted: fm.jobStarted, onChange: () => after(fm),
    openImages: (ids, text) => { fm.ctx.panels.images.showIds(ids, null, text); fm.page.showTab('images', true); },
  });
  fm.txt = textSearchBlock({
    ...fm.page,
    onFilter: (q) => {
      fm.textFilter = q;
      if (q) { fm.similar = null; drawSimilar(fm); if (fm.view !== 'active') { fm.view = 'active'; draw(fm); } fm.sections.select('problems'); }
      fm.grid.reload();
    },
  });
  fm.sim = similarityBlock({
    ...fm.page,
    tools: el('div', { class: 'sim-bar' }, fm.taskPicker.node, fm.mapScope.node), task: () => fm.task,
    actions: fm.scopeActions,
    scope: () => fm.scope,
    onScope: (scope) => setScope(fm, scope),
    onView: (scope) => { setScope(fm, scope); fm.sections.select('problems', false, true); },
    onOpen: (image) => openLightbox(fm.projectId, [image], 0),
    onMap: ({ ready, noise, model, total, clusters, drawn }) => {
      fm.uniq.setMap(ready);
      if (`${ready}|${model || ''}` !== fm.mapKey) { fm.mapKey = `${ready}|${model || ''}`; fm.txt.load(); loadPairs(fm); }
      takeMap(fm, { total, clusters, noise, drawn });
      queueMicrotask(() => { drawSide(fm); drawBand(fm); fm.labelCheck.refresh(); });   // the block calls this while it is built, before `sim` exists
    },
  });
  fm.pairs = classPairsBlock({ projectId: fm.projectId, compute: (button) => fm.sim.compute(button), onPair: (pair) => showSimilar(fm, { pair }) });
}

function stage2(fm) {
  fm.grid = imageGrid({
    projectId: fm.projectId,
    selectable: true,
    query: () => (fm.similar && fm.view === 'active'
      ? { status: 'active', ...gridScope(fm.scope, fm.task), ...(fm.similar.pair ? { ids: fm.similar.pair.border } : { similar: fm.similar.id }), emptyText: t('cur.no_match') }
      : fm.textFilter && fm.view === 'active' ? { ...fm.textFilter, ...gridScope(fm.scope, fm.task), emptyText: t('cur.no_match') }
      : { ...fm.uniq.query(), ...gridScope(fm.scope, fm.task), status: fm.view, issue: fm.view === 'active' ? (fm.issue === ANY ? 'any' : fm.issue) : '', emptyText: fm.view === 'excluded' ? t('cur.no_excluded') : t('cur.no_match') }),
    onSelect: (sel) => { fm.selLine.selected(sel.size); fm.hint.draw(fm.summary, sel.size); drawToolbar(fm); },
    onLoad: (total) => { fm.filterTotal = total; fm.scopeRow.shown(total); drawToolbar(fm); },
    onOpen: (items, i, where) => openLightbox(fm.projectId, items, i, { ...where, similar: fm.sim.ready() ? (img) => showSimilar(fm, img) : null, changed: () => after(fm) }),
    targets: () => (fm.ctx.project && fm.ctx.project.task === 'regression' ? fm.ctx.project.classes : null),
    onValue: () => fm.refreshProject(),
  });
  fm.similarBox = el('div', { class: 'similar-line', hidden: true, 'aria-live': 'polite' });
  fm.ctx.curationSelected = () => [...fm.grid.selected];
  clearOnEscape({ node: fm.node, grid: fm.grid, map: fm.sim });   // Esc: the drawing first, then the selection (#1334)
  fm.analyzing = false;
  fm.ctx.watchers.push(() => {
    if (fm.panel.mounted && fm.analyzing !== fm.kindActive('analyze')) { fm.analyzing = !fm.analyzing; drawNotice(fm); }
  });
  fm.chipsBox.addEventListener('keydown', (e) => {
    const keys = [...fm.chipsBox.querySelectorAll('button:not(:disabled)')].map((b) => b.dataset.issue);
    const at = document.activeElement && fm.chipsBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.issue : fm.issue;
    const to = nextChip(keys, at, e.key);
    if (to == null) return;
    e.preventDefault();
    choose(fm, to);
  });
  fm.openFoBtn = fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: once(() => openFiftyOne(fm), () => fm.kindActive('fiftyone')) }, t('cur.open_fo')));
  fm.ctx.watchers.push(() => { fm.openFoBtn.disabled = fm.kindActive('fiftyone'); });
  fm.pullFoBtn = fiftyoneButton(el('button', { type: 'button', class: 'btn', title: t('cur.fo_hint'), onclick: once(() => pullExclusions(fm)) }, t('cur.pull_fo')));
  /* one subject per tab under the tiles (#865): the problems and their images first, the map before the
     uniqueness that needs it */
  fm.sections = fm.tabsView('curation', t('cur.sections'), [
    { id: 'problems', label: t('cur.tab.problems'), nodes: [el('div', { class: 'cur-split' },
      el('div', { class: 'cur-main' }, fm.tabs, fm.similarBox, fm.txt.filterLine, fm.chipsBox, fm.uniq.controls, fm.scopeRow.node, fm.groupsBox, fm.toolbar, fm.hint.node, fm.selLine.node, fm.grid.node),
      el('aside', { class: 'cur-side', 'aria-label': t('cur.side') },
        el('section', { class: 'cur-side-map', 'aria-labelledby': 'h-cur-side-map' },
          el('div', { class: 'cur-side-head' }, el('h3', { id: 'h-cur-side-map' }, t('sim.title')),
            el('button', { type: 'button', class: 'btn small', 'data-act': 'open-map', onclick: () => fm.sections.select('map') }, t('cur.side_map_open'))),
          fm.sideMap),
        fm.limitsPanel))] },
    { id: 'map', label: t('cur.tab.map'), nodes: [fm.sim.node, fm.pairs.node] },
    { id: 'uniqueness', label: t('cur.tab.uniqueness'), nodes: [fm.uniq.node, fm.videoClips.node] },
    { id: 'similar', label: t('cur.tab.similar'), nodes: [fm.similarBand.node] },
    { id: 'labelcheck', label: t('cur.tab.labelcheck'), nodes: [fm.labelCheck.node] },
    { id: 'distribution', label: t('cur.tab.distribution'), nodes: [fm.distBox] },
    { id: 'search', label: t('cur.tab.search'), nodes: [fm.txt.node] },
  ], 'problems');
  add(fm.node,
    el('h2', { id: 'h-curation' }, t('step.curation')),
    fm.noticeBox,
    fm.actionsBar,
    fm.nextBox,
    fm.tilesBox,
    fm.exactNote,
    fm.sections.node);
  /** The Images step sends the person here when every image is excluded. */
  fm.panel.showExcluded = () => showExcluded(fm);
  fm.panel.mount = () => Promise.allSettled([load(fm), fm.taskPicker.load(), loadMap(fm), fm.uniq.load(), fm.labelCheck.load(), fm.videoClips.load(), fm.txt.load(), loadPairs(fm)]); // a skeleton shows meanwhile (#1103)
  fm.panel.refresh = () => { load(fm); fm.taskPicker.load(); loadMap(fm); fm.uniq.load(); fm.labelCheck.load(); fm.videoClips.load(); fm.txt.load(); loadPairs(fm); };
}

/** Leave the text search or zero-shot filter (another filter of the step was chosen). */
function leaveText(fm) { fm.textFilter = null; fm.txt.clear(); }
/** The pairs of classes the map mixes up (#969): classification projects only. */
function loadPairs(fm) {
  if (!fm.pairs) return undefined;   // the map block reports its first state while the step is built
  const classified = !!(fm.ctx.project && fm.ctx.project.task === 'classification');
  fm.pairs.node.hidden = !classified;
  return classified ? fm.pairs.load() : undefined;
}
/** "Show similar" (#613): the grid keeps this image and the ones closest to it on the similarity map; with
 *  `{pair}` it keeps the border images of a pair of classes, the most similar first (#969). */
function showSimilar(fm, img) {
  fm.similar = img.pair ? { pair: img.pair } : { id: img.id, name: img.name };
  leaveText(fm);
  fm.sections.select('problems');
  fm.view = 'active';
  drawSimilar(fm);
  fm.grid.reload();
}
function drawSimilar(fm) {
  fm.similarBox.hidden = !fm.similar;
  fill(fm.similarBox, fm.similar
    ? [el('span', null, fm.similar.pair ? borderText(fm.similar.pair) : t('cur.similar_to', { name: fm.similar.name })),
      el('button', { type: 'button', class: 'btn small', onclick: () => { fm.similar = null; drawSimilar(fm); fm.grid.reload(); } }, t('cur.similar_clear'))]
    : []);
}
function analyzeBtn(fm, recompute) {
  return el('button', { type: 'button', class: `btn${recompute ? '' : ' primary'}`, disabled: fm.kindActive('analyze'), onclick: once(() => analyze(fm, recompute), () => fm.kindActive('analyze')) },
    recompute ? t('cur.reanalyze') : t('cur.analyze'));
}
async function analyze(fm, recompute) {
  try {
    const job = await api('POST', `/projects/${fm.projectId}/curation/analyze`, { json: { recompute: !!recompute } });
    toast(t('cur.started'), 'info', 3000);
    await fm.jobStarted(job);
  } catch (err) {
    toastError(err);
  }
}
async function resetAnalysis(fm) {
  const ok = await confirmDialog({ title: t('cur.reset_title'), text: t('cur.reset_text'), confirmLabel: t('cur.reset') });
  if (!ok) return;
  try {
    await api('DELETE', `/projects/${fm.projectId}/curation`);
    toast(t('cur.reset_done'), 'success', 4000);
    await fm.refreshProject();
    load(fm);
  } catch (err) { toastError(err); }
}
/* the distribution of the annotations (#623): it does not depend on the analysis, a failure only hides it */
async function loadDistributions(fm) {
  try {
    fm.dists = await api('GET', `/projects/${fm.projectId}/curation/distributions`);
  } catch {
    fm.dists = null;
  }
  const block = distributionsBlock(fm.dists);
  fill(fm.distBox, block);
  fm.distBox.hidden = !block;
}
async function load(fm) {
  loadDistributions(fm);
  try {
    fm.summary = await api('GET', `/projects/${fm.projectId}/curation`);
  } catch (err) {
    fm.summary = null;
    if (err.status !== 404) toastError(err);
  }
  if (fm.summary && fm.ctx.project) {
    const ids = new Set();
    Object.values(fm.summary.issue_ids || {}).forEach((l) => l.forEach((x) => ids.add(x)));
              fm.ctx.project.counts = { ...(fm.ctx.project.counts || {}), analyzed: (fm.summary.totals || {}).measured || 0, with_issues: ids.size };
    fm.renderStepper();
  }
  fm.suggestedCount = null;
  fm.summaryRead = true;   // the band of similar images tells loading from empty by this
  if (analyzed(fm)) {
    try { fm.suggestedCount = suggestedIds(await api('GET', `/projects/${fm.projectId}/curation/suggested`)).length; } catch { fm.suggestedCount = null; }
  }
  if (fm.firstLoad && analyzed(fm)) { fm.firstLoad = false; if (flaggedIds(fm)) fm.issue = ANY; }  // problems first
  else if (fm.issue === ANY && !flaggedIds(fm)) fm.issue = '';
  draw(fm);
  fm.grid.reload();
}
/* reads the similarity map; until it is read the band of similar images and the label check show that they are loading */
async function loadMap(fm) {
  try { await fm.sim.load(); } finally {
    fm.mapRead = true;
    drawBand(fm);
    fm.labelCheck.refresh();
  }
}
function analyzed(fm) {
  return fm.summary && ((fm.summary.totals || {}).measured || 0) > 0;
}
/* ids of every image with an issue (the union of the per-issue lists), or null when there is none */
function flaggedIds(fm) {
  const ids = new Set();
  Object.values((fm.summary && fm.summary.issue_ids) || {}).forEach((l) => l.forEach((x) => ids.add(x)));
  return ids.size ? [...ids] : null;
}
function draw(fm) {
  fm.hint.draw(fm.summary, fm.grid.selected.size);
  drawNotice(fm);
  drawActions(fm);
  drawChips(fm);
  drawTiles(fm);
  drawGroups(fm);
  drawBand(fm);
  drawLimits(fm);
  drawTabs(fm);
  drawToolbar(fm);
  drawScopes(fm);
  fm.limitsPanel.hidden = !(analyzed(fm) && fm.summary.thresholds);
  fm.chipsBox.hidden = !analyzed(fm) || fm.view !== 'active';
  drawSide(fm);
}
function drawNotice(fm) {
  if (analyzed(fm)) {
    const totals = fm.summary.totals || {};
    fill(fm.noticeBox, el('p', { class: 'muted' }, tn('cur.measured', totals.active || 0, { measured: num(totals.measured || 0) })));
  } else {
    fill(fm.noticeBox, el('div', { class: 'callout' }, icon('info'),
      el('div', null, el('strong', null, t('cur.not_analyzed')), el('p', { class: 'muted' }, t('cur.intro')), analyzeBtn(fm, false))));
  }
}
/* the actions of the step, at the top (#336): "Exclude suggested" is the one primary while nothing is selected
   (a selection has its own primary in the toolbar), the safe ones are outlined and "reset" (asks first) ends the row */
function drawActions(fm) {
  const lead = analyzed(fm) && fm.view === 'active' && !fm.grid.selected.size && fm.suggestedCount > 0
    ? el('button', { type: 'button', class: 'btn primary', 'data-act': 'exclude-suggested', onclick: once(() => excludeSuggested(fm)) }, t('cur.exclude_suggested', { n: num(fm.suggestedCount) }))
    : null;
  /* before the analysis only what works without it is offered (#340) */
  redraw(fm.actionsBar,
    lead, analyzed(fm) ? analyzeBtn(fm, true) : null, fm.openFoBtn, analyzed(fm) ? fm.pullFoBtn : null,
    analyzed(fm) ? el('button', { type: 'button', class: 'btn danger-outline cur-reset', 'data-act': 'reset-analysis', onclick: () => resetAnalysis(fm) }, t('cur.reset')) : null);
  fill(fm.nextBox, analyzed(fm) ? nextStep(t('step.datasets'), () => fm.page.showTab('datasets', true)) : null);
}
function drawChips(fm) {
  const totals = (fm.summary && fm.summary.totals) || {};
  const counts = (fm.summary && fm.summary.issues) || {};
  /* one radio group: a single Tab stop (the chosen chip) and the arrow keys move between the chips (#340) */
  const mk = (key, label, n, help) =>
    el('button', {
      type: 'button', role: 'radio', class: `chip-btn${fm.issue === key ? ' active' : ''}`, 'aria-checked': fm.issue === key ? 'true' : 'false',
      tabindex: fm.issue === key ? '0' : '-1', title: help || null, 'data-issue': key, 'data-act': key, disabled: chipIsOff(key, n, fm.issue),
      onclick: () => choose(fm, key),
    }, el('span', null, label), el('span', { class: 'count' }, num(n)));
  const flagged = flaggedIds(fm);
  redraw(fm.chipsBox,
    mk('', t('cur.all'), totals.active || 0, t('cur.all.help')),
    flagged ? mk(ANY, t('cur.only_issues'), flagged.length, t('cur.only_issues.help')) : null,
    ...ISSUES.concat(Object.keys(counts).filter((k) => !ISSUES.includes(k))).map((k) => mk(k, issueName(k), counts[k] || 0, tr(`issue.${k}.help`, ''))));
}
/* the result first (#865): a tile per problem with its count and share; it filters the grid like its chip, and
   pressing the chosen one again shows every image */
function drawTiles(fm) {
  fm.tilesBox.hidden = !analyzed(fm);
  if (fm.tilesBox.hidden) return;
  const lowOn = fm.uniq.query().uniqueBelow === LOW_UNIQUENESS;
  fm.exactNote.hidden = !(fm.exactOn && fm.issue === 'near_duplicate');
  redraw(fm.tilesBox, ...issueTiles(fm.summary).map((x) => {
    const parts = [
      el('span', { class: 'cur-tile-top' }, el('span', { class: 'cur-tile-icon', 'aria-hidden': 'true' }, icon(x.icon, 16)), t(`cur.tile.${x.key}`)),
      el('span', { class: 'cur-tile-value' }, num(x.count), el('small', null, tn(x.unit, x.count))),
      el('span', { class: 'cur-tile-meter', 'aria-hidden': 'true' }, el('span', { style: `width: ${(x.share * 100).toFixed(1)}%` })),
    ];
    if (!x.issue && !x.uniqueness) {  // a count without a grid filter: shown, not pressed
      return el('div', { class: `cur-tile is-static tone-${x.tone}`, 'data-tile': x.key, title: t(`cur.tile.${x.key}.help`) }, ...parts);
    }
    const pressed = x.uniqueness ? lowOn : fm.issue === x.issue && (x.key === 'exact_duplicates') === fm.exactOn;
    return el('button', {
      type: 'button', class: `cur-tile tone-${x.tone}`, 'aria-pressed': String(pressed), 'data-tile': x.key,
      title: tr(`cur.tile.${x.key}.help`, '') || tr(`issue.${x.key}.help`, '') || null,
      onclick: () => {
        if (fm.view !== 'active') { fm.view = 'active'; draw(fm); }
        if (x.uniqueness) {  // the "below" filter of the uniqueness, alone
          fm.issue = ''; fm.similar = null; leaveText(fm); drawSimilar(fm); fm.uniq.filterBelow(pressed ? null : LOW_UNIQUENESS); drawChips(fm); drawTiles(fm); drawGroups(fm); drawSide(fm);
        } else {
          choose(fm, pressed ? '' : x.issue, x.key === 'exact_duplicates' && !pressed);
        }
        fm.sections.select('problems');
        fm.tilesBox.querySelector(`[data-tile="${x.key}"]`).focus();
      },
    }, ...parts);
  }));
  fm.sections.setCount('problems', flaggedIds(fm) ? flaggedIds(fm).length : null);
}
/* the duplicate groups to decide (#865): which image of each group stays and why, and "keep this one" for the
   others; shown while the grid shows the near duplicates */
function drawGroups(fm) {
  const groups = (fm.summary && fm.summary.duplicate_groups) || [];
  fm.groupsBox.hidden = !(analyzed(fm) && fm.view === 'active' && fm.issue === 'near_duplicate' && !fm.similar && !fm.textFilter && groups.length);
  if (fm.groupsBox.hidden) { fm.groupsShown = GROUPS_PAGE; return; }
  const shown = groups.slice(0, fm.groupsShown);
  redraw(fm.groupsBox,
    el('div', { class: 'cur-groups-head' },
      el('h3', { id: 'h-cur-groups', tabindex: '-1' }, t('cur.groups')),
      el('span', { class: 'muted' }, tn('cur.groups_count', groups.length))),
    el('ol', { class: 'cur-group-list' }, ...shown.map((g, k) => el('li', { class: 'cur-group', 'data-group': String(k) },
      el('div', { class: 'cur-group-images' }, ...g.images.map((id, i) => groupImage(fm, g, id, i))),
      el('p', { class: 'cur-group-reason' }, icon('check', 14), t('cur.kept_reason', { reason: keepReason(fm.summary, g.reason, LOCALE) }))))),
    groups.length > shown.length
      ? el('button', { type: 'button', class: 'btn small', onclick: () => { fm.groupsShown += GROUPS_PAGE; drawGroups(fm); } }, t('cur.groups_more', { n: num(Math.min(GROUPS_PAGE, groups.length - shown.length)) }))
      : null);
  loadGroupNames(fm, shown);
}
/* the band of similar images (#1324): review only, listed in its own tab; it needs the map's embeddings */
function drawBand(fm) {
  if (!fm.similarBand) return;
  const similar = fm.summary && fm.summary.similar;
  fm.similarBand.set(similar, fm.summaryRead && fm.mapRead ? fm.sim.ready() : null);   // null: still loading (#1358)
  if (fm.sections) fm.sections.setCount('similar', similar && similar.groups ? similar.groups.length : null);
}
/* reads the names the groups shown do not have yet, then draws the groups again with them */
async function loadGroupNames(fm, shown) {
  const missing = [...new Set(shown.flatMap((g) => g.images))].filter((id) => !fm.groupNames.has(id));
  if (!missing.length) return;
  missing.forEach((id) => fm.groupNames.set(id, ''));   // asked once, even if the answer fails
  try {
    const found = await api('GET', `/projects/${fm.projectId}/images?status=all&limit=500&ids=${encodeURIComponent(missing.join(','))}`);
    for (const item of (found && found.items) || []) fm.groupNames.set(item.id, item.name || '');
    drawGroups(fm);
  } catch { /* the groups stay without names */ }
}
function groupImage(fm, group, id, i) {
  const kept = id === group.kept;
  const name = fm.groupNames.get(id) || '';
  const label = name || t('cur.group_image', { n: i + 1 });
  return el('figure', { class: `cur-group-image${kept ? ' is-kept' : ''}`, 'data-image': id },
    el('img', { src: `/api/projects/${fm.projectId}/images/${id}/thumb`, alt: label, loading: 'lazy', width: '120', height: '120' }),
    name ? el('span', { class: 'cur-group-name', title: name }, name) : null,
    kept
      ? el('figcaption', { class: 'cur-kept-badge' }, t('cur.kept'))
      : el('button', { type: 'button', class: 'btn small', 'aria-label': name ? `${t('cur.keep_this')}: ${name}` : t('cur.keep_this_label', { n: i + 1 }), onclick: once(() => keepImage(fm, id)) }, t('cur.keep_this')));
}
async function keepImage(fm, id) {
  try {
    fm.summary = await api('POST', `/projects/${fm.projectId}/curation/keep`, { json: { image: id } });
    toast(t('cur.kept_done'), 'success', 3000);
    draw(fm);
    fm.grid.reload();
    const head = fm.groupsBox.querySelector('h3');   // the button pressed is gone: the focus stays in the groups
    if (head) head.focus();
  } catch (err) { toastError(err); }
}
function choose(fm, key, exact = false) {
  fm.issue = key; fm.exactOn = exact; fm.similar = null; leaveText(fm); drawSimilar(fm); drawChips(fm); drawTiles(fm); drawGroups(fm); drawSide(fm); fm.grid.reload();
  const chosen = fm.chipsBox.querySelector(`[data-issue="${key}"]`);
  if (chosen && fm.chipsBox.contains(document.activeElement)) chosen.focus();
}
/** One histogram: the bars, the lines of the limits that belong to the metric, and the axis. */
function histogram(metric, data, thresholds) {
  const counts = data.counts;
  const edges = data.edges || [];
  const max = Math.max(1, ...counts);
  const w = 200;
  const hgt = 60;
  const bw = w / counts.length;
  const bars = counts.map((c, i) => {
    const bh = Math.round((c / max) * (hgt - 4));
    return `<rect x="${(i * bw + 0.5).toFixed(1)}" y="${hgt - bh}" width="${(bw - 1).toFixed(1)}" height="${bh}" rx="1"></rect>`;
  }).join('');
  const lines = limitMarkers(metric, edges, thresholds).map((m) => {
    const x = (m.at * w).toFixed(1);
    return `<line class="hist-limit" x1="${x}" x2="${x}" y1="0" y2="${hgt}" vector-effect="non-scaling-stroke"></line>`;
  }).join('');
  const lo = edges.length ? edges[0] : null;
  const hi = edges.length ? edges[edges.length - 1] : null;
  const fmt = (x) => (x == null ? '' : nf1.format(x));
  const name = tr(`metric.${metric}`, metric);
  const label = `${name}: ${fmt(lo)} – ${fmt(hi)}; ${tn('cur.hist_count', max)}`;
  return el('figure', { class: 'hist' },
    el('figcaption', null, el('strong', null, name), el('span', { class: 'muted' }, tn('cur.hist_count', max))),
    el('div', { html: `<svg viewBox="0 0 ${w} ${hgt}" width="100%" role="img" aria-label="${esc(label)}" preserveAspectRatio="none">${bars}${lines}</svg>` }),
    el('div', { class: 'hist-axis', 'aria-hidden': 'true' }, el('span', null, fmt(lo)), el('span', null, lo != null ? fmt((lo + hi) / 2) : ''), el('span', null, fmt(hi))));
}
/** The histograms, each with the limits of its metric under it (a line on the chart marks them), then the other
 *  limits, and one Apply button (#340), all in the folded Thresholds panel (#865). Drawn again only when the data
 *  changed. */
function drawLimits(fm) {
  const h = (fm.summary && fm.summary.histograms) || {};
  const th = (fm.summary && fm.summary.thresholds) || {};
  const shown = Object.keys(HIST_LIMITS).filter((m) => h[m] && (h[m].counts || []).length);
  const sig = JSON.stringify([h, th]);
  if (sig === fm.limitsSig) return;
  fm.limitsSig = sig;
  if (!shown.length && !Object.keys(th).length) { fill(fm.limitsBox); return; }
  const inFigures = new Set(shown.flatMap((m) => HIST_LIMITS[m]));
  const figure = (m) => {
    const node = histogram(m, h[m], th);
    HIST_LIMITS[m].filter((k) => k in th).forEach((k) => node.appendChild(limitField(k, th[k])));
    return node;
  };
  const others = Object.entries(th).filter(([k]) => !inFigures.has(k));
  const formError = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const apply = el('button', { type: 'submit', class: 'btn', disabled: true }, t('cur.thresholds_apply'));
  const form = el('form', { class: 'th-form', novalidate: true },
    el('div', { class: 'hists' }, ...shown.map(figure)),
    shown.length ? el('p', { class: 'muted hist-legend' }, t('cur.hist_legend')) : null,
    others.length ? el('div', { class: 'th-grid' }, ...others.map(([k, v]) => limitField(k, v))) : null, formError,
    el('div', { class: 'form-actions' }, apply, el('span', { class: 'muted' }, t('cur.thresholds_help'))));
  form.addEventListener('input', () => { apply.disabled = false; });
  mountLimitCounts(form, fm.projectId);
  const fail = (message) => { formError.textContent = message; formError.hidden = false; };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    formError.hidden = true;
    const body = {};
    for (const input of form.querySelectorAll('input')) {
      input.removeAttribute('aria-invalid');
      const value = input.value.trim();
      if (value === '' || !Number.isFinite(Number(value))) {  /* Number('') is 0: an emptied field must not become a threshold */
        input.setAttribute('aria-invalid', 'true');
        fm.limitsPanel.open = true;
        input.focus();
        fail(t('cur.threshold_number', { name: tr(`threshold.${input.name}`, input.name) }));
        return;
      }
      body[input.name] = Number(value);
    }
    const pair = contradictoryLimits(body);
    if (pair) {
      const [low, high] = pair;
      form.querySelector(`[name="${low}"]`).setAttribute('aria-invalid', 'true');
      form.querySelector(`[name="${high}"]`).setAttribute('aria-invalid', 'true');
      fm.limitsPanel.open = true;
      form.querySelector(`[name="${low}"]`).focus();
      fail(t('cur.threshold_order', { low: tr(`threshold.${low}`, low), high: tr(`threshold.${high}`, high) }));
      return;
    }
    try {
      fm.summary = await api('PUT', `/projects/${fm.projectId}/curation/thresholds`, { json: body });
      toast(t('cur.thresholds_saved'), 'success', 3000);
      await load(fm);
    } catch (err) {
      fail(err.message);  /* the server explains a refused value (out of range) next to the fields */
    }
  });
  fill(fm.limitsBox, form);
}
/** The compact similarity map beside the problems (#865): the images of the chosen problem and the drawn group of the
 *  scope stand out on it (map_side.js). */
function drawSide(fm) {
  if (!fm.sim.ready()) {
    fill(fm.sideMap, el('p', { class: 'muted cur-side-empty' }, t('cur.side_map_empty')));
    return;
  }
  const problem = fm.similar || fm.textFilter || fm.view !== 'active' ? null : markedIds(fm.summary, fm.issue);
  const view = sideView(fm.sim.points(), fm.scope, fm.mapInfo, problem);
  fm.sideCanvas.show(fm.sim.points(), view.marked, view.look);
  fill(fm.sideMap, fm.sideCanvas, el('p', { class: 'cur-side-legend' },
    view.count ? el('span', { class: 'cur-side-mark', 'aria-hidden': 'true' }) : null, view.legend));
}
/** Keeps the sizes of a new map; a scope it no longer has goes back to every image (a cluster with a toast). */
function takeMap(fm, info) {
  fm.mapInfo = info;
  if (!scopeExists(fm.scope, info)) {
    if (fm.scope !== NONE) toast(t('scope.gone'), 'info', 5000);
    fm.scope = ALL;
    if (fm.grid) fm.grid.reload();   // the block reports its first map while the step is built, before the grid
  }
  drawScopes(fm);
}
/** Draws the scope in both of its places: the line above the grid and the bar of the map. */
function drawScopes(fm) {
  fm.scopeRow.draw(fm.mapInfo, fm.scope);
  fm.mapScope.draw(fm.mapInfo, fm.scope);
  if (fm.sim) { fm.sim.refresh(); drawSide(fm); if (fm.grid) fm.hint.draw(fm.summary, fm.grid.selected.size); }   // the block reports its first map while the step is built
}
/** Shows the images of one scope of the map (#1288). */
function setScope(fm, scope) {
  fm.scope = scope;
  drawScopes(fm);
  fm.grid.reload();
}
/** Opens the Active or the Excluded tab (the other filters of the step are left). */
function openView(fm, v) {
  fm.view = v;
  fm.similar = null;
  leaveText(fm);
  drawSimilar(fm);
  draw(fm);
  fm.grid.reload();
}
/** Opens the Excluded tab and brings it into view: the images excluded can be restored there. */
function showExcluded(fm) {
  fm.sections.select('problems');
  openView(fm, 'excluded');
  const bring = () => fm.tabs.scrollIntoView({ block: 'start' });
  bring();
  setTimeout(() => { if (fm.view === 'excluded') bring(); }, SETTLE_MS);   // the blocks above the tabs grow as they load
}
/** The toast after excluding images, with the way to the Excluded tab. */
function excludedToast(fm, n) {
  toast(el('span', null, tn('cur.excluded_n', n), ' ',
    el('button', { type: 'button', class: 'btn small', 'data-act': 'view-excluded', onclick: () => showExcluded(fm) }, t('cur.view_excluded'))), 'success', 8000);
}
function drawTabs(fm) {
  const excluded = ((fm.ctx.project || {}).counts || {}).excluded || 0;
  redraw(fm.tabs,
    ...['active', 'excluded'].map((v) =>
      el('button', {
        type: 'button', class: `tab${fm.view === v ? ' active' : ''}`, 'aria-pressed': fm.view === v ? 'true' : 'false', 'data-view': v, 'data-act': v,
        onclick: () => openView(fm, v),
      }, v === 'active' ? t('cur.tab_active') : `${t('cur.tab_excluded')} (${num(excluded)})`)));
}
function drawToolbar(fm) {
  const n = fm.grid.selected.size;
  if (fm.lastSelected !== n > 0) { fm.lastSelected = n > 0; drawActions(fm); }   // the primary moves to the selection and back
  const buttons = [];
  /* the actions on a selection appear once something is selected (no greyed-out buttons) */
  if (fm.view === 'active') {
    buttons.push(
      el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !fm.filterTotal, title: t('cur.select_all'), onclick: () => selectAll(fm.grid, fm.selLine) }, t('cur.select_all_n', { n: num(fm.filterTotal) })),
      el('button', { type: 'button', class: 'btn', 'data-act': 'suggested', disabled: !analyzed(fm) || fm.suggestedCount === 0, 'aria-describedby': analyzed(fm) ? null : 'cur-suggested-hint', title: t('cur.select_suggested'), onclick: () => selectSuggested(fm.projectId, fm.grid, fm.selLine) }, fm.suggestedCount == null ? t('cur.select_suggested') : t('cur.select_suggested_n', { n: num(fm.suggestedCount) })));
    if (n) {
      buttons.push(
        el('button', { type: 'button', class: 'btn', 'data-act': 'clear', onclick: () => fm.grid.setSelected([]) }, t('cur.clear')),
        el('button', { type: 'button', class: 'btn primary', 'data-act': 'exclude', onclick: once(() => exclude(fm)) }, t('cur.exclude')));
    }
  } else {
    buttons.push(el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !fm.filterTotal, onclick: () => selectAll(fm.grid, fm.selLine) }, t('cur.select_all_n', { n: num(fm.filterTotal) })));
    if (n) {
      buttons.push(
        el('button', { type: 'button', class: 'btn', 'data-act': 'clear', onclick: () => fm.grid.setSelected([]) }, t('cur.clear')),
        el('button', { type: 'button', class: 'btn primary', 'data-act': 'restore', onclick: once(() => restore(fm)) }, t('cur.restore')),
        el('button', { type: 'button', class: 'btn danger-outline', 'data-act': 'delete', onclick: once(() => remove(fm)) }, t('cur.delete')));
    }
  }
  const needsAnalysis = fm.view === 'active' && !analyzed(fm);  // "suggested" comes from the analysis
  const hint = n && !needsAnalysis ? null : el('span', { class: 'muted cur-select-hint', id: needsAnalysis ? 'cur-suggested-hint' : null },
    t(needsAnalysis ? 'cur.suggested_needs_analysis' : fm.view === 'active' ? 'cur.select_hint' : 'cur.select_hint_excluded'));
  redraw(fm.toolbar, ...buttons, hint);
}
async function after(fm) { await fm.refreshProject(); await load(fm); }
/** Excludes every image the analysis suggests (#336): the same as "Select suggested" then "Exclude selected". */
async function excludeSuggested(fm) {
  try {
    const ids = suggestedIds(await api('GET', `/projects/${fm.projectId}/curation/suggested`));
    if (!ids.length) { toast(t('cur.suggested_none'), 'info', 4000); return; }
    const r = await api('POST', `/projects/${fm.projectId}/images/exclude`, { json: { ids, reason: 'suggested' } });
    excludedToast(fm, (r && r.changed) ?? ids.length);
    await after(fm);
  } catch (err) { toastError(err); }
}
async function exclude(fm) {
  const ids = [...fm.grid.selected];
  try {
    const r = await api('POST', `/projects/${fm.projectId}/images/exclude`, { json: { ids, reason: fm.issue || 'manual' } });
    excludedToast(fm, (r && r.changed) ?? ids.length);
    await after(fm);
  } catch (err) { toastError(err); }
}
async function restore(fm) {
  const ids = [...fm.grid.selected];
  try {
    const r = await api('POST', `/projects/${fm.projectId}/images/restore`, { json: { ids } });
    toast(tn('cur.restored_n', (r && r.changed) ?? ids.length), 'success', 5000);
    await after(fm);
  } catch (err) { toastError(err); }
}
async function remove(fm) {
  const ids = [...fm.grid.selected];
  const ok = await confirmDialog({
    title: t('cur.delete_title'), text: tn('cur.delete_text', ids.length), confirmLabel: t('cur.delete_confirm'),
  });
  if (!ok) return;
  try {
    const r = await api('POST', `/projects/${fm.projectId}/images/delete`, { json: { ids, confirm: true } });
    toast(tn('cur.deleted_n', (r && r.deleted) ?? ids.length), 'success', 5000);
    await after(fm);
  } catch (err) { toastError(err); }
}
async function openFiftyOne(fm) {
  if (sayFiftyoneMissing()) return;   // #658: the toast says how to add it
  const view_ = fm.issue ? `curation - ${fm.issue}` : 'curation - quality issues';
  const tab = reserveTab(t('cur.fo_waiting'));
  try {
    const job = await api('POST', `/projects/${fm.projectId}/fiftyone`, { json: { view: view_ } });
    if (job && job.id) fm.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    await fm.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
async function pullExclusions(fm) {
  try {
    if (sayFiftyoneMissing()) return;
    const r = await api('POST', `/projects/${fm.projectId}/fiftyone/pull-exclusions`);
    toast(tn('cur.pulled_n', (r && r.excluded) || 0), 'success', 5000);
    await after(fm);
  } catch (err) { toastError(err); }
}
