// @ts-check
/* Zoom and pan of the image window (#864): the image and its annotations move together (one CSS transform on the
 * element that holds both), up to 8 times, with the wheel, a pinch, the buttons and the keys; a zoomed image is
 * dragged to move it. Nothing is edited: the window stays read only. */

/** The largest zoom: small objects can be looked at closely. */
export const MAX_ZOOM = 8;

/** One step of the buttons and the keys. */
export const ZOOM_STEP = 1.5;

/**
 * Keeps the image inside its frame: a zoomed image may not be dragged past its edges, and at 1x it is centered.
 * @param {{s: number, x: number, y: number}} v The view: scale and shift in pixels.
 * @param {number} w The width of the frame.
 * @param {number} h The height of the frame.
 * @returns {{s: number, x: number, y: number}} The view inside the frame.
 */
export function clampView(v, w, h) {
  const s = Math.min(MAX_ZOOM, Math.max(1, v.s));
  const minX = w - w * s;
  const minY = h - h * s;
  return { s, x: Math.min(0, Math.max(minX, v.x)), y: Math.min(0, Math.max(minY, v.y)) };
}

/**
 * The view zoomed by `factor` around a point of the frame, which stays under the pointer.
 * @param {{s: number, x: number, y: number}} v The view.
 * @param {number} factor More than 1 zooms in.
 * @param {number} cx The point, from the left of the frame.
 * @param {number} cy The point, from the top of the frame.
 * @param {number} w The width of the frame.
 * @param {number} h The height of the frame.
 * @returns {{s: number, x: number, y: number}} The new view.
 */
export function zoomAt(v, factor, cx, cy, w, h) {
  const s = Math.min(MAX_ZOOM, Math.max(1, v.s * factor));
  const k = s / v.s;
  return clampView({ s, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k }, w, h);
}

/**
 * The CSS transform of a view (the origin of the element is its top left corner).
 * @param {{s: number, x: number, y: number}} v The view.
 * @returns {string} The transform.
 */
export function transformOf(v) {
  return v.s === 1 ? '' : `translate(${v.x}px, ${v.y}px) scale(${v.s})`;
}

/**
 * Makes `target` zoomable inside `frame`: the wheel and a pinch zoom around the pointer, a drag moves a zoomed image.
 * @param {HTMLElement} frame The element that clips the image (it gets the pointer events).
 * @param {HTMLElement} target The element that holds the image and its annotations (it gets the transform).
 * @param {{onChange?: function({s: number, x: number, y: number}): void}} [o] Told after each change.
 * @returns {{zoomBy: function(number): void, fit: function(): void, view: function(): {s: number, x: number, y: number}}}
 *   The buttons and keys zoom around the center; fit goes back to the whole image.
 */
export function zoomable(frame, target, o = {}) {
  let v = { s: 1, x: 0, y: 0 };
  const pointers = new Map();
  let pinch = null;   // the distance between two fingers when the pinch started, and the view then

  const size = () => ({ w: frame.clientWidth || 1, h: frame.clientHeight || 1 });
  const set = (next) => {
    v = next;
    target.style.transform = transformOf(v);
    frame.classList.toggle('is-zoomed', v.s > 1);
    if (o.onChange) o.onChange(v);
  };
  const around = (factor, cx, cy) => { const { w, h } = size(); set(zoomAt(v, factor, cx, cy, w, h)); };
  const local = (e) => { const r = frame.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  frame.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = local(e);
    around(e.deltaY < 0 ? 1.2 : 1 / 1.2, p.x, p.y);
  }, { passive: false });
  frame.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, v, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
    }
    if (v.s > 1 || pointers.size === 2) frame.setPointerCapture?.(e.pointerId);
  });
  frame.addEventListener('pointermove', (e) => {
    const before = pointers.get(e.pointerId);
    if (!before) return;
    const now = local(e);
    pointers.set(e.pointerId, now);
    const { w, h } = size();
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      set(zoomAt(pinch.v, d / pinch.d, pinch.cx, pinch.cy, w, h));
    } else if (v.s > 1) {
      set(clampView({ s: v.s, x: v.x + now.x - before.x, y: v.y + now.y - before.y }, w, h));
    }
  });
  const up = (e) => { pointers.delete(e.pointerId); if (pointers.size < 2) pinch = null; };
  frame.addEventListener('pointerup', up);
  frame.addEventListener('pointercancel', up);

  return {
    zoomBy: (factor) => { const { w, h } = size(); around(factor, w / 2, h / 2); },
    fit: () => set({ s: 1, x: 0, y: 0 }),
    view: () => v,
  };
}
