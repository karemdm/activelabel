// @ts-check
/* The row of status chips under the header, as in Continuous Learning ("To label · Review · Labeled", then "All"): it
 * replaces the filter menu of the queue and the "Annotate | Review" switch. A chip that filters the queue is a toggle
 * button; a chip that opens the other screen is a link (the review of pre-annotations, which ActiveLabel has more);
 * the chip of the screen on view is marked current. Each chip shows its count when it is known. */
import { el, fill } from '../../shell/dom.js';
import { num } from '../../shell/i18n.js';
import { FILTERS } from './annotator_queue.js';

/**
 * A chip: a filter of the queue (`pressed`), a link to another screen (`href`; null when there is nothing there) or
 * the screen on view (`current`; without a count it shows its name only).
 * @typedef {{id: string, text: string, count?: number|null, pressed?: boolean, href?: string|null, current?: boolean}} Chip
 */

/**
 * The element of a chip.
 * @param {Chip} chip The chip.
 * @param {(id: string) => void} onFilter What a filter chip does.
 * @returns {HTMLElement} A button, a link or a span.
 */
export function chipElement(chip, onFilter) {
  const text = el('span', { class: 'annot-chip-text' }, chip.text);
  const data = { 'data-chip': chip.id };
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
  return el('button', { type: 'button', class: `annot-chip${chip.pressed ? ' is-on' : ''}`, 'aria-pressed': String(Boolean(chip.pressed)), onclick: () => onFilter(chip.id), ...data }, ...parts);
}

/**
 * A group of chips of its own level, with a title in front (the filters of the review queue next to the status chips, #3547).
 * @typedef {{title: string, chips: Chip[]}} TitledGroup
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
  return Array.isArray(group) ? joined : el('div', { class: 'annot-chip-sub', role: 'group', 'aria-label': group.title }, el('span', { class: 'annot-chip-title' }, group.title), joined);
}

/**
 * Makes the row of chips.
 * @param {{label: string, onFilter: (id: string) => void}} o The name of the row and what a filter chip does.
 * @returns {{element: HTMLElement, update: (groups: (Chip[]|TitledGroup)[]) => void}} The row and its redraw: groups of
 *   chips, each group drawn as one joined control; a titled group is set apart by its title.
 */
export function chipRow(o) {
  const element = el('div', { class: 'annot-chips', role: 'group', 'aria-label': o.label });
  return {
    element,
    update(groups) {
      const focused = /** @type {HTMLElement|null} */ (element.contains(document.activeElement) ? document.activeElement : null)?.dataset?.chip ?? null;
      fill(element, ...groups.map((group) => groupElement(group, o.onFilter)));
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
