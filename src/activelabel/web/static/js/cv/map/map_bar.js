// @ts-check
/* The one bar above the similarity map (#1398, #2251): on the left the tools, the scope of the map and "Color by",
 * on the right "Map options ▾", so the bar is one row of controls, as in Continuous Learning
 * (components/curation/map-toolbar.js, `buildToolbar`, `paintOptions`). The menu opens with what the map was made
 * with (the model and its date, the grouping in use and the license of the weights, #3987), then its actions:
 * "Recompute", off with "The map is up to date." while it would make the same map (then "Compute with another
 * model…" opens the same dialog), "Regroup" and "Open in FiftyOne", off with the reason while something computes
 * (#3770: no menu without an action). The computation itself is asked in a dialog (map_dialogs.js). */
import { menuButton } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { fmtDateTime, num, t, tn } from '../../shell/i18n.js';

/**
 * The model of the map and when it was made, in one line ("DINOv2 ViT-S · 13/12 14:05").
 * @param {string} label The name of the model.
 * @param {string} finished When the map was finished.
 * @returns {string} The line.
 */
export function modelLine(label, finished) {
  return [label, fmtDateTime(finished)].filter(Boolean).join(' · ');
}

/**
 * The grouping in use and the clusters it made, in one line ("k-means · 5 clusters", #1739).
 * @param {import('./cluster_scope.js').Grouping} grouping How the clusters were made.
 * @param {number} clusters How many clusters the map has.
 * @returns {string} The line.
 */
export function groupingLine(grouping, clusters) {
  const method = ['kmeans', 'hdbscan'].includes(grouping.method) ? grouping.method : 'auto';
  return t(`sim.grouping.${method}`, { clusters: tn('sim.clusters_n', clusters, { n: num(clusters) }), min: num(Number(grouping.min_size) || 0) });
}

/**
 * The bar of the map.
 * @param {object} o What the bar shows.
 * @param {(Node|null)[]} [o.left] What goes on the left (the step's task and scope, the tools).
 * @param {string} [o.model] The line with the model of the map and its date.
 * @param {string} [o.grouping] The line with the grouping in use (see `groupingLine`).
 * @param {boolean} o.busy A map or a regrouping is being computed: they wait.
 * @param {boolean} o.few The project has too few images to compute a map.
 * @param {boolean} [o.fresh] The map matches the images and the model now: Recompute would make the same map.
 * @param {string} [o.wait] Why Recompute and Regroup wait while something computes.
 * @param {string} [o.fewReason] Why Recompute waits for more images.
 * @param {string} [o.licence] The line with the license of the model's weights.
 * @param {{label: string, reason?: string, disabled?: boolean, onclick?: () => void}[]} [o.items] More actions of
 *   the menu, after Recompute, Regroup and FiftyOne.
 * @param {{compute: (button: HTMLElement) => void, regroup: (button: HTMLElement) => void,
 *   openApp: () => void}} o.on What the items do; Recompute and Regroup get the button of the menu.
 * @returns {HTMLElement} The bar.
 */
export function mapBar(o) {
  const about = aboutLines(o);
  const menu = menuButton('more', t('sim.options'), () => optionItems(o, trigger), 'map-bar-menu', { text: `${t('sim.options')} ▾`, head: () => about.join('\n') });
  const trigger = /** @type {HTMLElement} */ (menu.querySelector('button'));
  trigger.id = 'sim-options';
  return el('div', { class: 'map-bar' },
    el('div', { class: 'map-bar-tools' }, ...(o.left || [])),
    el('div', { class: 'map-bar-end' }, menu));
}

/**
 * What the map was made with, one fact a line, written above the actions of the menu (#3987).
 * @param {{model?: string, grouping?: string, licence?: string}} o The facts.
 * @returns {string[]} The lines.
 */
export function aboutLines(o) {
  return [
    o.model ? `${t('sim.about_model')}: ${o.model}` : '',
    o.grouping ? `${t('sim.grouping_label')}: ${o.grouping}` : '',
    o.licence ? o.licence.replace(/\.$/, '') : '',   // already says what it is ("License of the weights: MIT.")
  ].filter(Boolean);
}

/**
 * The actions of "Map options": Recompute (with "Compute with another model…" while the map is up to date), Regroup
 * and FiftyOne, off with the reason while they would change nothing, then the actions added by other parts of the
 * map.
 * @param {Parameters<typeof mapBar>[0]} o What the bar shows.
 * @param {HTMLElement} trigger The button of the menu (it keeps the focus and the "Starting" note).
 * @returns {Record<string, *>[]} The items.
 */
function optionItems(o, trigger) {
  const wait = o.busy ? (o.wait || t('sim.busy_map')) : '';
  const fresh = !wait && !o.few && !!o.fresh;   // as "The map is up to date." of Continuous Learning (`paintOptions`)
  const extra = o.items || [];
  const compute = () => o.on.compute(trigger);
  return [
    { id: 'sim-recompute', label: t('sim.recompute'), disabled: o.busy || o.few || fresh, reason: wait || (o.few ? o.fewReason || '' : '') || (fresh ? t('sim.fresh') : ''), onclick: compute },
    fresh ? { id: 'sim-recompute-other', label: t('sim.recompute_other'), onclick: compute } : null,   // the model is chosen in the dialog: it stays one click away
    { id: 'sim-regroup', label: t('sim.regroup'), disabled: o.busy, reason: wait, onclick: () => o.on.regroup(trigger) },
    { separator: true },
    { id: 'sim-fiftyone', label: t('sim.open_fo'), disabled: o.busy, reason: wait, onclick: o.on.openApp },
    ...(extra.length ? [{ separator: true }, ...extra] : []),
  ].filter(Boolean);
}
