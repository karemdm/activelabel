// @ts-check
/* What colours the dots of the similarity map (#1403): "Colour by" cluster, annotated or not, or class, with the
 * legend of the colours and the switch that shows the outline of the cluster; the choice is kept for each project.
 * The colours of the classes are the ones the project gave them (see class_colors.js). */
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { classColour } from '../common/class_colors.js';
import { readItem, writeItem } from '../../shell/storage.js';
import { can } from '../../shell/capabilities.js';

/** The ways to colour the map; `cluster` is the one of a map nobody chose for. */
export const MODES = ['cluster', 'annotated', 'class'];
/** The colour of the dots of an annotated image, and of the ones that are not (they fade into the background). */
export const ANNOTATED = 'var(--cat-1-dark)';
export const QUIET = 'var(--group-none)';

const MODE_KEY = 'al-map-colour:';
const CLUSTERS_KEY = 'al-map-clusters:';

/**
 * The ways a project can colour its map: a project whose classes are targets (regression) has no classes.
 * @param {Record<string, any>} project The project, with its capabilities.
 * @returns {string[]} The modes.
 */
export function modesFor(project) {
  return can(project, 'numeric_targets') ? MODES.filter((m) => m !== 'class') : MODES;
}

/**
 * The way the project colours its map, as it was left.
 * @param {number} projectId The project.
 * @param {Record<string, any>} project The project, with its capabilities.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 * @returns {string} The mode (`cluster` when nothing usable is kept).
 */
export function readMode(projectId, project, storage = undefined) {
  const saved = readItem(MODE_KEY + projectId, '', storage);
  return modesFor(project).includes(saved) ? saved : 'cluster';
}

/**
 * Keeps the way a project colours its map.
 * @param {number} projectId The project.
 * @param {string} mode The mode.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 */
export function rememberMode(projectId, mode, storage = undefined) {
  writeItem(MODE_KEY + projectId, mode, storage);
}

/**
 * Whether the outline of the cluster picked is drawn (on unless the person turned it off).
 * @param {number} projectId The project.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 * @returns {boolean} Shown or not.
 */
export function readClusters(projectId, storage = undefined) {
  return readItem(CLUSTERS_KEY + projectId, null, storage) !== 'off';
}

/**
 * Keeps whether the outline of the cluster picked is drawn.
 * @param {number} projectId The project.
 * @param {boolean} on Shown or not.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 */
export function rememberClusters(projectId, on, storage = undefined) {
  writeItem(CLUSTERS_KEY + projectId, on ? 'on' : 'off', storage);
}

/**
 * @typedef {{annotated: Set<string>, byClass: Map<string, string>}} Marks
 *   The annotated images and the class of each (what GET .../similarity/marks says).
 */

/**
 * The marks of the answer of the server: a number per point of the map, in its order (#1743).
 * @param {{classes?: string[], codes?: number[]}|null} answer The answer: 0 not annotated, 1 annotated without a
 *   class, `2 + k` annotated under `classes[k]`.
 * @param {string[]} ids The ids of the points the codes follow.
 * @returns {Marks} The images annotated, and the class of each.
 */
export function marksOf(answer, ids) {
  const names = (answer && answer.classes) || [];
  const codes = (answer && answer.codes) || [];
  const annotated = new Set();
  const byClass = new Map();
  ids.forEach((id, k) => {
    const code = codes[k] || 0;
    if (code > 0) annotated.add(id);
    if (code > 1) byClass.set(id, names[code - 2]);
  });
  return { annotated, byClass };
}

/**
 * The colour of each dot of the map in a mode, and what fades.
 * @param {string} mode `cluster`, `annotated` or `class`.
 * @param {{ids?: string[]}|null} points The points of the map.
 * @param {Marks|null} marks The marks (null while they are read: every image counts as not annotated).
 * @param {{classes?: string[], class_colors?: Record<string, string>}|null} project The project (its class colours).
 * @returns {{colour: string[]|null, quiet: string|null}} The colour token of each dot (null: the colour of its
 *   cluster) and the token of the dots that fade into the background.
 */
export function paintOf(mode, points, marks, project) {
  const ids = (points && points.ids) || [];
  if (mode === 'annotated') return { colour: ids.map((id) => (marks && marks.annotated.has(id) ? ANNOTATED : QUIET)), quiet: QUIET };
  if (mode !== 'class') return { colour: null, quiet: null };
  const colour = ids.map((id) => {
    const name = marks && marks.byClass.get(id);
    return name === undefined ? QUIET : classColour(project, name, true).color;
  });
  return { colour, quiet: QUIET };
}

/**
 * The entries of the legend of a mode: a colour and a name, for the ones the map shows.
 * @param {string} mode `cluster`, `annotated` or `class`.
 * @param {Marks|null} marks The marks.
 * @param {{classes?: string[], class_colors?: Record<string, string>}|null} project The project.
 * @returns {{label: string, colour: string, dashed: boolean}[]} The entries (none for the clusters, which the list lists).
 */
export function legendOf(mode, marks, project) {
  if (mode === 'annotated') return [{ label: t('sim.legend.annotated'), colour: ANNOTATED, dashed: false }, { label: t('sim.legend.not_annotated'), colour: QUIET, dashed: false }];
  if (mode !== 'class') return [];
  const used = new Set(marks ? marks.byClass.values() : []);
  const rows = ((project && project.classes) || []).filter((name) => used.has(name)).map((name) => {
    const { color, dashed } = classColour(project, name, true);
    return { label: name, colour: color, dashed };
  });
  return [...rows, { label: t('sim.legend.no_class'), colour: QUIET, dashed: false }];
}

/**
 * The legend over the map: a chip and a name for each colour (empty, and hidden, for the clusters).
 * @param {{label: string, colour: string, dashed: boolean}[]} entries See `legendOf`.
 * @returns {HTMLElement} The box.
 */
export function legendBox(entries) {
  return el('ul', { class: 'map-legend', 'aria-label': t('sim.legend'), hidden: entries.length === 0 },
    ...entries.map((e) => el('li', null,
      el('span', { class: `picker-chip${e.dashed ? ' is-dashed' : ''}`, style: `--c:${e.colour}`, 'aria-hidden': 'true' }),
      el('span', null, e.label))));
}

/**
 * The controls of the bar: "Colour by" with its modes, and the switch that shows the outline of the cluster.
 * @param {object} o What the controls show and do.
 * @param {string} o.mode The mode now.
 * @param {string[]} o.modes The modes the project has.
 * @param {boolean} o.clusters Whether the outline is drawn.
 * @param {(mode: string) => void} o.onMode Called with the mode chosen.
 * @param {(on: boolean) => void} o.onClusters Called when the switch is flipped.
 * @returns {HTMLElement} The controls.
 */
export function colourControl(o) {
  const select = el('select', { id: 'sim-colour-by', class: 'map-colour-select', onchange: (e) => o.onMode(e.currentTarget.value) },
    ...o.modes.map((m) => el('option', { value: m, selected: m === o.mode }, t(`sim.colour.${m}`))));
  const clusters = el('input', { type: 'checkbox', id: 'sim-show-clusters', role: 'switch', checked: o.clusters, onchange: (e) => o.onClusters(e.currentTarget.checked) });
  return el('div', { class: 'map-colour' },
    el('label', { class: 'map-colour-field', for: 'sim-colour-by' }, el('span', null, t('sim.colour_by')), select),
    el('label', { class: 'map-colour-switch', for: 'sim-show-clusters' }, clusters, el('span', null, t('sim.show_clusters'))));
}
