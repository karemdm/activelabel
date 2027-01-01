// @ts-check
/* Esc in the Curation and Explore steps (#1334): it discards the group being drawn on the map, then clears the images
 * picked on the map (#1406) and, when none are picked, the selection of the grid. */

/** Whether the key press belongs to something else: a text field being typed in (not a checkbox or radio), a menu or a dialog that Esc closes. */
export function busy(e) {
  const target = /** @type {HTMLElement|null} */ (e.target);
  if (target && target.closest && target.closest('input:not([type=checkbox], [type=radio]), textarea, select, [contenteditable], dialog, [role="dialog"], [role="menu"]')) return true;
  return !!document.querySelector('dialog[open], [aria-modal="true"]');
}

/**
 * Makes Esc clear the selection of the grid while the focus is in the panel.
 * @param {{node: HTMLElement, grid: {selected: Set<string>, setSelected: (ids: string[]) => void},
 *   map?: {drawing: () => boolean, cancelDraw: () => void, selected?: () => boolean, clearSelection?: () => void}}} o The
 *   panel of the step, its grid and the map of the step, if it has one (the images picked on the map go before those of
 *   the grid).
 */
export function clearOnEscape(o) {
  o.node.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || busy(e)) return;
    if (o.map && o.map.drawing()) { e.preventDefault(); o.map.cancelDraw(); return; }
    if (o.map && o.map.selected?.()) { e.preventDefault(); o.map.clearSelection?.(); return; }
    if (o.grid.selected.size) { e.preventDefault(); o.grid.setSelected([]); }
  });
}
