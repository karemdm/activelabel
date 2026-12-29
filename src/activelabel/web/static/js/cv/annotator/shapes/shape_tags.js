// @ts-check
/* The names over the boxes, kept legible as in Continuous Learning (#3360): a name never runs out of the image (one near
 * the right edge is anchored to the right edge of its box instead: `is-flip`), and on a crowded image the names that would
 * cover another name fold into a small colour tick (`is-tick`); a tick that would sit on a name that is shown is left out
 * (`is-covered`: the box has its outline anyway), so no empty square is drawn over a name (#3546). The name of the box
 * under the pointer is shown whole by the stylesheet, and the one of the selected box never folds. */

/** The class of a name that is anchored to the right edge of its box. */
export const FLIP = 'is-flip';
/** The class of a name folded into a tick. */
export const TICK = 'is-tick';
/** The class of a tick that sits on a name that is shown: it is not drawn. */
export const COVERED = 'is-covered';
/** The side of a tick with its outline, in px (the stylesheet's `.shape-tag.is-tick`: 6 px and a 1 px outline). */
const TICK_SIDE = 8;

/**
 * Tells whether two rectangles on screen cover each other.
 * @param {DOMRect} a One rectangle.
 * @param {DOMRect} b The other one.
 * @returns {boolean} True when they share some area.
 */
const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/**
 * The part of the screen where a name is visible: the image, cut by the panel when it is zoomed.
 * @param {HTMLElement} layer The layer the boxes are drawn in (it covers the image).
 * @param {HTMLElement} panel The canvas, which cuts what is outside it.
 * @returns {{left: number, right: number}} The two edges.
 */
function visibleEdges(layer, panel) {
  const image = layer.getBoundingClientRect();
  const cut = panel.getBoundingClientRect();
  return { left: Math.max(image.left, cut.left), right: Math.min(image.right, cut.right) };
}

/**
 * Anchors to the right edge of its box the name that would end past the right edge of the image, and takes the others
 * back to the left edge. The edges are all read before any class is written, so the page lays out once.
 * @param {HTMLElement[]} tags The names (the tags of the boxes).
 * @param {number} right The right edge of the visible part of the image.
 */
function keepInside(tags, right) {
  for (const tag of tags) tag.classList.remove(FLIP);
  const past = tags.filter((tag) => tag.getBoundingClientRect().right > right + 0.5);
  for (const tag of past) tag.classList.add(FLIP);
}

/**
 * Where the tick of a folded name is: at the corner its name started from (the left, or the right when flipped).
 * @param {DOMRect} name The rectangle of the name before it folded.
 * @param {boolean} flipped Whether the name is anchored to the right edge of its box.
 * @returns {{left: number, right: number, top: number, bottom: number}} The rectangle of the tick.
 */
function tickRect(name, flipped) {
  const left = flipped ? name.right - TICK_SIDE : name.left;
  return { left, right: left + TICK_SIDE, top: name.bottom - TICK_SIDE, bottom: name.bottom };
}

/**
 * Folds into a tick every name that would cover a name already shown, and leaves out the ticks that would sit on a name
 * that is shown. The name of the selected box is placed first and never folds when it is the only one selected; the
 * others keep the order they are drawn in (the largest box first).
 * @param {HTMLElement[]} tags The names, in the order they are drawn.
 */
function foldCrowded(tags) {
  for (const tag of tags) tag.classList.remove(TICK, COVERED);
  const rects = tags.map((tag) => tag.getBoundingClientRect());
  const selected = tags.map((tag) => tag.closest('.is-selected') !== null);
  const order = [...tags.keys()].sort((a, b) => Number(selected[b]) - Number(selected[a]));
  const shown = /** @type {DOMRect[]} */ ([]);
  for (const at of order) {
    if (!selected[at] && shown.some((rect) => overlaps(rect, rects[at]))) tags[at].classList.add(TICK);
    else shown.push(rects[at]);
  }
  for (const [at, tag] of tags.entries()) {
    const tick = tickRect(rects[at], tag.classList.contains(FLIP));
    if (tag.classList.contains(TICK) && shown.some((rect) => overlaps(rect, /** @type {DOMRect} */ (tick)))) tag.classList.add(COVERED);
  }
}

/**
 * Lays the names of a layer out: inside the image, then folded where they cover each other. Call it after the boxes are
 * drawn, when the zoom or the size of the panel changed, and when the selection changed.
 * @param {HTMLElement} layer The layer the boxes are drawn in.
 * @param {HTMLElement} panel The canvas that holds the layer.
 * @param {string} [selector] The names of the layer (the viewer of an image has its own, #3592).
 */
export function fitTags(layer, panel, selector = '.shape-tag') {
  const tags = /** @type {HTMLElement[]} */ ([...layer.querySelectorAll(selector)]);
  for (const tag of tags) tag.classList.remove(TICK, COVERED);   // a folded name measures as a tick: unfold first, then measure
  const shown = tags.filter((tag) => tag.offsetParent !== null);   // names hidden with L take no room
  const { right } = visibleEdges(layer, panel);
  if (shown.length === 0 || right <= 0) return;
  if (selector === '.shape-tag') keepInside(shown, right);   // the names of the image viewer are anchored to the right by their own class
  foldCrowded(shown);
}

/**
 * Lays the names out again whenever the layer changes size (the window, the side panel, the image loading).
 * @param {HTMLElement} layer The layer the boxes are drawn in.
 * @param {HTMLElement} panel The canvas that holds the layer.
 * @param {string} [selector] The names of the layer.
 * @returns {void}
 */
export function fitTagsOnResize(layer, panel, selector = '.shape-tag') {
  if (typeof ResizeObserver !== 'function') return;
  let waiting = false;
  new ResizeObserver(() => {
    if (waiting) return;
    waiting = true;
    requestAnimationFrame(() => { waiting = false; if (layer.isConnected) fitTags(layer, panel, selector); });
  }).observe(layer);
}
