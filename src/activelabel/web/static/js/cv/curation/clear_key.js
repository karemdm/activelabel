// @ts-check
/* Esc in the Curation and Explore steps (#1334): it discards the group being drawn on the map, then clears the images
 * picked on the map (#1406) and, when none are picked, the selection of the grid. */

/**
 * Whether an Esc belongs to something else: a text field being typed in (not a checkbox or radio), or a dialog or a
 * menu that is open and that Esc closes first. The gallery of Images asks the same (#4426).
 * @param {KeyboardEvent} e The key press.
 * @returns {boolean} True when the selection must be left alone.
 */
export function escapeTaken(e) {
  const target = /** @type {HTMLElement|null} */ (e.target);
  if (target && target.closest && target.closest('input:not([type=checkbox], [type=radio]), textarea, select, [contenteditable], dialog, [role="dialog"], [role="menu"]')) return true;
  return !!document.querySelector('dialog[open], [aria-modal="true"], [aria-haspopup][aria-expanded="true"]');
}

/**
 * @typedef {{node: HTMLElement, grid: {selected: Set<string>, setSelected: (ids: string[]) => void},
 *   map?: {drawing: () => boolean, cancelDraw: () => void, selected?: () => boolean, clearSelection?: () => void}}} EscapePanel
 */

/** The panels Esc clears, by their node: one listener on the page serves them all (#4470). */
const panels = /** @type {Map<HTMLElement, EscapePanel>} */ (new Map());

/**
 * Makes Esc clear the selection of the grid from anywhere on the page, as the gallery of Images does (#4426). It
 * leaves alone a text field, an open dialog or menu (Esc closes that first), a key something already took and a hidden
 * panel. One listener on the page serves every panel; a panel that left the page is dropped when another one comes
 * and at the next key, so a panel mounted again never adds a listener (#4470).
 * @param {EscapePanel} o The panel of the step, its grid and the map of the step, if it has one (the images picked on
 *   the map go before those of the grid).
 */
export function clearOnEscape(o) {
  for (const node of [...panels.keys()]) if (!node.isConnected) panels.delete(node);
  panels.set(o.node, o);
  document.addEventListener('keydown', onPageKey);   // the same function: added once
}

/**
 * Esc on the page: each panel on it clears what it has.
 * @param {KeyboardEvent} e The key press.
 */
function onPageKey(e) {
  for (const [node, o] of panels) {
    if (!node.isConnected) panels.delete(node);
    else clearPanel(o, e);
  }
  if (!panels.size) document.removeEventListener('keydown', onPageKey);
}

/**
 * Esc on one panel: the drawing first, then the picks on the map, then the selection of the grid.
 * @param {EscapePanel} o The panel.
 * @param {KeyboardEvent} e The key press.
 */
function clearPanel(o, e) {
  if (e.key !== 'Escape' || e.defaultPrevented || o.node.closest('[hidden]') || escapeTaken(e)) return;
  if (o.map && o.map.drawing()) { e.preventDefault(); o.map.cancelDraw(); return; }
  if (o.map && o.map.selected?.()) { e.preventDefault(); o.map.clearSelection?.(); return; }
  if (o.grid.selected.size) { e.preventDefault(); o.grid.setSelected([]); }
}
