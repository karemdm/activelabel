// @ts-check
/* The tabs of the side panel of the annotator (#1661), as in Continuous Learning (components/label-tabs.js): Classes,
 * Shapes (only for the types with shapes on the image) and Info. A real tab list: the arrows, Home and End move between
 * the tabs, only the panel of the chosen tab is shown, and a tab can carry a count ("Shapes 3"). The tab chosen is kept
 * in the browser, so the next image and the next visit open on it. */
import { el, fill } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { readItem, writeItem } from '../../shell/storage.js';

/** Where the tab chosen is kept. */
export const TAB_KEY = 'al-annotator-tab';

/**
 * A tab.
 * @typedef {{id: string, text: string, panel: HTMLElement, count?: () => number}} PanelTab
 */

/**
 * The tab an arrow, Home or End goes to.
 * @param {string[]} ids The tabs, in order.
 * @param {string} current The tab now.
 * @param {string} key The `event.key`.
 * @returns {string|undefined} The tab to show, or undefined for another key.
 */
export function tabForKey(ids, current, key) {
  const at = ids.indexOf(current);
  if (key === 'ArrowRight') return ids[(at + 1) % ids.length];
  if (key === 'ArrowLeft') return ids[(at - 1 + ids.length) % ids.length];
  if (key === 'Home') return ids[0];
  if (key === 'End') return ids[ids.length - 1];
  return undefined;
}

/**
 * Draws which tab is chosen, and the counts.
 * @param {{tabs: PanelTab[], buttons: Map<string, HTMLElement>, current: string}} s The tabs, their buttons and the tab chosen.
 */
function paint(s) {
  for (const tab of s.tabs) {
    const chosen = tab.id === s.current;
    const button = /** @type {HTMLElement} */ (s.buttons.get(tab.id));
    button.setAttribute('aria-selected', String(chosen));
    button.tabIndex = chosen ? 0 : -1;
    const count = tab.count?.() ?? 0;
    fill(button, t(tab.text), count ? el('span', { class: 'annot-tab-count' }, num(count)) : null);
    tab.panel.hidden = !chosen;
  }
}

/**
 * Makes the tabs.
 * @param {object} o The tabs, the one shown first and where the choice is kept.
 * @param {PanelTab[]} o.tabs The tabs, in order (`text`: the key of the name; `count`: the number after it, none for 0).
 * @param {string} [o.start] The tab shown before the person picks one (default: the first).
 * @param {import('../../shell/storage.js').Store} [o.storage] Where the choice is kept (default: localStorage).
 * @returns {{element: HTMLElement, refresh: () => void, select: (id: string) => void}} The tab list, `refresh` (draws
 *   the counts again) and `select` (shows a tab for the screen, without keeping it as the person's choice).
 */
export function createPanelTabs({ tabs, start = undefined, storage = undefined }) {
  const kept = readItem(TAB_KEY, null, storage);
  const first = tabs.some((tab) => tab.id === start) ? /** @type {string} */ (start) : tabs[0].id;
  const s = { tabs, buttons: new Map(), current: tabs.some((tab) => tab.id === kept) ? /** @type {string} */ (kept) : first };
  const show = (/** @type {string} */ id, byPerson = false) => {
    if (!s.buttons.has(id)) return;
    s.current = id;
    paint(s);
    if (!byPerson) return;
    writeItem(TAB_KEY, id, storage);
    s.buttons.get(id)?.focus();
  };
  const list = el('div', { class: 'annot-tabs', role: 'tablist', 'aria-label': t('annotator.panel') });
  for (const tab of tabs) {
    const button = el('button', { type: 'button', role: 'tab', class: 'annot-tab', id: `annot-tabbtn-${tab.id}`, 'aria-controls': `annot-tab-${tab.id}`, onclick: () => show(tab.id, true) });
    Object.assign(tab.panel, { id: `annot-tab-${tab.id}` });
    tab.panel.setAttribute('role', 'tabpanel');
    tab.panel.setAttribute('aria-labelledby', button.id);
    s.buttons.set(tab.id, button);
    list.append(button);
  }
  list.addEventListener('keydown', (event) => {
    const next = tabForKey(tabs.map((tab) => tab.id), s.current, event.key);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();   // the arrows here move between the tabs, not through the queue
    show(next, true);
  });
  paint(s);
  return { element: list, refresh: () => paint(s), select: (id) => show(id) };
}
