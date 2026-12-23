// @ts-check
/* The address of the detail of a run (#2304): `#training/run/3` opens run 3, so F5, Back/Forward and a copied link
 * land on it. The dialog is a history entry the person adds by opening it and takes away by closing it. */

const PREFIX = '#training/run/';

/**
 * The address of a run.
 * @param {number} number The run.
 * @returns {string} `#training/run/<number>`.
 */
export const runAddress = (number) => `${PREFIX}${number}`;

/**
 * The run an address names.
 * @param {string} hash The address (`location.hash`).
 * @returns {number|null} The run, or null when the address is not a run's.
 */
export function runFromHash(hash) {
  if (!hash.startsWith(PREFIX)) return null;
  const n = Number(hash.slice(PREFIX.length));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Puts the address of a run in the history as the dialog of its detail opens.
 * @param {number} number The run.
 * @returns {boolean} True when the page was already at that address (a link, F5 or Forward opened the dialog).
 */
export function enterRun(number) {
  if (window.location.hash === runAddress(number)) return true;
  window.history.pushState(null, '', runAddress(number));
  return false;
}

/**
 * Takes the address of a run out of the history as its dialog closes. Back, Forward or another address already moved
 * the page: nothing is done then.
 * @param {number} number The run.
 * @param {boolean} linked Whether the dialog opened at an address that was there already (nothing to go back to).
 * @returns {void}
 */
export function leaveRun(number, linked) {
  if (window.location.hash !== runAddress(number)) return;
  if (linked) window.history.replaceState(null, '', '#training');
  else window.history.back();
}

/* The comparison has an address too (#2365): `#training/compare/1,2` names the runs chosen, so F5, Back and a copied
 * link bring it back. Choosing replaces the address (a click is not a step of the history). */
const COMPARE = '#training/compare/';

/**
 * The runs an address compares.
 * @param {string} hash The address (`location.hash`).
 * @returns {number[]} The runs, in order (none when the address is not a comparison's).
 */
export function compareFromHash(hash) {
  if (!hash.startsWith(COMPARE)) return [];
  const numbers = hash.slice(COMPARE.length).split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/**
 * The address of a comparison.
 * @param {Iterable<number>} numbers The runs chosen.
 * @returns {string} `#training/compare/1,2`, or `#training` with fewer than two runs.
 */
export function compareAddress(numbers) {
  const list = [...numbers].sort((a, b) => a - b);
  return list.length >= 2 ? `${COMPARE}${list.join(',')}` : '#training';
}

/**
 * Puts the runs chosen in the address while the page shows the list of the runs (not the detail of one, nor another step).
 * @param {Iterable<number>} numbers The runs chosen.
 * @returns {void}
 */
export function keepCompareAddress(numbers) {
  const hash = window.location.hash;
  if (hash !== '#training' && !hash.startsWith(COMPARE)) return;
  const next = compareAddress(numbers);
  if (next !== hash) window.history.replaceState(null, '', next);
}
