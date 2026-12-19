// @ts-check
/* The bar above the similarity map (#1398): on the left what the step puts there (the task and the scope of the
 * map; later the tools and "Colour by"), on the right the model of the map with its date, the grouping in use, "Compute again",
 * "Regroup", FiftyOne and a menu. The computation itself is asked in a dialog (map_dialogs.js). */
import { menuButton } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { fiftyoneButton } from '../../shell/features.js';
import { LOCALE, num, t, tn } from '../../shell/i18n.js';

/**
 * A moment as the bar says it: day, month and time ("13/12 14:05"); the year only when it is not this one.
 * @param {string} iso The moment as the server writes it.
 * @param {Date} [now] The current time (a parameter for the tests).
 * @returns {string} The text, or '' when it cannot be read.
 */
export function shortMoment(iso, now = new Date()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const other = d.getFullYear() !== now.getFullYear();
  return d.toLocaleString(LOCALE, { day: '2-digit', month: '2-digit', ...(other ? { year: 'numeric' } : {}), hour: '2-digit', minute: '2-digit' });
}

/**
 * The model of the map and when it was made, in one line ("DINOv2 ViT-S · 13/12 14:05").
 * @param {string} label The name of the model.
 * @param {string} finished When the map was finished.
 * @returns {string} The line.
 */
export function modelLine(label, finished) {
  return [label, shortMoment(finished)].filter(Boolean).join(' · ');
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
 * @param {string} [o.licence] The line with the licence of the model's weights: in the menu when it has other items, else on the bar.
 * @param {{label: string, reason?: string, disabled?: boolean, onclick?: () => void}[]} [o.items] Items of the
 *   menu, after the licence.
 * @param {{compute: (button: HTMLElement) => void, regroup: (button: HTMLElement) => void,
 *   openApp: () => void}} o.on What the buttons do.
 * @returns {HTMLElement} The bar.
 */
export function mapBar(o) {
  const items = [...(o.items || [])];
  const alone = !!o.licence && !items.length;   // the licence alone is no menu: it is written on the bar (#1635)
  if (o.licence && !alone) items.unshift({ label: t('sim.menu.licence'), reason: o.licence, disabled: true });
  return el('div', { class: 'map-bar' },
    el('div', { class: 'map-bar-tools' }, ...(o.left || [])),
    el('div', { class: 'map-bar-end' },
      o.model ? el('span', { class: 'map-bar-model', id: 'sim-model-line' }, o.model) : null,
      o.grouping ? el('span', { class: 'map-bar-model', id: 'sim-grouping-line', title: t('sim.grouping_label') }, o.grouping) : null,
      alone ? el('span', { class: 'map-bar-licence', id: 'sim-licence-line' }, o.licence) : null,
      el('button', { type: 'button', class: 'btn', id: 'sim-recompute', disabled: o.busy || o.few, onclick: (e) => o.on.compute(e.currentTarget) }, t('sim.recompute')),
      el('button', { type: 'button', class: 'btn', id: 'sim-regroup', disabled: o.busy, 'aria-describedby': o.busy ? 'sim-regroup-reason' : null, onclick: (e) => o.on.regroup(e.currentTarget) }, t('sim.regroup')),
      o.busy ? null : fiftyoneButton(el('button', { type: 'button', class: 'btn ghost', id: 'sim-fiftyone', onclick: o.on.openApp }, t('sim.open_fo'))),
      items.length ? menuButton('more', t('sim.menu'), () => items, 'map-bar-menu') : null));
}
