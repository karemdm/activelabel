// @ts-check
/* The one bar above the similarity map (#1398, #2251): on the left the tools, the scope of the map and "Color by",
 * on the right "Compute again", "Regroup" and FiftyOne, so the bar is one row of controls of one style, as in
 * Continuous Learning; what the map was made with (the model and its date, the grouping in use and the license of the
 * weights) is one line of text under them, not a menu of lines that do nothing (#3770). The computation itself is
 * asked in a dialog (map_dialogs.js). */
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
 * @param {string} [o.licence] The line with the license of the model's weights.
 * @param {{label: string, reason?: string, disabled?: boolean, onclick?: () => void}[]} [o.items] Actions of the
 *   menu (none: no menu).
 * @param {{compute: (button: HTMLElement) => void, regroup: (button: HTMLElement) => void,
 *   openApp: () => void}} o.on What the buttons do.
 * @returns {HTMLElement} The bar.
 */
export function mapBar(o) {
  const about = [   // what the map was made with: one line of text, nothing to click (#3770)
    o.model ? `${t('sim.about_model')}: ${o.model}` : '',
    o.grouping ? `${t('sim.grouping_label')}: ${o.grouping}` : '',
    o.licence ? o.licence.replace(/\.$/, '') : '',   // already says what it is ("License of the weights: MIT.")
  ].filter(Boolean);
  const items = o.items || [];
  return el('div', { class: 'map-bar' },
    el('div', { class: 'map-bar-tools' }, ...(o.left || [])),
    el('div', { class: 'map-bar-end' },
      el('button', { type: 'button', class: 'btn', id: 'sim-recompute', disabled: o.busy || o.few, onclick: (e) => o.on.compute(e.currentTarget) }, t('sim.recompute')),
      el('button', { type: 'button', class: 'btn', id: 'sim-regroup', disabled: o.busy, 'aria-describedby': o.busy ? 'sim-regroup-reason' : null, onclick: (e) => o.on.regroup(e.currentTarget) }, t('sim.regroup')),
      o.busy ? null : fiftyoneButton(el('button', { type: 'button', class: 'btn', id: 'sim-fiftyone', onclick: o.on.openApp }, t('sim.open_fo'))),
      items.length ? menuButton('more', t('sim.menu'), () => items, 'map-bar-menu') : null),
    about.length ? el('p', { class: 'map-bar-about muted', id: 'sim-about' }, about.join(' · ')) : null);
}
