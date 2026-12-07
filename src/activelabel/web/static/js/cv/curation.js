// @ts-check
/* Step 3, Curation: measure the images, flag the ones that may hurt the dataset, exclude or restore them, and
 * the thresholds of the checks. */
import { distributionsBlock } from './distributions.js';
import { imageGrid, openLightbox } from './grid.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../shell/features.js';
import { ISSUES, issueName } from './names.js';
import { NO_GROUP, mapCanvas, markedPoints, similarityBlock } from './similarity.js';
import { textSearchBlock } from './text_search.js';
import { uniquenessBlock } from './uniqueness.js';
import { videoClipsBlock } from './video_clips.js';
import { api } from '../shell/api.js';
import { confirmDialog, menuButton, once } from '../shell/dialogs.js';
import { add, el, esc, fill, icon, redraw } from '../shell/dom.js';
import { LOCALE, fmt, nf1, num, t, tn, tr } from '../shell/i18n.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { toast, toastError } from '../shell/toast.js';
import { nextStep } from '../shell/widgets.js';

/** Pairs of limits where the first must not be above the second (the server refuses them too, #340). */
const ORDERED = [['dark', 'bright'], ['blur_floor', 'blur_ceiling']];

/** The first pair of limits that contradict each other (`[low, high]` names), or null. */
export const contradictoryLimits = (values) => ORDERED.find(([low, high]) => values[low] > values[high]) || null;

/** A filter chip is off when no image has the issue (the chip "all" and the filter now chosen stay on). */
export const chipIsOff = (key, count, current) => key !== '' && key !== current && !(count > 0);

/** The limits shown under each histogram (#340); the others (size, aspect, duplicates) stay in "Other limits". */
export const HIST_LIMITS = {
  brightness: ['dark', 'bright'],
  contrast: ['low_contrast'],
  sharpness: ['blur_floor', 'blur_ceiling', 'blur_relative'],
};
/** The limits that are a value of the measured metric itself, so they are drawn as a line on the chart
 *  (`blur_relative` is a fraction of the project's typical sharpness: no line). */
/** How long the page may keep growing above the tabs after the step opens, before they are brought into view again. */
const SETTLE_MS = 600;
const LINED = ['dark', 'bright', 'low_contrast', 'blur_floor', 'blur_ceiling'];

/** The vertical lines of a histogram: each limit of the metric that falls inside the range of the chart, as
 *  `{ key, at }` with `at` from 0 (left edge) to 1 (right edge). */
export function limitMarkers(metric, edges, thresholds) {
  const lo = edges && edges.length ? edges[0] : null;
  const hi = edges && edges.length ? edges[edges.length - 1] : null;
  if (lo == null || !(hi > lo)) return [];
  return (HIST_LIMITS[metric] || []).filter((k) => LINED.includes(k) && typeof (thresholds || {})[k] === 'number'
    && thresholds[k] >= lo && thresholds[k] <= hi).map((k) => ({ key: k, at: (thresholds[k] - lo) / (hi - lo) }));
}

/** The filter to go to when an arrow key is pressed on the chip `current` (the chips are one radio group):
 *  `keys` are the chips that can be chosen, in order; the arrows wrap around. Null for any other key. */
export function nextChip(keys, current, key) {
  if (!keys.length) return null;
  const i = keys.indexOf(current);
  if (key === 'Home') return keys[0];
  if (key === 'End') return keys[keys.length - 1];
  if (key === 'ArrowRight' || key === 'ArrowDown') return keys[(i + 1) % keys.length];
  if (key === 'ArrowLeft' || key === 'ArrowUp') return keys[(i < 0 ? 0 : i - 1 + keys.length) % keys.length];
  return null;
}

/** Uniqueness below which an image counts as low uniqueness (the server's `LOW_UNIQUENESS`, the tile's filter). */
export const LOW_UNIQUENESS = 0.3;

/**
 * The problems the tiles at the top count (#865), with their icon, tone and the grid filter they turn on: `issue`
 * is the server filter (several flags separated by commas), `uniqueness` the "below" filter of the uniqueness,
 * neither for a count the grid cannot filter by (the label check).
 */
export const TILES = [
  { key: 'exact_duplicates', icon: 'copy', tone: 'danger', issue: 'near_duplicate', unit: 'cur.tile_copies' },
  { key: 'near_duplicate', icon: 'images', tone: 'warning', issue: 'near_duplicate' },
  { key: 'blurry', icon: 'warning', tone: 'warning', issue: 'blurry' },
  { key: 'dark_bright', icon: 'moon', tone: 'warning', issue: 'dark,bright' },
  { key: 'suspicious_annotations', icon: 'error', tone: 'danger' },
  { key: 'low_uniqueness', icon: 'chart', tone: 'accent', uniqueness: true },
];

