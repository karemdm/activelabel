// @ts-check
/* The pointer part of box editing (#1423): what a pointerdown on the shape layer grabs (a box to move, or a handle
 * of the selected box to resize) and where the box is while the pointer moves. Distances are read against the frame
 * of the image as it is on screen, so they stay right at any zoom. shape_editor.js draws and hands over the result. */
import { moveBox, resizeBox } from './box_geometry.js';

/** How far a pointer goes, in screen pixels, before a press becomes a drag (a click only selects). */
export const DRAG_SLOP = 3;

/**
 * A drag in progress.
 * @typedef {{kind: 'move'|'resize', place: number, handle: string|null, from: number[], box: number[], x: number,
 *   y: number, width: number, height: number, pointer: number, moved: boolean}} Drag
 */

/**
 * What a pointerdown grabs: a handle of the selected box, or a box (to move it); nothing for another button, a read
 * only layer, or a press beside the shapes.
 * @param {{editable: boolean, selected: number|null, labels: Array<{bbox?: number[]|null}>,
 *   canvas: {layer: (name: string) => HTMLElement|undefined}}} s The state of the editor.
 * @param {PointerEvent} event The pointerdown.
 * @returns {Drag|null} The drag, or null.
 */
export function startDrag(s, event) {
  if (!s.editable || event.button !== 0) return null;
  const target = /** @type {HTMLElement} */ (event.target);
  const handle = target.closest?.('.shape-handle');
  const node = target.closest?.('.shape-box');
  const place = handle ? s.selected : node ? Number(/** @type {HTMLElement} */ (node).dataset.place) : null;
  const from = place === null ? null : s.labels[place]?.bbox;
  if (place === null || !from) return null;
  const frame = s.canvas.layer('labels')?.getBoundingClientRect();
  if (!frame || !(frame.width > 0 && frame.height > 0)) return null;
  return {
    kind: handle ? 'resize' : 'move', place, handle: handle ? /** @type {HTMLElement} */ (handle).dataset.handle || null : null, from: [...from], box: [...from],
    x: event.clientX, y: event.clientY, width: frame.width, height: frame.height, pointer: event.pointerId, moved: false,
  };
}

/**
 * Where the box of a drag is now.
 * @param {Drag} drag The drag.
 * @param {{clientX: number, clientY: number}} event The pointermove.
 * @param {{w: number, h: number}} min The smallest box side (relative).
 * @returns {Drag} The drag with `box` and `moved` updated (the box stays where it was until the pointer went past the
 *   slop).
 */
export function dragTo(drag, event, min) {
  const px = event.clientX - drag.x;
  const py = event.clientY - drag.y;
  const moved = drag.moved || Math.hypot(px, py) > DRAG_SLOP;
  if (!moved) return drag;
  const dx = px / drag.width;
  const dy = py / drag.height;
  const box = drag.kind === 'resize' && drag.handle ? resizeBox(/** @type {any} */ (drag.from), drag.handle, dx, dy, min) : moveBox(/** @type {any} */ (drag.from), dx, dy);
  return { ...drag, box, moved };
}
