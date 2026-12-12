// @ts-check
/* The list of the clusters beside the similarity map (#1289): one button per cluster, then the images without one,
 * each picking its scope, as the map does. One Tab stop; the arrow keys move between the rows. */
import { ALL, NONE, clusterScope, scopeChoices, scopeGroup, scopeSwatch } from './cluster_scope.js';
import { el } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';

/**
 * The panel of the clusters: its title and one row per cluster (with the thumbnail of its typical image), then the
 * images without one.
 * @param {{projectId: number, info: import('./cluster_scope.js').ScopeInfo, typical: Map<number, string>,
 *   onPick: (scope: string) => void}} o The project, the sizes on the map, the typical image of each cluster and what
 *   a row does (the scope it picks; the scope already picked gives every image again).
 * @returns {HTMLElement} The panel (draw its state with markRows).
 */
export function clusterList(o) {
  const choices = scopeChoices(o.info).filter((c) => c.value !== ALL);
  const list = el('ul', { class: 'sim-rows', 'aria-label': t('scope.clusters'), onkeydown: moveFocus },
    ...choices.map((c) => el('li', { class: `sim-row${c.count === 0 ? ' is-zero' : ''}`, 'data-scope': c.value },
      el('button', {
        type: 'button', class: 'sim-row-main', 'aria-pressed': 'false', tabindex: '-1',
        'aria-label': `${c.label}, ${tn('sim.images_n', c.count)}`,
        onclick: (e) => o.onPick(e.currentTarget.getAttribute('aria-pressed') === 'true' ? ALL : c.value),
      },
      scopeSwatch(c.value),
      thumb(o, c.value),
      el('span', { class: 'sim-row-name' }, c.label),
      el('span', { class: 'sim-row-count' }, num(c.count))))));
  return el('section', { class: 'sim-panel' },
    el('div', { class: 'sim-panel-head' }, el('h4', null, t('scope.clusters')), el('span', { class: 'count' }, num(choices.length))),
    el('div', { class: 'sim-panel-body' }, list));
}

/** The thumbnail of the typical image of a cluster (decorative: the row says the cluster). */
function thumb(o, scope) {
  const id = scope === NONE ? null : o.typical.get(/** @type {number} */ (scopeGroup(scope)));
  return id ? el('img', { class: 'sim-row-thumb', src: `/api/projects/${o.projectId}/images/${id}/thumb`, alt: '', loading: 'lazy', width: '28', height: '28' }) : null;
}

/**
 * Marks the scope picked and the group under the pointer of the map on the rows (without drawing them again, so the
 * focus stays). The picked row, else the first, is the Tab stop.
 * @param {HTMLElement} panel The panel of clusterList.
 * @param {string} scope The scope in use.
 * @param {number|null} hover The group under the pointer (-1: without a group; null: none).
 */
export function markRows(panel, scope, hover) {
  const hovered = hover == null ? '' : hover === -1 ? NONE : clusterScope(hover);
  const rows = [...panel.querySelectorAll('.sim-row')];
  const stop = rows.find((r) => r.getAttribute('data-scope') === scope) || rows[0];
  for (const row of rows) {
    const value = row.getAttribute('data-scope');
    const button = /** @type {HTMLElement} */ (row.querySelector('.sim-row-main'));
    row.classList.toggle('is-selected', value === scope);
    row.classList.toggle('is-hover', value === hovered);
    button.setAttribute('aria-pressed', String(value === scope));
    button.setAttribute('tabindex', row === stop ? '0' : '-1');
  }
}

/** The arrow keys move the focus between the rows (and the Tab stop with it); Home and End go to the ends. */
function moveFocus(e) {
  const buttons = /** @type {HTMLElement[]} */ ([.../** @type {HTMLElement} */ (e.currentTarget).querySelectorAll('.sim-row-main')]);
  const at = buttons.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 }[e.key];
  if (next == null || at < 0 || !buttons[next]) return;
  e.preventDefault();
  buttons[at].setAttribute('tabindex', '-1');
  buttons[next].setAttribute('tabindex', '0');
  buttons[next].focus();
}
