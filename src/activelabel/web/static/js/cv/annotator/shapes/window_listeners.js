// @ts-check
/* Listeners of the window that belong to a tool of the canvas: they go when the canvas leaves the page, so a tool made
 * again (or a page that drops its canvas) never leaves handlers behind that run on every pointer move and key. */

/**
 * Listens on the window while `owner` is on the page. The first event after `owner` has left the page removes every
 * listener (and is not handled), so nothing stays on the window.
 * @param {HTMLElement} owner The canvas element the listeners belong to.
 * @param {Array<[string, (event: any) => void, boolean?]>} listeners The type, handler and capture flag of each.
 * @param {Window} [target] The window.
 * @returns {() => void} Removes them all at once.
 */
export function listenWhileConnected(owner, listeners, target = window) {
  /** @type {Array<[string, (event: any) => void, boolean]>} */
  const bound = [];
  const off = () => { for (const [type, fn, capture] of bound) target.removeEventListener(type, fn, capture); bound.length = 0; };
  for (const [type, handler, capture = false] of listeners) {
    const fn = (/** @type {Event} */ event) => { if (owner.isConnected) handler(event); else off(); };
    bound.push([type, fn, capture]);
    target.addEventListener(type, fn, capture);
  }
  return off;
}
