// @ts-check
/* The summary beside the similarity map (#1289): the cluster picked (its size, share of the dataset, annotated
 * share, class mix or range of values, typical image and a few images); its images open from the bar of the
 * selection under the map, with its actions (#2998). Without a pick, the whole map. A drawn group (#1290) says the
 * same and the clusters its images come from. Each cluster is read from the server once per version of the points
 * of the map; a group, once per version of it. Images picked on the map with the Box or the Lasso are summed up the
 * same way (#1739). */
import { taskParam } from './map_task.js';
import { ALL, NONE, clusterScope, drawnOf, scopeGroup, scopeName, scopeSwatch } from './cluster_scope.js';
import { groupColour } from './map_canvas.js';
import { mixNote } from './map_rank.js';
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { nf1, num, t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toastError } from '../../shell/toast.js';

/**
 * @typedef {{projectId: number, onOpen: (image: object) => void, task?: () => number|null,
 *   onCheck?: (scope: string, name: string) => void, clusters?: () => boolean}} SummaryOptions The project, what a
 *   click on the typical image does (with its image), the task whose map is shown (#1293), what "Check labels" does
 *   on the note of a mixed cluster (#1412) and whether the clusters are shown (#3988).
 */

/**
 * The panel of the summary.
 * @param {SummaryOptions} o What the panel needs.
 * @returns {{node: HTMLElement, show: (scope: string, info: import('./cluster_scope.js').ScopeInfo, version: string,
 *   picked?: Set<string>|null) => void}} The panel and how to show a scope, or the images picked on the map with the
 *   Box or the Lasso (read again only when the scope, the images picked or the version of the map changes).
 */
export function summaryPanel(o) {
  const sm = { o, key: '', picked: /** @type {Set<string>|null} */ (null), last: /** @type {any[]|null} */ (null), node: el('section', { class: 'sim-panel', 'aria-labelledby': 'sim-sum-title', 'aria-live': 'polite' }) };
  const showAs = (scope, info, version, picked = null) => {
    sm.last = [scope, info, version, picked];
    return picked ? showPicked(sm, picked, info, version) : show(sm, scope, info, version);
  };
  onLanguage(sm.node, () => { if (sm.last) { sm.key = ''; sm.picked = null; showAs(...sm.last); } });   // its numbers and dates are written in the language
  return { node: sm.node, show: showAs };
}

/** The key of what the panel shows: a group changes when renamed, colored or drawn again. */
function keyOf(scope, info, version, clusters = true) {
  if (scope === ALL) return `${version}|${scope}|${info.total}|${info.noise}|${clusters}`;
  const g = drawnOf(scope, info);
  return g ? `${version}|${scope}|${g.name}|${g.color_index}|${g.size}|${(g.ids || []).join(',')}` : `${version}|${scope}`;
}

/** Draws the images picked on the map: their numbers at once, then the rest of their summary when it is read. */
async function showPicked(sm, picked, info, version) {
  const key = `${version}|picked`;
  if (key === sm.key && picked === sm.picked) return;
  sm.key = key;
  sm.picked = picked;
  const ids = [...picked];
  fill(sm.node, pickedSummary(sm.o, ids, info));
  try {
    const data = await api('POST', `/projects/${sm.o.projectId}/curation/selection/summary`, { json: { ids, task: sm.o.task ? sm.o.task() : null } });
    if (sm.key === key && sm.picked === picked) fill(sm.node, pickedSummary(sm.o, ids, info, data));
  } catch (err) {
    if (sm.key === key) sm.key = '';
    toastError(err);
  }
}

/** Draws the whole map at once; a cluster is drawn when its summary is read (an older answer is dropped); a group
 *  shows its numbers at once, then the rest of its summary when it is read. */
async function show(sm, scope, info, version) {
  const clusters = !sm.o.clusters || sm.o.clusters();
  const key = keyOf(scope, info, version, clusters);
  if (key === sm.key) return;   // drawn already (the map is drawn again as the pointer moves)
  sm.key = key;
  sm.picked = null;
  if (scope === ALL) { fill(sm.node, wholeMap(info, clusters)); return; }
  const drawn = drawnOf(scope, info);
  if (drawn) fill(sm.node, drawnSummary(sm.o, scope, info));
  const path = drawn ? `/curation/groups/${encodeURIComponent(drawn.id)}/summary${taskParam(sm.o.task ? sm.o.task() : null, '?')}` : `/curation/similarity/clusters/${scopeGroup(scope)}${taskParam(sm.o.task ? sm.o.task() : null, '?')}`;
  try {
    const data = await api('GET', `/projects/${sm.o.projectId}${path}`);
    if (sm.key !== key) return;
    if (drawn) fill(sm.node, drawnSummary(sm.o, scope, info, data));
    else fill(sm.node, data && data.ready ? clusterSummary(sm.o, scope, data) : null);
  } catch (err) {
    if (sm.key === key) sm.key = '';   // read again next time
    if (err.status !== 404) toastError(err);   // 404: the cluster left the map, the step says so
  }
}

