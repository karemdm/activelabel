// @ts-check
/* The summary beside the similarity map (#1289): the cluster picked (its size, share of the dataset, annotated
 * share, class mix or range of values, typical image and a few images) with the way to its images; without a pick,
 * the whole map. Each cluster is read from the server once per version of the points of the map. */
import { ALL, drawnOf, scopeGroup, scopeName, scopeSwatch } from './cluster_scope.js';
import { groupColour } from './map_canvas.js';
import { api } from '../shell/api.js';
import { el, fill } from '../shell/dom.js';
import { nf1, num, t, tn } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';

/**
 * The panel of the summary.
 * @param {{projectId: number, onView: (scope: string) => void, onOpen: (image: object) => void}} o The project, what
 *   "View the N images" does (with the scope) and what a click on the typical image does (with its image).
 * @returns {{node: HTMLElement, show: (scope: string, info: import('./cluster_scope.js').ScopeInfo, version: string) => void}}
 *   The panel and how to show a scope (read again only when the scope or the version of the map changes).
 */
export function summaryPanel(o) {
  const sm = { o, key: '', node: el('section', { class: 'sim-panel', 'aria-labelledby': 'sim-sum-title', 'aria-live': 'polite' }) };
  return { node: sm.node, show: (scope, info, version) => show(sm, scope, info, version) };
}

/** Draws the whole map at once; a cluster is drawn when its summary is read (an older answer is dropped). */
async function show(sm, scope, info, version) {
  const key = scope === ALL ? `${version}|${scope}|${info.total}|${info.noise}` : `${version}|${scope}`;
  if (key === sm.key) return;   // drawn already (the map is drawn again as the pointer moves)
  if (scope === ALL) { sm.key = key; fill(sm.node, wholeMap(info)); return; }
  const drawn = drawnOf(scope, info);
  if (drawn) { sm.key = ''; fill(sm.node, drawnSummary(sm.o, scope, info)); return; }
  sm.key = key;
  try {
    const data = await api('GET', `/projects/${sm.o.projectId}/curation/similarity/clusters/${scopeGroup(scope)}`);
    if (sm.key !== key) return;
    fill(sm.node, data && data.ready ? clusterSummary(sm.o, scope, data) : null);
  } catch (err) {
    if (sm.key === key) sm.key = '';   // read again next time
    if (err.status !== 404) toastError(err);   // 404: the cluster left the map, the step says so
  }
}

/**
 * The summary of the whole map, while nothing is picked.
 * @param {import('./cluster_scope.js').ScopeInfo} info The sizes on the map.
 * @returns {HTMLElement} The content of the panel.
 */
export function wholeMap(info) {
  return el('div', { class: 'sim-sum' },
    el('div', { class: 'sim-sum-head' }, el('h3', { id: 'sim-sum-title' }, scopeName(ALL))),
    stats([[t('sim.sum.images'), num(info.total)], [t('scope.clusters'), num(info.clusters.length)], [t('scope.none'), num(info.noise)]]),
    el('p', { class: 'muted' }, t('sim.sum.empty')));
}

/**
 * The summary of a drawn group: its images and their share of the map.
 * @param {{onView: (scope: string) => void}} o What "View the N images" does.
 * @param {string} scope The scope of the group.
 * @param {import('./cluster_scope.js').ScopeInfo} info The sizes on the map, with the group.
 * @returns {HTMLElement} The content of the panel.
 */
export function drawnSummary(o, scope, info) {
  const size = drawnOf(scope, info)?.size ?? 0;
  return el('div', { class: 'sim-sum' },
    el('div', { class: 'sim-sum-head' }, scopeSwatch(scope, info), el('h3', { id: 'sim-sum-title' }, scopeName(scope, info))),
    stats([[t('sim.sum.images'), num(size)], [t('sim.sum.share'), pct(info.total ? size / info.total : 0)]]),
    el('div', { class: 'sim-sum-actions' },
      el('button', { type: 'button', class: 'btn primary', disabled: !size, onclick: () => o.onView(scope) }, tn('sim.sum.view', size))));
}

