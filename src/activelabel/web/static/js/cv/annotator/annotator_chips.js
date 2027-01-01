// @ts-check
/* The row of status chips under the header, as in Continuous Learning (components/review/review-filter.js): three
 * segments "Not annotated · Review · Annotated", under Annotated the states All · Complete · No object (images of
 * shapes) and "Show all" at the end (#4076). It replaces the filter menu of the queue and the "Annotate | Review"
 * switch. A chip that filters the queue is a toggle button; a chip that opens the other screen is a link (the review
 * of pre-annotations, which ActiveLabel has more); the chip of the screen on view is marked current. Each chip shows
 * its count when it is known. */
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { FILTERS } from './annotator_queue.js';

/** The states under "Annotated" (filters of the queue), and the chip that shows them all: `done`. */
export const STATES = ['done', 'complete', 'empty'];

/**
 * A chip: a filter of the queue (`pressed`), a link to another screen (`href`; null when there is nothing there) or
 * the screen on view (`current`; without a count it shows its name only).
 * A chip may carry a hint (`title`), the filter it sets when it is not its id (`filter`), and `end` for the action set
 * at the end of the row ("Show all").
 * @typedef {{id: string, text: string, count?: number|null, pressed?: boolean, href?: string|null, current?: boolean, title?: string, filter?: string, end?: boolean}} Chip
 */

/**
 * The element of a chip.
 * @param {Chip} chip The chip.
 * @param {(id: string) => void} onFilter What a filter chip does.
 * @returns {HTMLElement} A button, a link or a span.
 */
export function chipElement(chip, onFilter) {
  const text = el('span', { class: 'annot-chip-text' }, chip.text);
  const data = { 'data-chip': chip.id, ...(chip.title ? { title: chip.title } : {}) };
  if (chip.current && chip.count === undefined) return el('span', { class: 'annot-chip is-on', 'aria-current': 'page', ...data }, text);   // the screen on view, named only
  const parts = [text,
    chip.count === undefined || chip.count === null
      ? el('span', { class: 'annot-chip-n is-pending', 'aria-hidden': 'true' }, '00')   // the room of a count still being read: the row keeps its width when it comes (#3426)
      : el('span', { class: 'annot-chip-n' }, num(chip.count))];
  if (chip.current) return el('span', { class: 'annot-chip is-on', 'aria-current': 'page', ...data }, ...parts);
  if (chip.href !== undefined) {
    return chip.href === null
      ? el('span', { class: 'annot-chip', 'aria-disabled': 'true', ...data }, ...parts)
      : el('a', { class: 'annot-chip', href: chip.href, ...data }, ...parts);
  }
  return el('button', { type: 'button', class: `annot-chip${chip.pressed ? ' is-on' : ''}${chip.end ? ' annot-everything' : ''}`, 'aria-pressed': String(Boolean(chip.pressed)), onclick: () => onFilter(chip.filter ?? chip.id), ...data }, ...parts);
}

/**
 * A group of chips of its own level, with a title in front (the filters of the review queue next to the status chips,
 * #3547); a `quiet` group names its title to a screen reader only (the states under Annotated, as Continuous Learning).
 * @typedef {{title: string, chips: Chip[], quiet?: boolean}} TitledGroup
 */

/**
 * The element of a group: its chips joined in one control, and the title of a titled group before them, set apart.
 * @param {Chip[]|TitledGroup} group The chips, or the chips with a title.
 * @param {(id: string) => void} onFilter What a filter chip does.
 * @returns {HTMLElement} The group.
 */
function groupElement(group, onFilter) {
  const chips = Array.isArray(group) ? group : group.chips;
  const joined = el('div', { class: 'annot-chip-group' }, ...chips.map((chip) => chipElement(chip, onFilter)));
  if (Array.isArray(group)) return joined;
  return el('div', { class: 'annot-chip-sub', role: 'group', 'aria-label': group.title }, group.quiet ? null : el('span', { class: 'annot-chip-title' }, group.title), joined);
}

/**
 * Makes the row of chips.
 * @param {{label: string, onFilter: (id: string) => void, extra?: HTMLElement}} o The name of the row, what a filter chip
 *   does and a control kept at each redraw before the last group, the action that ends the row (the menu Order, #4075).
 * @returns {{element: HTMLElement, update: (groups: (Chip[]|TitledGroup)[]) => void, say: (text: string) => void}} The
 *   row, its redraw (groups of chips, each group drawn as one joined control; a titled group is set apart by its title)
 *   and what it says to a screen reader ("Complete, 45 images.").
 */
export function chipRow(o) {
  const element = el('div', { class: 'annot-chips', role: 'group', 'aria-label': o.label });
  const live = el('span', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });   // its own region: the image's announcement does not cover it
  return {
    element,
    say(text) { live.textContent = text; },
    update(groups) {
      const focused = /** @type {HTMLElement|null} */ (element.contains(document.activeElement) ? document.activeElement : null)?.dataset?.chip ?? null;
      const drawn = groups.map((group) => groupElement(group, o.onFilter));
      if (o.extra) drawn.splice(Math.max(1, drawn.length - 1), 0, o.extra);
      fill(element, ...drawn, live);
      if (focused) /** @type {HTMLElement|null} */ (element.querySelector(`[data-chip="${focused}"]`))?.focus({ preventScroll: true });   // a redraw keeps the chip in use
    },
  };
}