/**
 * The summary of the whole map, while nothing is picked.
 * @param {import('./cluster_scope.js').ScopeInfo} info The sizes on the map (a map without clusters, as the
 *   provisional one, shows only its images: no "0 clusters" next to them).
 * @param {boolean} [clusters] Whether the clusters are shown: hidden (#3988), the panel neither counts them nor
 *   offers them.
 * @returns {HTMLElement} The content of the panel.
 */
export function wholeMap(info, clusters = true) {
  const clustered = clusters && (info.clusters.length > 0 || info.noise > 0);
  return el('div', { class: 'sim-sum' },
    el('div', { class: 'sim-sum-head' }, el('h2', { id: 'sim-sum-title' }, scopeName(ALL))),
    stats([[t('sim.sum.images'), num(info.total)], ...(clustered ? [[t('scope.clusters'), num(info.clusters.length)]] : []), ...(clustered && info.noise > 0 ? [[scopeName(NONE, info), num(info.noise)]] : [])]),
    el('p', { class: 'muted' }, t(clusters ? 'sim.sum.empty' : 'sim.sum.empty_drawn')));
}

/**
 * The summary of a drawn group: its images and their share of the map; once read from the server, also the share
 * annotated, the clusters its images come from, the class mix or the values, its typical image and a few images.
 * @param {SummaryOptions} o What the panel needs.
 * @param {string} scope The scope of the group.
 * @param {import('./cluster_scope.js').ScopeInfo} info The sizes on the map, with the group.
 * @param {any} [data] The summary the server worked out (none yet: the numbers the list has).
 * @returns {HTMLElement} The content of the panel.
 */
export function drawnSummary(o, scope, info, data = null) {
  const group = drawnOf(scope, info);
  const size = data ? data.size : group?.size ?? 0;
  const numbers = [[t('sim.sum.images'), num(size)], [t('sim.sum.share'), pct(data ? data.share : info.total ? size / info.total : 0)]];
  if (data) numbers.push([t('sim.sum.annotated'), pct(data.annotated)]);
  return el('div', { class: 'sim-sum' },
    el('div', { class: 'sim-sum-head' }, scopeSwatch(scope, info), el('h2', { id: 'sim-sum-title' }, scopeName(scope, info))),
    stats(numbers),
    ...(data ? [origin(data.origin || [], info), ...details(o, data, groupColour(group?.color_index ?? 0), t('sim.sum.typical_help_group'), mixOf(o, scope, info, data))] : []));
}

/**
 * The summary of the images picked on the map with the Box or the Lasso (#1739), as the one of a drawn group.
 * @param {SummaryOptions} o What the panel needs.
 * @param {string[]} ids The images picked.
 * @param {import('./cluster_scope.js').ScopeInfo} info The sizes on the map.
 * @param {any} [data] The summary the server worked out (none yet: their number).
 * @returns {HTMLElement} The content of the panel.
 */
export function pickedSummary(o, ids, info, data = null) {
  const size = data ? data.size : ids.length;
  const numbers = [[t('sim.sum.images'), num(size)], [t('sim.sum.share'), pct(data ? data.share : info.total ? size / info.total : 0)]];
  if (data) numbers.push([t('sim.sum.annotated'), pct(data.annotated)]);
  return el('div', { class: 'sim-sum' },
    el('div', { class: 'sim-sum-head' }, el('h2', { id: 'sim-sum-title' }, t('sim.sum.picked'))),
    stats(numbers),
    ...(data ? [origin(data.origin || [], info), ...details(o, data, 'var(--accent)', t('sim.sum.typical_help_picked'), null)] : []));
}

/** The clusters the images of a group come from, the largest first. */
function origin(from, info) {
  if (!from.length) return null;
  return el('div', null, el('h3', null, t('sim.sum.from')),
    el('ul', { class: 'sim-from' }, ...from.map((f) => {
      const scope = f.group < 0 ? NONE : clusterScope(f.group);
      return el('li', null, scopeSwatch(scope, info), el('span', null, scopeName(scope)), el('span', { class: 'muted' }, num(f.count)));
    })));
}

/**
 * The summary of one cluster.
 * @param {SummaryOptions} o What the panel needs.
 * @param {string} scope The scope shown.
 * @param {any} data The answer of the server.
 * @returns {HTMLElement} The content of the panel.
 */