/**
 * The summary of one cluster.
 * @param {{onView: (scope: string) => void, onOpen: (image: object) => void, projectId: number}} o What the buttons do.
 * @param {string} scope The scope shown.
 * @param {any} data The answer of the server.
 * @returns {HTMLElement} The content of the panel.
 */
export function clusterSummary(o, scope, data) {
  const colour = groupColour(/** @type {number} */ (scopeGroup(scope)));
  return el('div', { class: 'sim-sum' },
    el('div', { class: 'sim-sum-head' }, scopeSwatch(scope), el('h3', { id: 'sim-sum-title' }, scopeName(scope))),
    stats([[t('sim.sum.images'), num(data.size)], [t('sim.sum.share'), pct(data.share)], [t('sim.sum.annotated'), pct(data.annotated)]]),
    data.values ? valueRanges(data.values) : classMix(data.mix, colour),
    typicalImage(o, data.typical_image),
    data.sample && data.sample.length ? el('div', null, el('h4', null, t('sim.sum.sample')),
      el('div', { class: 'sim-strip', 'aria-hidden': 'true' }, ...data.sample.map((id) => el('span', null, thumb(o.projectId, id))))) : null,
    el('div', { class: 'sim-sum-actions' },
      el('button', { type: 'button', class: 'btn primary', disabled: !data.size, onclick: () => o.onView(scope) }, tn('sim.sum.view', data.size))));
}

/** A share as a percentage with one decimal at most. */
function pct(share) {
  return `${nf1.format((share || 0) * 100)}%`;
}

/** The three numbers of the summary. */
function stats(pairs) {
  return el('dl', { class: 'sim-stats' }, ...pairs.map(([name, value]) => el('div', { class: 'sim-stat' }, el('dt', null, name), el('dd', null, value))));
}

/** One bar of the class mix. */
function mixRow(name, share, colour, extra = '') {
  return el('li', { class: extra },
    el('span', { class: 'mix-name', title: name }, name),
    el('span', { class: 'mix-bar', 'aria-hidden': 'true' }, el('i', { style: `--w:${(share || 0) * 100}%;--c:${colour}` })),
    el('span', { class: 'mix-pct' }, pct(share)));
}

/**
 * The class mix: the classes by share (the dominant first), the others added up, then the images without a label.
 * @param {{classes: {name: string, share: number}[], others: {count: number, share: number}, unlabelled: number}} mix
 *   The mix the server worked out.
 * @param {string} colour The colour of the cluster.
 * @returns {HTMLElement} The block.
 */
export function classMix(mix, colour) {
  return el('div', null, el('h4', null, t('sim.sum.mix')),
    el('ul', { class: 'mix', 'aria-label': t('sim.sum.mix') },
      ...mix.classes.map((c) => mixRow(c.name, c.share, colour)),
      mix.others.count ? mixRow(t('sim.sum.other', { n: num(mix.others.count) }), mix.others.share, colour) : null,
      mix.unlabelled ? mixRow(t('sim.sum.no_labels'), mix.unlabelled, '', 'mix-none') : null));
}

/** The range of each target of a regression project. */
function valueRanges(values) {
  return el('div', null, el('h4', null, t('sim.sum.values')),
    el('ul', { class: 'sim-values' }, ...values.map((v) => el('li', null, el('span', { class: 'mix-name', title: v.name }, v.name), ' ',
      t('sim.sum.range', { min: nf1.format(v.min), mean: nf1.format(v.mean), max: nf1.format(v.max) })))));
}

/** The typical image, which opens in the lightbox. */
function typicalImage(o, image) {
  if (!image) return null;
  return el('div', null, el('h4', null, t('sim.sum.typical')),
    el('div', { class: 'sim-typical' },
      el('button', { type: 'button', class: 'thumb-img', 'aria-label': t('sim.sum.open_typical', { name: image.name }), onclick: () => o.onOpen(image) },
        thumb(o.projectId, image.id)),
      el('p', null, el('span', { class: 'thumb-name' }, image.name), t('sim.sum.typical_help'))));
}

/** A decorative thumbnail. */
function thumb(projectId, id) {
  return el('img', { src: `/api/projects/${projectId}/images/${id}/thumb`, alt: '', loading: 'lazy' });
}
