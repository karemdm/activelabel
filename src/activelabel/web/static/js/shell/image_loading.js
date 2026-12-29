// @ts-check
/* The tiles of the galleries show a moving placeholder until their thumbnail has loaded (#3699): a thumbnail the
 * server has not made yet takes seconds, and an empty grey tile looked like nothing was happening. One capturing
 * listener covers every grid ("load" and "error" do not bubble), so no page has to mark its own tiles. */

/** The tile of a thumbnail: the button that holds the <img>. */
const TILE = '.thumb-btn';

/**
 * Marks the tile of an image as loaded, which ends its placeholder (a failed image too: it has its own).
 * @param {any} target The node the event came from.
 */
export function markLoaded(target) {
  if (!target || target.tagName !== 'IMG' || typeof target.closest !== 'function') return;
  const tile = target.closest(TILE);
  if (tile) tile.classList.add('is-loaded');
}

/**
 * Watches `root` for thumbnails that finish loading.
 * @param {Document|HTMLElement} [root] Where to listen (the document by default).
 */
export function watchImageLoads(root = document) {
  for (const type of ['load', 'error']) root.addEventListener(type, (event) => markLoaded(event.target), true);
}