/**
 * The address of the annotate screen with a filter of its queue.
 * @param {string} href The address now.
 * @param {string} filter The filter (`all` too: it is kept, #3419).
 * @returns {string} The address, path and query.
 */
export function withFilter(href, filter) {
  const url = new URL(href);
  url.searchParams.delete('mode');
  url.searchParams.set('filter', filter);   // also `all`: without a filter the screen opens on "Not annotated" (#3419)
  url.searchParams.delete('image');
  return `${url.pathname}${url.search}`;
}

/**
 * The address now with the filter of the queue kept in it (a reload shows the same images).
 * @param {string} href The address now.
 * @param {string} filter The filter (`all` too: it is kept, #3419).
 * @returns {string} The address, path, query and hash.
 */
export function keepFilter(href, filter) {
  const url = new URL(href);
  url.searchParams.set('filter', filter);   // also `all`: without a filter the screen opens on "Not annotated" (#3419)
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The filter of the queue the address asks for (a link of the review screen opens "Not annotated" or "Annotated").
 * @param {string} search The query of the address.
 * @returns {string} One of `FILTERS`, `all` when none is asked (the screen may then open on `todo`, see
 *   `opensOnTodo` in pages/annotator.js).
 */
export function startFilter(search) {
  const asked = new URLSearchParams(search).get('filter') ?? 'all';
  return FILTERS.includes(asked) ? asked : 'all';
}

/**
 * The segment a filter belongs to: a state under Annotated belongs to `done`.
 * @param {string} filter The filter of the queue.
 * @returns {string} The segment (`todo`, `done`), or the filter itself (`all`, `issues`).
 */
export const segmentOf = (filter) => (STATES.includes(filter) ? 'done' : filter);

/**
 * The filter after a chip is pressed, as Continuous Learning: the segment on view pressed again shows everything, a
 * state under Annotated is chosen (pressed again it stays), and "Show all" shows everything.
 * @param {string} now The filter now.
 * @param {string} pressed The filter of the chip pressed (`state:<filter>` for a state under Annotated).
 * @returns {string} The filter to show.
 */
export function nextFilter(now, pressed) {
  if (pressed.startsWith('state:')) return pressed.slice(6);
  if (pressed === 'all') return 'all';
  return pressed === segmentOf(now) ? 'all' : pressed;
}

/**
 * The chips of the annotate screen (#4076, as Continuous Learning): the three segments, the states under Annotated of
 * a project of shapes (All · Complete · No object, while Annotated is on), Problems once the curation checks flagged
 * an image, Geometry issues once the geometry checks flag a box or shape (#4079, as Continuous Learning), and "Show all"
 * at the end.
 * @param {object} o
 * @param {string} o.filter The filter now.
 * @param {{todo: number, done: number, empty: number, issues: number, geometry?: number, total: number}} o.counts The
 *   images of each chip.
 * @param {number|null} o.pending The images that wait for review (null while unknown).
 * @param {string} o.reviewHref The address of the review.
 * @param {boolean} o.shapes True for a project of shapes (a classification image always takes a class).
 * @returns {(Chip[]|TitledGroup)[]} The groups of chips.
 */
export function statusGroups({ filter, counts, pending, reviewHref, shapes }) {
  const segment = segmentOf(filter);
  const chip = (/** @type {string} */ id, /** @type {number} */ count) => ({ id, text: t(`annotator.filter_${id}`), count, pressed: segment === id });
  const done = { ...chip('done', counts.done), ...(shapes ? { title: t('annotator.done_hint') } : {}) };
  const state = (/** @type {string} */ id, /** @type {number} */ count) => ({ id: `state-${id}`, filter: `state:${id}`, text: t(`annotator.state_${id === 'done' ? 'all' : id}`), count, pressed: filter === id, ...(id === 'done' ? {} : { title: t(`annotator.state_hint_${id}`) }) });
  const states = shapes && segment === 'done';
  return [
    [chip('todo', counts.todo), { id: 'review', text: t('annotator.chip_review'), count: pending, href: pending ? reviewHref : null }, done],
    ...(states ? [{ title: t('annotator.state_group'), quiet: true, chips: [state('done', counts.done), state('complete', counts.done - counts.empty), state('empty', counts.empty)] }] : []),
    ...(counts.issues || filter === 'issues' ? [[chip('issues', counts.issues)]] : []),   // 0 until the checks ran: no chip that says "no problem" before
    ...(counts.geometry || filter === 'geometry' ? [[{ ...chip('geometry', counts.geometry ?? 0), title: t('annotator.filter_geometry_help') }]] : []),   // none flagged: no chip
    [{ id: 'all', text: t('annotator.filter_all'), count: counts.total, pressed: filter === 'all', end: true }],
  ];
}

/**
 * What a screen reader hears when a state under Annotated is chosen ("Complete, 45 images.").
 * @param {string} filter The state chosen (`done`, `complete`, `empty`).
 * @param {number} count Its images.
 * @returns {string} The sentence.
 */
export function stateSaid(filter, count) {
  const state = t(`annotator.state_${filter === 'done' ? 'all' : filter}`);
  return count === 0 ? t('annotator.state_live_zero', { state }) : tn('annotator.state_live', count, { state });
}
