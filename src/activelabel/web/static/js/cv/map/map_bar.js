// @ts-check
/* The one bar above the similarity map (#1398, #2251): on the left the tools, the scope of the map and "Color by",
 * on the right FiftyOne and "Map options ▾", so the bar is one row of controls, as in Continuous Learning
 * (components/curation/map-toolbar.js, `paintOptions`). The menu opens with what the map was made with (the model and
 * its date, the grouping in use and the license of the weights, #3987), then its actions: "Recompute" and "Regroup",
 * off with the reason while something computes (#3770: no menu without an action). The computation itself is asked
 * in a dialog (map_dialogs.js). */
import { menuButton } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { fiftyoneButton } from '../../shell/features.js';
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
 * @param {string} [o.wait] Why Recompute and Regroup wait while something computes.
 * @param {string} [o.fewReason] Why Recompute waits for more images.
 * @param {string} [o.licence] The line with the license of the model's weights.
 * @param {{label: string, reason?: string, disabled?: boolean, onclick?: () => void}[]} [o.items] More actions of
 *   the menu, after Recompute and Regroup.
 * @param {{compute: (button: HTMLElement) => void, regroup: (button: HTMLElement) => void,
 *   openApp: () => void}} o.on What the buttons do; Recompute and Regroup get the button of the menu.
 * @returns {HTMLElement} The bar.
 */
export function mapBar(o) {
  const about = aboutLines(o);
  const menu = menuButton('more', t('sim.options'), () => optionItems(o, trigger), 'map-bar-menu', { text: `${t('sim.options')} ▾`, head: () => about.join('\n') });
  const trigger = /** @type {HTMLElement} */ (menu.querySelector('button'));
  trigger.id = 'sim-options';
  return el('div', { class: 'map-bar' },
    el('div', { class: 'map-bar-tools' }, ...(o.left || [])),
    el('div', { class: 'map-bar-end' },
      o.busy ? null : fiftyoneButton(el('button', { type: 'button', class: 'btn', id: 'sim-fiftyone', onclick: o.on.openApp }, t('sim.open_fo'))),
      menu));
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
 * The actions of "Map options": Recompute and Regroup, off with the reason while they would change nothing, then
 * the actions added by other parts of the map.
 * @param {Parameters<typeof mapBar>[0]} o What the bar shows.
 * @param {HTMLElement} trigger The button of the menu (it keeps the focus and the "Starting" note).
 * @returns {Record<string, *>[]} The items.
 */
function optionItems(o, trigger) {
  const wait = o.busy ? (o.wait || t('sim.busy_map')) : '';
  const extra = o.items || [];
  return [
    { id: 'sim-recompute', label: t('sim.recompute'), disabled: o.busy || o.few, reason: wait || (o.few ? o.fewReason || '' : ''), onclick: () => o.on.compute(trigger) },
    { id: 'sim-regroup', label: t('sim.regroup'), disabled: o.busy, reason: wait, onclick: () => o.on.regroup(trigger) },
    ...(extra.length ? [{ separator: true }, ...extra] : []),
  ];
}
