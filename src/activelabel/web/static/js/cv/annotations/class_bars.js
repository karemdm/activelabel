// @ts-check
/* The bars of the Annotations step: how many labels each class (or each value of an attribute) has. */
import { el, fill } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/** The images each class should have at least (the goal of Continuous Learning, #3224). */
export const CLASS_GOAL = 10;
const BARS_SHOWN = 8;
const BARS_SEARCH_FROM = 12;

/**
 * A list of bars, one per class (or attribute value), with its search and "see all".
 * @typedef {object} ClassBars
 * @property {{name: string, count: number}[]} classes The bars.
 * @property {string} title The title of the list.
 * @property {((name: string) => string)|null} colourOf The color of a bar; null keeps the accent.
 * @property {number} max The biggest count, the full width of a bar.
 * @property {boolean} all Whether every bar shows (else the biggest few).
 * @property {string} query The search, in lower case.
 * @property {HTMLElement} list The bars.
 * @property {HTMLElement} more The "see all" / "show less" button.
 * @property {HTMLInputElement} search The search field.
 */

/** A list of bars, one per class (or value), the biggest few first, with a search and "see all" when there are many.
 *  @param {{name: string, count: number}[]} classes The bars.
 *  @param {string} [title] The title of the list.
 *  @param {((name: string) => string)|null} [colourOf] The color of a bar; null keeps the accent.
 *  @returns {HTMLElement} The list. */
export function classBars(classes, title = t('ann.classes_title'), colourOf = null) {
  /** @type {ClassBars} */
  const bars = {
    classes, title, colourOf,
    max: Math.max(1, ...classes.map((c) => c.count || 0)),
    all: false,
    query: '',
    list: el('ul', { class: 'bars' }),
    more: null,
    search: null,
  };
  bars.more = el('button', { type: 'button', class: 'btn small', onclick: () => { bars.all = !bars.all; drawBars(bars); } });
  bars.search = /** @type {HTMLInputElement} */ (el('input', { type: 'search', class: 'bars-search', placeholder: t('ann.classes_search'), 'aria-label': t('ann.classes_search'), oninput: (e) => { bars.query = e.target.value.trim().toLowerCase(); drawBars(bars); } }));
  bars.search.hidden = classes.length <= BARS_SEARCH_FROM;
  drawBars(bars);
  return el('div', { class: 'class-bars' }, el('div', { class: 'row-between' }, el('h4', null, bars.title), bars.search), bars.list, bars.more);
}

/** @param {ClassBars} bars */
function drawBars(bars) {
  const found = bars.query ? bars.classes.filter((c) => c.name.toLowerCase().includes(bars.query)) : bars.classes;
  const shown = bars.query || bars.all ? found : found.slice(0, BARS_SHOWN);
  fill(bars.list, ...shown.map((c) =>
    el('li', null,
      el('span', { class: 'bar-label', title: c.name, translate: 'no' }, c.name),
      el('span', { class: 'bar-track' }, el('span', { class: 'bar-fill', style: `width:${Math.round(((c.count || 0) / bars.max) * 100)}%${bars.colourOf ? `;background:${bars.colourOf(c.name)}` : ''}` })),
      el('span', { class: 'bar-value' }, num(c.count || 0)))),
    found.length ? null : el('li', { class: 'muted' }, t('ann.no_classes')));
  bars.more.hidden = !!bars.query || bars.classes.length <= BARS_SHOWN;
  bars.more.textContent = bars.all ? t('ann.show_less') : t('ann.show_all', { n: num(bars.classes.length) });
}

/**
 * The classes with fewer images than the goal (a class without images counts 0).
 * @param {string[]} classes The classes of the project.
 * @param {Object<string, number>} imagesPerClass How many images have each class.
 * @param {number} [goal] The images wanted per class.
 * @returns {string[]} The classes under the goal, in the order of the project.
 */
export function classesUnderGoal(classes, imagesPerClass, goal = CLASS_GOAL) {
  return classes.filter((name) => (imagesPerClass[name] || 0) < goal);
}
