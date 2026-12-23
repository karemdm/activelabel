// @ts-check
/* Drawing a new box on the shape layer (#1424): the Box tool. A drag from one corner to the opposite one draws it; a
 * click that does not move starts the box there and the next click ends it (two clicks), with the box following the
 * pointer in between. Esc lets the box in progress go. The box in progress is a dashed outline on the `suggestions`
 * layer, in image units, so it stays right at any zoom. A box under the minimum size is dropped like a stray click.
 * The corners are read against the frame of the image as it is on screen. What is drawn is handed to `done` as a
 * relative box; shape_editor.js adds it to the labels. The same pattern fits the next tools (keypoints, polygons):
 * a module with `down`, `move`, `up` and `cancel`. */
import { el, fill } from '../../../shell/dom.js';
import { clamp } from '../../../shell/numbers.js';
import { boxBetween, isDrawable } from './box_geometry.js';
import { DRAG_SLOP } from './shape_drag.js';

/**
 * A box being drawn.
 * @typedef {{from: {x: number, y: number}, to: {x: number, y: number}, start: {x: number, y: number}, pointer: number,
 *   moved: boolean, anchored: boolean}} Draft
 */

/**
 * The place of an event on the image, relative.
 * @param {{clientX: number, clientY: number}} event The pointer event.
 * @param {HTMLElement|undefined} layer A layer, which has the frame of the image.
 * @returns {{x: number, y: number}|null} The point (kept on the image), or null while the frame has no size.
 */
export function pointOnImage(event, layer) {
  const frame = layer?.getBoundingClientRect();
  if (!frame || !(frame.width > 0 && frame.height > 0)) return null;
  return { x: clamp((event.clientX - frame.left) / frame.width, 0, 1), y: clamp((event.clientY - frame.top) / frame.height, 0, 1) };
}

/**
 * The drawing of boxes on a canvas.
 * @param {object} o What it works on.
 * @param {{layer: (name: string) => HTMLElement|undefined, element: HTMLElement}} o.canvas The canvas.
 * @param {() => {width?: number, height?: number}|null} o.size The image in pixels.
 * @param {(box: import('./box_geometry.js').Box) => void} o.done Told the box that was drawn.
 * @returns {{down: (event: PointerEvent) => boolean, move: (event: PointerEvent) => void, up: (event: PointerEvent) => void,
 *   cancel: () => boolean, active: () => boolean}} The drawing: each pointer function says (down) whether it took the
 *   press; `cancel` says whether a box was in progress.
 */
export function createDrawer({ canvas, size, done }) {
  /** @type {Draft|null} */
  let draft = null;
  const layer = () => canvas.layer('suggestions');
  const outline = () => {
    const place = draft ? boxBetween(draft.from, draft.to) : null;
    if (!place) { const l = layer(); if (l) fill(l); return; }
    const style = `left:${place[0] * 100}%;top:${place[1] * 100}%;width:${place[2] * 100}%;height:${place[3] * 100}%`;
    const l = layer();
    if (l) fill(l, el('div', { class: 'shape-draft', style, 'aria-hidden': 'true' }));
  };
  const end = () => { draft = null; outline(); };
  const finish = () => {
    const box = draft ? boxBetween(draft.from, draft.to) : null;
    end();
    if (box && isDrawable(box, size())) done(box);
  };
  return {
    active: () => draft !== null,
    down(event) {
      if (event.button !== 0) return false;
      const at = pointOnImage(event, canvas.layer('labels'));
      if (!at) return false;
      if (draft?.anchored) { draft.to = at; finish(); return true; }
      draft = { from: at, to: at, start: { x: event.clientX, y: event.clientY }, pointer: event.pointerId, moved: false, anchored: false };
      /** @type {HTMLElement} */ (event.target).setPointerCapture?.(event.pointerId);
      return true;
    },
    move(event) {
      if (!draft || (!draft.anchored && draft.pointer !== event.pointerId)) return;
      draft.moved = draft.moved || Math.hypot(event.clientX - draft.start.x, event.clientY - draft.start.y) > DRAG_SLOP;
      const at = pointOnImage(event, canvas.layer('labels'));
      if (at && (draft.moved || draft.anchored)) { draft.to = at; outline(); }
    },
    up(event) {
      if (!draft || draft.anchored || draft.pointer !== event.pointerId) return;
      if (draft.moved) finish();
      else draft.anchored = true; // a click: the box starts here, the next click ends it
    },
    cancel() {
      const was = draft !== null;
      end();
      return was;
    },
  };
}
