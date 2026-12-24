// @ts-check
/* The list of the Trash (#2367): which deleted projects a search keeps, which page is shown, and the selection that the
 * bulk actions (restore, delete for good) work on. The Trash section (settings_trash.js) draws what these say. */

/** Deleted projects per page. */
export const TRASH_PAGE = 20;
/** The search appears from this many deleted projects (or while something is searched). */
export const SEARCH_FROM = 8;

/**
 * @typedef {{id: string, name: string}} Item A copy in the trash (more fields come with it).
 * @typedef {{query: string, page: number, picked: Set<string>}} View What the person chose in the list.
 */

/**
 * The projects whose name holds the text typed (any letter case, spaces at the ends ignored).
 * @template {Item} T
 * @param {T[]} items The copies in the trash.
 * @param {string} query What was typed.
 * @returns {T[]} The matches, in the same order.
 */
export function filterItems(items, query) {
  const text = query.trim().toLowerCase();
  return text ? items.filter((item) => item.name.toLowerCase().includes(text)) : items;
}

/**
 * The page asked for, kept inside the pages there are.
 * @template {Item} T
 * @param {T[]} found The projects that match.
 * @param {number} page The page asked for (0-based).
 * @returns {{rows: T[], page: number}} The projects of that page and the page shown.
 */
export function pageOf(found, page) {
  const last = Math.max(0, Math.ceil(found.length / TRASH_PAGE) - 1);
  const shown = Math.max(0, Math.min(page, last));
  return { rows: found.slice(shown * TRASH_PAGE, (shown + 1) * TRASH_PAGE), page: shown };
}

/**
 * Takes out of the selection what is no longer in the trash (it was restored, deleted or another tab did it).
 * @param {Set<string>} picked The selected ids (changed in place).
 * @param {Item[]} items The copies in the trash now.
 */
export function keepPicked(picked, items) {
  const present = new Set(items.map((item) => item.id));
  for (const id of [...picked]) if (!present.has(id)) picked.delete(id);
}

/**
 * Whether every project of the page shown is selected.
 * @param {Set<string>} picked The selected ids.
 * @param {Item[]} rows The projects of the page.
 * @returns {boolean} True when there is at least one and all are selected.
 */
export function allPicked(picked, rows) {
  return rows.length > 0 && rows.every((item) => picked.has(item.id));
}

/**
 * Selects or unselects the projects of the page shown.
 * @param {Set<string>} picked The selected ids (changed in place).
 * @param {Item[]} rows The projects of the page.
 * @param {boolean} on Whether to select them.
 */
export function pickPage(picked, rows, on) {
  for (const item of rows) {
    if (on) picked.add(item.id); else picked.delete(item.id);
  }
}
