// @ts-check
/* Whether the server answers: one state for the whole page, told by every call to the API. The loops read again
   when it comes back, and the page shows one warning while it is away instead of an error at every read. */

let connected = true;
const listeners = new Set();

/**
 * Whether the last call to the server got an answer.
 * @returns {boolean} True when it did.
 */
export const isConnected = () => connected;

/**
 * Calls `fn` each time the server goes away or comes back.
 *
 * @param {(connected: boolean) => void} fn Called with `true` when the server answers again, `false` when it stops.
 * @returns {() => void} Stops the calls.
 */
export function onConnection(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Records whether the server answered; the listeners hear only a change.
 *
 * @param {boolean} value `true` after an answer, `false` after a call that reached no server.
 */
export function setConnected(value) {
  if (value === connected) return;
  connected = value;
  [...listeners].forEach((fn) => fn(value));
}