/**
 * The tiles of an analysis: each problem with its count and its share of the active images (0..1). A count the
 * server sends as null (no label check run, no uniqueness computed) leaves its tile out.
 *
 * @param {object|null} summary The curation summary (`issues`, `counts`, `totals.active`).
 * @returns {{key: string, icon: string, tone: string, issue: string|null, uniqueness: boolean, unit: string, count: number, share: number}[]}
 *   One per tile shown, in order.
 */
export function issueTiles(summary) {
  const flags = (summary && summary.issues) || {};
  const counts = (summary && summary.counts) || {};
  const active = (summary && summary.totals && summary.totals.active) || 0;
  const countOf = {
    exact_duplicates: counts.exact_duplicates || 0,
    near_duplicate: flags.near_duplicate || 0,
    blurry: flags.blurry || 0,
    dark_bright: (flags.dark || 0) + (flags.bright || 0),
    suspicious_annotations: counts.suspicious_annotations,
    low_uniqueness: counts.low_uniqueness,
  };
  return TILES.filter((x) => countOf[x.key] != null).map((x) => ({
    key: x.key, icon: x.icon, tone: x.tone, issue: x.issue || null, uniqueness: !!x.uniqueness,
    unit: x.unit || 'cur.tile_images', count: countOf[x.key], share: active ? Math.min(1, countOf[x.key] / active) : 0,
  }));
}

/**
 * The text of why the image of a duplicate group is kept, in the language of the page.
 *
 * @param {object|null} summary The curation summary (`keep_reasons`: `{code: {pt, en}}`).
 * @param {string} code The reason of the group.
 * @param {string} locale The language of the page (`pt-BR`, `en`...).
 * @returns {string} The text, or the code when the server sent none for it.
 */
export function keepReason(summary, code, locale) {
  const texts = ((summary && summary.keep_reasons) || {})[code] || {};
  return texts[String(locale).slice(0, 2)] || texts.en || code;
}

/**
 * The images the compact map marks (#865): those of the problem chosen in the step.
 *
 * @param {object|null} summary The curation summary (`issue_ids`: `{code: [ids]}`).
 * @param {string} issue The chosen filter: '' for none, '*' for any problem, else one code or several joined by commas.
 * @returns {Set<string>} The ids to mark.
 */
export function markedIds(summary, issue) {
  const lists = (summary && summary.issue_ids) || {};
  const codes = issue === '*' ? Object.keys(lists) : issue ? issue.split(',') : [];
  return new Set(codes.flatMap((code) => lists[code] || []));
}

