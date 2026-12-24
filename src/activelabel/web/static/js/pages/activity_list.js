// @ts-check
/* The list of the Activity page (#1597): it keeps one <ul> and brings it up to date line by line, keyed by the job
 * id. A row whose line did not change stays as it is, one that changed is patched (status, bar, percentage) and
 * only a job that came or left adds or removes a row, so the focus on a link or a menu button survives the 3 s
 * reads of the queue and the aria-live of the page has nothing to read again. */
import { el } from '../shell/dom.js';
import { jobRow, patchRow, rowSig } from './activity_rows.js';

/**
 * A new list element for the rows.
 * @returns {HTMLUListElement} An empty `ul.act-list`.
 */
export const newList = () => /** @type {HTMLUListElement} */ (el('ul', { class: 'plain act-list' }));

/**
 * Brings a list up to date with some lines: new rows are made, changed ones patched, gone ones removed, and the rows
 * are only moved when their order is not the one of the lines.
 * @param {HTMLElement} list The `ul` made by newList.
 * @param {object[]} lines The lines to show, in order (each with an `id`).
 * @param {(line: object) => (() => object[])} itemsOf Gives the lazy menu entries of a line.
 * @param {(line: object) => (() => void)} openOf Gives what opens the details of a line.
 * @returns {void}
 */
export function syncList(list, lines, itemsOf, openOf) {
  const old = new Map([...list.children].map((li) => [/** @type {HTMLElement} */ (li).dataset.job, /** @type {HTMLElement} */ (li)]));
  const keep = new Set(lines.map((line) => String(line.id)));
  old.forEach((li, id) => { if (!keep.has(String(id))) li.remove(); });
  let cursor = list.firstElementChild;
  for (const line of lines) {
    let li = old.get(String(line.id));
    if (!li) li = jobRow(line, itemsOf(line), openOf(line));
    else if (li.dataset.sig !== rowSig(line)) patchRow(li, line, itemsOf(line));
    if (li !== cursor) list.insertBefore(li, cursor);
    else cursor = cursor.nextElementSibling;
  }
}