export function clusterSummary(o, scope, data) {
  const colour = groupColour(/** @type {number} */ (scopeGroup(scope)));
  return el('div', { class: 'sim-sum' },
    el('div', { class: 'sim-sum-head' }, scopeSwatch(scope), el('h2', { id: 'sim-sum-title' }, scopeName(scope))),
    stats([[t('sim.sum.images'), num(data.size)], [t('sim.sum.share'), pct(data.share)], [t('sim.sum.annotated'), pct(data.annotated)]]),
    ...details(o, data, colour, t('sim.sum.typical_help'), mixOf(o, scope, null, data)));
}

/** The note of a mixed cluster or group, with "Check labels" on its images (#1412). */
function mixOf(o, scope, info, data) {
  return data.mix ? mixNote(data.mix.bits, o.onCheck ? () => o.onCheck?.(scope, scopeName(scope, info)) : null) : null;
}

/** The class mix or the values, the typical image and a few images of a summary. */
function details(o, data, colour, typicalHelp, note) {
  return [
    data.values ? valueRanges(data.values) : classMix(data.mix, colour, note),
    typicalImage(o, data.typical_image, typicalHelp),
    data.sample && data.sample.length ? el('div', null, el('h3', null, t('sim.sum.sample')),
      el('div', { class: 'sim-strip', 'aria-hidden': 'true' }, ...data.sample.map((id) => el('span', null, thumb(o.projectId, id))))) : null,
  ];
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
    el('span', { class: 'mix-name', translate: 'no' }, name),
    el('span', { class: 'mix-bar', 'aria-hidden': 'true' }, el('i', { style: `--w:${(share || 0) * 100}%;--c:${colour}` })),
    el('span', { class: 'mix-pct' }, pct(share)));
}

/**
 * The class mix: the classes by share (the dominant first) and the others added up. The images annotated with no
 * objects and the images not annotated come after them: in a classification project on the same base (the images),
 * elsewhere in a list of their own, because the classes are shares of the objects and these are shares of the
 * images, and one list of both would add up to more than 100% (#3698).
 * @param {{unit?: string, classes: {name: string, share: number}[], others: {count: number, share: number}, unlabelled: number, empty?: number}} mix
 *   The mix the server worked out.
 * @param {string} colour The color of the cluster.
 * @param {HTMLElement|null} [note] The note of a mixed cluster, after the bars.
 * @returns {HTMLElement} The block.
 */
export function classMix(mix, colour, note = null) {
  const apart = mix.unit === 'objects';
  const states = [
    mix.empty ? mixRow(t('sim.sum.no_objects'), mix.empty, '', 'mix-none') : null,   // reviewed and found empty: annotated (#2720)
    mix.unlabelled ? mixRow(t('sim.sum.no_labels'), mix.unlabelled, '', 'mix-none') : null,
  ];
  const hasStates = states.some(Boolean);
  return el('div', null, el('h3', null, t('sim.sum.mix')), apart ? el('p', { class: 'muted mix-base' }, t('sim.sum.of_objects')) : null,
    el('ul', { class: 'mix', 'aria-label': t('sim.sum.mix') },
      ...mix.classes.map((c) => mixRow(c.name, c.share, colour)),
      mix.others.count ? mixRow(t('sim.sum.other', { n: num(mix.others.count) }), mix.others.share, colour) : null,
      ...(apart ? [] : states)),
    note,
    apart && hasStates ? el('div', { class: 'mix-state' }, el('h3', null, t('sim.sum.state')), el('p', { class: 'muted mix-base' }, t('sim.sum.of_images')),
      el('ul', { class: 'mix', 'aria-label': t('sim.sum.state') }, ...states)) : null);
}

/** The range of each target of a regression project. */
function valueRanges(values) {
  return el('div', null, el('h3', null, t('sim.sum.values')),
    el('ul', { class: 'sim-values' }, ...values.map((v) => el('li', null, el('span', { class: 'mix-name' }, v.name), ' ',
      t('sim.sum.range', { min: nf1.format(v.min), mean: nf1.format(v.mean), max: nf1.format(v.max) })))));
}

/** The typical image, which opens in the lightbox, and how it was chosen. */
function typicalImage(o, image, help) {
  if (!image) return null;
  return el('div', null, el('h3', null, t('sim.sum.typical')),
    el('div', { class: 'sim-typical' },
      el('button', { type: 'button', class: 'thumb-img', 'aria-label': t('sim.sum.open_typical', { name: image.name }), onclick: () => o.onOpen(image) },
        thumb(o.projectId, image.id)),
      el('p', null, el('span', { class: 'thumb-name' }, image.name), help)));
}

/** A decorative thumbnail. */
function thumb(projectId, id) {
  return el('img', { src: `/api/projects/${projectId}/images/${id}/thumb`, alt: '', loading: 'lazy' });
}