export function curationPanel(page) {
  const { ctx, jobStarted, kindActive, projectId, refreshProject, renderStepper, tabsView } = page;
  const node = el('section', { class: 'panel', id: 'panel-curation', hidden: true, 'aria-labelledby': 'h-curation' });
  const panel = { node, mounted: false };
  let summary = null;
  let dists = null;
  let issue = '';
  let exactOn = false;  // the "Exact duplicates" tile was the one pressed: it shares the near-duplicate filter with its neighbour
  let similar = null;  // {id, name}: the grid shows the images most similar to this one (#613)
  let textFilter = null;  // the grid shows a text search or the images of one zero-shot class (#624)
  let mapKey = '';  // the map and its model: the text search depends on them
  let view = 'active';
  let firstLoad = true;
  const ANY = '*';  // the quick filter "only with issues": the server filter issue=any
  const noticeBox = el('div', { class: 'cur-notice' });
  const chipsBox = el('div', { class: 'issue-chips', role: 'radiogroup', 'aria-label': t('cur.filter') });
  const tilesBox = el('div', { class: 'cur-tiles', role: 'group', 'aria-label': t('cur.tiles'), hidden: true });
  /* where the exact copies are: the grid has no filter of its own for them */
  const exactNote = el('p', { class: 'hint', role: 'status', hidden: true }, t('cur.exact_where'));
  const groupsBox = el('section', { class: 'cur-groups', 'aria-labelledby': 'h-cur-groups', hidden: true });
  const GROUPS_PAGE = 8;
  let groupsShown = GROUPS_PAGE;
  /* the file names of the images in the groups shown (#1165), read from the images list by id */
  const groupNames = new Map();
  const limitsBox = el('div', { class: 'cur-limits-box' });
  /* the thresholds, folded beside the problems (#865): the histograms with their limits, then the other limits */
  const limitsPanel = el('details', { class: 'cur-limits', id: 'cur-limits', hidden: true },
    el('summary', null, t('cur.limits')), limitsBox);
  const sideCanvas = mapCanvas();
  const sideMap = el('div', { class: 'cur-side-body' });
  let limitsSig = '';  // what the limits form was drawn from: it is drawn again only when that changes, so typing is kept
  let suggestedCount = null;
  const distBox = el('div', { class: 'dist-box' });
  const actionsBar = el('div', { class: 'cur-actions' });
  const nextBox = el('div', { class: 'cur-next' });   // the way on to step 4 once the images are measured (#336)
  let lastSelected = false;   // whether the toolbar had a selection when the actions were drawn
  const toolbar = el('div', { class: 'toolbar' });
  const tabs = el('div', { class: 'tabs', role: 'group', 'aria-label': t('cur.view') });
  const countText = el('span', { class: 'muted', 'aria-live': 'polite' });
  const mapBox = el('div', { class: 'cur-map-filter' });  // the filter of the images the map left without a group (#667)
  let noGroup = false;
  let filterTotal = 0;  // the images of the filter now shown
  let noise = 0;
  const uniq = uniquenessBlock({ projectId, onChange: () => { grid.reload(); videoClips.load(); } });
  const videoClips = videoClipsBlock({
    projectId, ctx, jobStarted, onChange: () => after(),
    openImages: (ids, text) => { ctx.panels.images.showIds(ids, null, text); page.showTab('images', true); },
  });
  const txt = textSearchBlock({
    ...page,
    onFilter: (q) => {
      textFilter = q;
      if (q) { similar = null; drawSimilar(); if (view !== 'active') { view = 'active'; draw(); } sections.select('problems'); }
      grid.reload();
    },
  });
  /** Leave the text search or zero-shot filter (another filter of the step was chosen). */
  const leaveText = () => { textFilter = null; txt.clear(); };

  const sim = similarityBlock({
    ...page,
    onMap: ({ ready, noise: n, model }) => {
      uniq.setMap(ready);
      if (`${ready}|${model || ''}` !== mapKey) { mapKey = `${ready}|${model || ''}`; txt.load(); }
      if (n !== noise) { noise = n; if (!noise && noGroup) { noGroup = false; grid.reload(); } drawNoGroup(); }
      queueMicrotask(drawSide);   // the block calls this while it is built, before `sim` exists
    },
  });

  const grid = imageGrid({
    projectId,
    selectable: true,
    query: () => (similar && view === 'active'
      ? { status: 'active', similar: similar.id, emptyText: t('cur.no_match') }
      : textFilter && view === 'active' ? { ...textFilter, emptyText: t('cur.no_match') }
      : { ...uniq.query(), group: noGroup ? NO_GROUP : null, status: view, issue: view === 'active' ? (issue === ANY ? 'any' : issue) : '', emptyText: view === 'excluded' ? t('cur.no_excluded') : t('cur.no_match') }),
    onSelect: (sel) => { countText.textContent = sel.size ? tn('cur.selected', sel.size) : ''; drawToolbar(); },
    onLoad: (total) => { filterTotal = total; drawToolbar(); },
    onOpen: (items, i, where) => openLightbox(projectId, items, i, { ...where, similar: sim.ready() ? showSimilar : null, changed: () => after() }),
    targets: () => (ctx.project && ctx.project.task === 'regression' ? ctx.project.classes : null),
    onValue: () => refreshProject(),
  });
  const similarBox = el('div', { class: 'similar-line', hidden: true, 'aria-live': 'polite' });

  /** "Show similar" (#613): the grid keeps this image and the ones closest to it on the similarity map. */
  function showSimilar(img) {
    similar = { id: img.id, name: img.name };
    leaveText();
    sections.select('problems');
    view = 'active';
    drawSimilar();
    grid.reload();
  }
  function drawSimilar() {
    similarBox.hidden = !similar;
    fill(similarBox, similar
      ? [el('span', null, t('cur.similar_to', { name: similar.name })),
        el('button', { type: 'button', class: 'btn small', onclick: () => { similar = null; drawSimilar(); grid.reload(); } }, t('cur.similar_clear'))]
      : []);
  }

  ctx.curationSelected = () => [...grid.selected];

  const analyzeBtn = (recompute) =>
    el('button', { type: 'button', class: `btn${recompute ? '' : ' primary'}`, disabled: kindActive('analyze'), onclick: once(() => analyze(recompute), () => kindActive('analyze')) },
      recompute ? t('cur.reanalyze') : t('cur.analyze'));
  let analyzing = false;
  ctx.watchers.push(() => {
    if (panel.mounted && analyzing !== kindActive('analyze')) { analyzing = !analyzing; drawNotice(); }
  });

  async function analyze(recompute) {
    try {
      const job = await api('POST', `/projects/${projectId}/curation/analyze`, { json: { recompute: !!recompute } });
      toast(t('cur.started'), 'info', 3000);
      await jobStarted(job);
    } catch (err) {
      toastError(err);
    }
  }

  async function resetAnalysis() {
    const ok = await confirmDialog({ title: t('cur.reset_title'), text: t('cur.reset_text'), confirmLabel: t('cur.reset') });
    if (!ok) return;
    try {
      await api('DELETE', `/projects/${projectId}/curation`);
      toast(t('cur.reset_done'), 'success', 4000);
      await refreshProject();
      load();
    } catch (err) { toastError(err); }
  }

  /* the distribution of the annotations (#623): it does not depend on the analysis, a failure only hides it */
  async function loadDistributions() {
    try {
      dists = await api('GET', `/projects/${projectId}/curation/distributions`);
    } catch {
      dists = null;
    }
    const block = distributionsBlock(dists);
    fill(distBox, block);
    distBox.hidden = !block;
  }

  async function load() {
    loadDistributions();
    try {
      summary = await api('GET', `/projects/${projectId}/curation`);
    } catch (err) {
      summary = null;
      if (err.status !== 404) toastError(err);
    }
    if (summary && ctx.project) {
      const ids = new Set();
      Object.values(summary.issue_ids || {}).forEach((l) => l.forEach((x) => ids.add(x)));
                ctx.project.counts = { ...(ctx.project.counts || {}), analyzed: (summary.totals || {}).measured || 0, with_issues: ids.size };
      renderStepper();
    }
    suggestedCount = null;
    if (analyzed()) {
      try { suggestedCount = suggestedIds(await api('GET', `/projects/${projectId}/curation/suggested`)).length; } catch { suggestedCount = null; }
    }
    if (firstLoad && analyzed()) { firstLoad = false; if (flaggedIds()) issue = ANY; }  // problems first
    else if (issue === ANY && !flaggedIds()) issue = '';
    draw();
    grid.reload();
  }

  const analyzed = () => summary && ((summary.totals || {}).measured || 0) > 0;
  /* ids of every image with an issue (the union of the per-issue lists), or null when there is none */
  function flaggedIds() {
    const ids = new Set();
    Object.values((summary && summary.issue_ids) || {}).forEach((l) => l.forEach((x) => ids.add(x)));
    return ids.size ? [...ids] : null;
  }

  function draw() {
    drawNotice();
    drawActions();
    drawChips();
    drawTiles();
    drawGroups();
    drawLimits();
    drawTabs();
    drawToolbar();
    drawNoGroup();
    limitsPanel.hidden = !(analyzed() && summary.thresholds);
    chipsBox.hidden = !analyzed() || view !== 'active';
    drawSide();
  }

  function drawNotice() {
    if (analyzed()) {
      const totals = summary.totals || {};
      fill(noticeBox, el('p', { class: 'muted' }, tn('cur.measured', totals.active || 0, { measured: num(totals.measured || 0) })));
    } else {
      fill(noticeBox, el('div', { class: 'callout' }, icon('info'),
        el('div', null, el('strong', null, t('cur.not_analyzed')), el('p', { class: 'muted' }, t('cur.intro')), analyzeBtn(false))));
    }
  }

  /* the actions of the step, at the top (#336): "Exclude suggested" is the one primary while nothing is selected
     (a selection has its own primary in the toolbar), the safe ones are outlined and "reset" waits in the "…" menu */
  function drawActions() {
    const lead = analyzed() && view === 'active' && !grid.selected.size && suggestedCount > 0
      ? el('button', { type: 'button', class: 'btn primary', 'data-act': 'exclude-suggested', onclick: once(excludeSuggested) }, t('cur.exclude_suggested', { n: num(suggestedCount) }))
      : null;
    /* before the analysis only what works without it is offered (#340) */
    redraw(actionsBar,
      lead, analyzed() ? analyzeBtn(true) : null, openFoBtn, analyzed() ? pullFoBtn : null,
      analyzed() ? menuButton('more', t('cur.more'), () => [{ label: t('cur.reset'), onclick: resetAnalysis }], 'cur-reset') : null);
    fill(nextBox, analyzed() ? nextStep(t('step.datasets'), () => page.showTab('datasets', true)) : null);
  }

  function drawChips() {
    const totals = (summary && summary.totals) || {};
    const counts = (summary && summary.issues) || {};
    /* one radio group: a single Tab stop (the chosen chip) and the arrow keys move between the chips (#340) */
    const mk = (key, label, n, help) =>
      el('button', {
        type: 'button', role: 'radio', class: `chip-btn${issue === key ? ' active' : ''}`, 'aria-checked': issue === key ? 'true' : 'false',
        tabindex: issue === key ? '0' : '-1', title: help || null, 'data-issue': key, 'data-act': key, disabled: chipIsOff(key, n, issue),
        onclick: () => choose(key),
      }, el('span', null, label), el('span', { class: 'count' }, num(n)));
    const flagged = flaggedIds();
    redraw(chipsBox,
      mk('', t('cur.all'), totals.active || 0, t('cur.all.help')),
      flagged ? mk(ANY, t('cur.only_issues'), flagged.length, t('cur.only_issues.help')) : null,
      ...ISSUES.concat(Object.keys(counts).filter((k) => !ISSUES.includes(k))).map((k) => mk(k, issueName(k), counts[k] || 0, tr(`issue.${k}.help`, ''))));
  }

  /* the result first (#865): a tile per problem with its count and share; it filters the grid like its chip, and
     pressing the chosen one again shows every image */
  function drawTiles() {
    tilesBox.hidden = !analyzed();
    if (tilesBox.hidden) return;
    const lowOn = uniq.query().uniqueBelow === LOW_UNIQUENESS;
    exactNote.hidden = !(exactOn && issue === 'near_duplicate');
    redraw(tilesBox, ...issueTiles(summary).map((x) => {
      const parts = [
        el('span', { class: 'cur-tile-top' }, el('span', { class: 'cur-tile-icon', 'aria-hidden': 'true' }, icon(x.icon, 16)), t(`cur.tile.${x.key}`)),
        el('span', { class: 'cur-tile-value' }, num(x.count), el('small', null, tn(x.unit, x.count))),
        el('span', { class: 'cur-tile-meter', 'aria-hidden': 'true' }, el('span', { style: `width: ${(x.share * 100).toFixed(1)}%` })),
      ];
      if (!x.issue && !x.uniqueness) {  // a count without a grid filter: shown, not pressed
        return el('div', { class: `cur-tile is-static tone-${x.tone}`, 'data-tile': x.key, title: t(`cur.tile.${x.key}.help`) }, ...parts);
      }
      const pressed = x.uniqueness ? lowOn : issue === x.issue && (x.key === 'exact_duplicates') === exactOn;
      return el('button', {
        type: 'button', class: `cur-tile tone-${x.tone}`, 'aria-pressed': String(pressed), 'data-tile': x.key,
        title: tr(`cur.tile.${x.key}.help`, '') || tr(`issue.${x.key}.help`, '') || null,
        onclick: () => {
          if (view !== 'active') { view = 'active'; draw(); }
          if (x.uniqueness) {  // the "below" filter of the uniqueness, alone
            issue = ''; similar = null; leaveText(); drawSimilar(); uniq.filterBelow(pressed ? null : LOW_UNIQUENESS); drawChips(); drawTiles(); drawGroups(); drawSide();
          } else {
            choose(pressed ? '' : x.issue, x.key === 'exact_duplicates' && !pressed);
          }
          sections.select('problems');
          tilesBox.querySelector(`[data-tile="${x.key}"]`).focus();
        },
      }, ...parts);
    }));
    sections.setCount('problems', flaggedIds() ? flaggedIds().length : null);
  }

  /* the duplicate groups to decide (#865): which image of each group stays and why, and "keep this one" for the
     others; shown while the grid shows the near duplicates */
  function drawGroups() {
    const groups = (summary && summary.duplicate_groups) || [];
    groupsBox.hidden = !(analyzed() && view === 'active' && issue === 'near_duplicate' && !similar && !textFilter && groups.length);
    if (groupsBox.hidden) { groupsShown = GROUPS_PAGE; return; }
    const shown = groups.slice(0, groupsShown);
    redraw(groupsBox,
      el('div', { class: 'cur-groups-head' },
        el('h3', { id: 'h-cur-groups', tabindex: '-1' }, t('cur.groups')),
        el('span', { class: 'muted' }, tn('cur.groups_count', groups.length))),
      el('ol', { class: 'cur-group-list' }, ...shown.map((g, k) => el('li', { class: 'cur-group', 'data-group': String(k) },
        el('div', { class: 'cur-group-images' }, ...g.images.map((id, i) => groupImage(g, id, i))),
        el('p', { class: 'cur-group-reason' }, icon('check', 14), t('cur.kept_reason', { reason: keepReason(summary, g.reason, LOCALE) }))))),
      groups.length > shown.length
        ? el('button', { type: 'button', class: 'btn small', onclick: () => { groupsShown += GROUPS_PAGE; drawGroups(); } }, t('cur.groups_more', { n: num(Math.min(GROUPS_PAGE, groups.length - shown.length)) }))
        : null);
    loadGroupNames(shown);
  }

  /* reads the names the groups shown do not have yet, then draws the groups again with them */
  async function loadGroupNames(shown) {
    const missing = [...new Set(shown.flatMap((g) => g.images))].filter((id) => !groupNames.has(id));
    if (!missing.length) return;
    missing.forEach((id) => groupNames.set(id, ''));   // asked once, even if the answer fails
    try {
      const found = await api('GET', `/projects/${projectId}/images?status=all&limit=500&ids=${encodeURIComponent(missing.join(','))}`);
      for (const item of (found && found.items) || []) groupNames.set(item.id, item.name || '');
      drawGroups();
    } catch { /* the groups stay without names */ }
  }

  function groupImage(group, id, i) {
    const kept = id === group.kept;
    const name = groupNames.get(id) || '';
    const label = name || t('cur.group_image', { n: i + 1 });
    return el('figure', { class: `cur-group-image${kept ? ' is-kept' : ''}`, 'data-image': id },
      el('img', { src: `/api/projects/${projectId}/images/${id}/thumb`, alt: label, loading: 'lazy', width: '120', height: '120' }),
      name ? el('span', { class: 'cur-group-name', title: name }, name) : null,
      kept
        ? el('figcaption', { class: 'cur-kept-badge' }, t('cur.kept'))
        : el('button', { type: 'button', class: 'btn small', 'aria-label': name ? `${t('cur.keep_this')}: ${name}` : t('cur.keep_this_label', { n: i + 1 }), onclick: once(() => keepImage(id)) }, t('cur.keep_this')));
  }

  async function keepImage(id) {
    try {
      summary = await api('POST', `/projects/${projectId}/curation/keep`, { json: { image: id } });
      toast(t('cur.kept_done'), 'success', 3000);
      draw();
      grid.reload();
      const head = groupsBox.querySelector('h3');   // the button pressed is gone: the focus stays in the groups
      if (head) head.focus();
    } catch (err) { toastError(err); }
  }

  function choose(key, exact = false) {
    issue = key; exactOn = exact; similar = null; leaveText(); drawSimilar(); drawChips(); drawTiles(); drawGroups(); drawSide(); grid.reload();
    const chosen = chipsBox.querySelector(`[data-issue="${key}"]`);
    if (chosen && chipsBox.contains(document.activeElement)) chosen.focus();
  }
  chipsBox.addEventListener('keydown', (e) => {
    const keys = [...chipsBox.querySelectorAll('button:not(:disabled)')].map((b) => b.dataset.issue);
    const at = document.activeElement && chipsBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.issue : issue;
    const to = nextChip(keys, at, e.key);
    if (to == null) return;
    e.preventDefault();
    choose(to);
  });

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

  const limitField = (k, v) => {
    const id = `th-${k}`;
    return el('div', { class: 'field inline' }, el('label', { for: id }, tr(`threshold.${k}`, k)),
      el('input', { id, name: k, type: 'number', inputmode: 'decimal', step: 'any', value: String(v) }));
  };

  /** The histograms, each with the limits of its metric under it (a line on the chart marks them), then the other
   *  limits, and one Apply button (#340), all in the folded Thresholds panel (#865). Drawn again only when the data
   *  changed. */
  function drawLimits() {
    const h = (summary && summary.histograms) || {};
    const th = (summary && summary.thresholds) || {};
    const shown = Object.keys(HIST_LIMITS).filter((m) => h[m] && (h[m].counts || []).length);
    const sig = JSON.stringify([h, th]);
    if (sig === limitsSig) return;
    limitsSig = sig;
    if (!shown.length && !Object.keys(th).length) { fill(limitsBox); return; }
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
          limitsPanel.open = true;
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
        limitsPanel.open = true;
        form.querySelector(`[name="${low}"]`).focus();
        fail(t('cur.threshold_order', { low: tr(`threshold.${low}`, low), high: tr(`threshold.${high}`, high) }));
        return;
      }
      try {
        summary = await api('PUT', `/projects/${projectId}/curation/thresholds`, { json: body });
        toast(t('cur.thresholds_saved'), 'success', 3000);
        await load();
      } catch (err) {
        fail(err.message);  /* the server explains a refused value (out of range) next to the fields */
      }
    });
    fill(limitsBox, form);
  }

  /** The compact similarity map beside the problems (#865): the images of the chosen problem stand out on it. */
  function drawSide() {
    if (!sim.ready()) {
      fill(sideMap, el('p', { class: 'muted cur-side-empty' }, t('cur.side_map_empty')));
      return;
    }
    const marked = similar || textFilter || view !== 'active' ? null : markedIds(summary, issue);
    const points = sim.points();
    const n = markedPoints(points, marked).length;
    sideCanvas.show(points, marked);
    fill(sideMap, sideCanvas, el('p', { class: 'cur-side-legend' },
      n ? el('span', { class: 'cur-side-mark', 'aria-hidden': 'true' }) : null,
      n ? tn('cur.side_map_marked', n) : t('cur.side_map_legend')));
  }

  function drawNoGroup() {
    redraw(mapBox, noise ? el('button', {
      type: 'button', class: `chip-btn${noGroup ? ' active' : ''}`, 'aria-pressed': noGroup ? 'true' : 'false', title: t('cur.no_group.help'), 'data-act': 'no-group',
      onclick: () => { noGroup = !noGroup; drawNoGroup(); grid.reload(); },
    }, el('span', null, t('cur.no_group')), el('span', { class: 'count' }, num(noise))) : null);
  }

  /** Opens the Active or the Excluded tab (the other filters of the step are left). */
  function openView(v) {
    view = v;
    similar = null;
    leaveText();
    drawSimilar();
    draw();
    grid.reload();
  }
  /** Opens the Excluded tab and brings it into view: the images excluded can be restored there. */
  function showExcluded() {
    sections.select('problems');
    openView('excluded');
    const bring = () => tabs.scrollIntoView({ block: 'start' });
    bring();
    setTimeout(() => { if (view === 'excluded') bring(); }, SETTLE_MS);   // the blocks above the tabs grow as they load
  }
  /** The toast after excluding images, with the way to the Excluded tab. */
  function excludedToast(n) {
    toast(el('span', null, tn('cur.excluded_n', n), ' ',
      el('button', { type: 'button', class: 'btn small', 'data-act': 'view-excluded', onclick: showExcluded }, t('cur.view_excluded'))), 'success', 8000);
  }

  function drawTabs() {
    const excluded = ((ctx.project || {}).counts || {}).excluded || 0;
    redraw(tabs,
      ...['active', 'excluded'].map((v) =>
        el('button', {
          type: 'button', class: `tab${view === v ? ' active' : ''}`, 'aria-pressed': view === v ? 'true' : 'false', 'data-view': v, 'data-act': v,
          onclick: () => openView(v),
        }, v === 'active' ? t('cur.tab_active') : `${t('cur.tab_excluded')} (${num(excluded)})`)));
  }

  function drawToolbar() {
    const n = grid.selected.size;
    if (lastSelected !== n > 0) { lastSelected = n > 0; drawActions(); }   // the primary moves to the selection and back
    const buttons = [];
    /* the actions on a selection appear once something is selected (no greyed-out buttons) */
    if (view === 'active') {
      buttons.push(
        el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !filterTotal, title: t('cur.select_all'), onclick: selectAll }, t('cur.select_all_n', { n: num(filterTotal) })),
        el('button', { type: 'button', class: 'btn', 'data-act': 'suggested', disabled: !analyzed() || suggestedCount === 0, 'aria-describedby': analyzed() ? null : 'cur-suggested-hint', title: t('cur.select_suggested'), onclick: selectSuggested }, suggestedCount == null ? t('cur.select_suggested') : t('cur.select_suggested_n', { n: num(suggestedCount) })));
      if (n) {
        buttons.push(
          el('button', { type: 'button', class: 'btn', 'data-act': 'clear', onclick: () => grid.setSelected([]) }, t('cur.clear')),
          el('button', { type: 'button', class: 'btn primary', 'data-act': 'exclude', onclick: once(exclude) }, t('cur.exclude')));
      }
    } else {
      buttons.push(el('button', { type: 'button', class: 'btn', 'data-act': 'all', disabled: !filterTotal, onclick: selectAll }, t('cur.select_all_n', { n: num(filterTotal) })));
      if (n) {
        buttons.push(
          el('button', { type: 'button', class: 'btn', 'data-act': 'clear', onclick: () => grid.setSelected([]) }, t('cur.clear')),
          el('button', { type: 'button', class: 'btn primary', 'data-act': 'restore', onclick: once(restore) }, t('cur.restore')),
          el('button', { type: 'button', class: 'btn danger-outline', 'data-act': 'delete', onclick: once(remove) }, t('cur.delete')));
      }
    }
    const needsAnalysis = view === 'active' && !analyzed();  // "suggested" comes from the analysis
    const hint = n && !needsAnalysis ? null : el('span', { class: 'muted cur-select-hint', id: needsAnalysis ? 'cur-suggested-hint' : null },
      t(needsAnalysis ? 'cur.suggested_needs_analysis' : view === 'active' ? 'cur.select_hint' : 'cur.select_hint_excluded'));
    redraw(toolbar, ...buttons, hint, countText);
  }

  async function selectAll() {
    try {
      const ids = await grid.allIds();
      if (ids) grid.setSelected(ids);   // null: the filter changed meanwhile, its selection is dropped
    } catch (err) { toastError(err); }
  }
  const suggestedIds = (data) => (Array.isArray(data) ? data : (data && data.ids) || []);
  async function selectSuggested() {
    try {
      const ids = suggestedIds(await api('GET', `/projects/${projectId}/curation/suggested`));
      grid.setSelected(ids);
      toast(ids.length ? tn('cur.suggested_n', ids.length) : t('cur.suggested_none'), 'info', 4000);
    } catch (err) { toastError(err); }
  }
  const after = async () => { await refreshProject(); await load(); };
  /** Excludes every image the analysis suggests (#336): the same as "Select suggested" then "Exclude selected". */
  async function excludeSuggested() {
    try {
      const ids = suggestedIds(await api('GET', `/projects/${projectId}/curation/suggested`));
      if (!ids.length) { toast(t('cur.suggested_none'), 'info', 4000); return; }
      const r = await api('POST', `/projects/${projectId}/images/exclude`, { json: { ids, reason: 'suggested' } });
      excludedToast((r && r.changed) ?? ids.length);
      await after();
    } catch (err) { toastError(err); }
  }
  async function exclude() {
    const ids = [...grid.selected];
    try {
      const r = await api('POST', `/projects/${projectId}/images/exclude`, { json: { ids, reason: issue || 'manual' } });
      excludedToast((r && r.changed) ?? ids.length);
      await after();
    } catch (err) { toastError(err); }
  }
  async function restore() {
    const ids = [...grid.selected];
    try {
      const r = await api('POST', `/projects/${projectId}/images/restore`, { json: { ids } });
      toast(tn('cur.restored_n', (r && r.changed) ?? ids.length), 'success', 5000);
      await after();
    } catch (err) { toastError(err); }
  }
  async function remove() {
    const ids = [...grid.selected];
    const ok = await confirmDialog({
      title: t('cur.delete_title'), text: tn('cur.delete_text', ids.length), confirmLabel: t('cur.delete_confirm'),
    });
    if (!ok) return;
    try {
      const r = await api('POST', `/projects/${projectId}/images/delete`, { json: { ids, confirm: true } });
      toast(tn('cur.deleted_n', (r && r.deleted) ?? ids.length), 'success', 5000);
      await after();
    } catch (err) { toastError(err); }
  }

  async function openFiftyOne() {
    if (sayFiftyoneMissing()) return;   // #658: the toast says how to add it
    const view_ = issue ? `curation - ${issue}` : 'curation - quality issues';
    const tab = reserveTab(t('cur.fo_waiting'));
    try {
      const job = await api('POST', `/projects/${projectId}/fiftyone`, { json: { view: view_ } });
      if (job && job.id) ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
      toast(t('cur.fo_starting'), 'info', 4000);
      await jobStarted(job);
    } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
  }
  async function pullExclusions() {
    try {
      if (sayFiftyoneMissing()) return;
      const r = await api('POST', `/projects/${projectId}/fiftyone/pull-exclusions`);
      toast(tn('cur.pulled_n', (r && r.excluded) || 0), 'success', 5000);
      await after();
    } catch (err) { toastError(err); }
  }

  const openFoBtn = fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: once(openFiftyOne, () => kindActive('fiftyone')) }, t('cur.open_fo')));
  ctx.watchers.push(() => { openFoBtn.disabled = kindActive('fiftyone'); });
  const pullFoBtn = fiftyoneButton(el('button', { type: 'button', class: 'btn', title: t('cur.fo_hint'), onclick: once(pullExclusions) }, t('cur.pull_fo')));

  /* one subject per tab under the tiles (#865): the problems and their images first, the map before the
     uniqueness that needs it */
  const sections = tabsView('curation', t('cur.sections'), [
    { id: 'problems', label: t('cur.tab.problems'), nodes: [el('div', { class: 'cur-split' },
      el('div', { class: 'cur-main' }, tabs, similarBox, txt.filterLine, chipsBox, uniq.controls, mapBox, groupsBox, toolbar, grid.node),
      el('aside', { class: 'cur-side', 'aria-label': t('cur.side') },
        el('section', { class: 'cur-side-map', 'aria-labelledby': 'h-cur-side-map' },
          el('div', { class: 'cur-side-head' }, el('h3', { id: 'h-cur-side-map' }, t('sim.title')),
            el('button', { type: 'button', class: 'btn small', 'data-act': 'open-map', onclick: () => sections.select('map') }, t('cur.side_map_open'))),
          sideMap),
        limitsPanel))] },
    { id: 'map', label: t('cur.tab.map'), nodes: [sim.node] },
    { id: 'uniqueness', label: t('cur.tab.uniqueness'), nodes: [uniq.node, videoClips.node] },
    { id: 'distribution', label: t('cur.tab.distribution'), nodes: [distBox] },
    { id: 'search', label: t('cur.tab.search'), nodes: [txt.node] },
  ], 'problems');
  add(node,
    el('h2', { id: 'h-curation' }, t('step.curation')),
    noticeBox,
    actionsBar,
    nextBox,
    tilesBox,
    exactNote,
    sections.node);
  /** The Images step sends the person here when every image is excluded. */
  panel.showExcluded = showExcluded;
  panel.mount = () => Promise.allSettled([load(), sim.load(), uniq.load(), videoClips.load(), txt.load()]);   // a skeleton shows meanwhile (#1103)
  panel.refresh = () => { load(); sim.load(); uniq.load(); videoClips.load(); txt.load(); };
  return panel;
}
