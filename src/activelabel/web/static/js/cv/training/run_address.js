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
 * Whether an address names a run that cannot exist (`#training/run/abc`, `/0`, `/1.5`): it gets the warning of a run
 * that is gone (#3260).
 * @param {string} hash The address (`location.hash`).
 * @returns {boolean} True when the address starts as a run's but names no valid number.
 */
export const isBadRunAddress = (hash) => hash.startsWith(PREFIX) && runFromHash(hash) === null;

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
 * The runs an address of a comparison asks for, valid or not, as written.
 * @param {string} hash The address (`location.hash`).
 * @returns {string[]} The entries (none when the address is not a comparison's).
 */
export const compareAsked = (hash) => (hash.startsWith(COMPARE) ? hash.slice(COMPARE.length).split(',') : []);

/**
 * Whether an address of a comparison names a run that is not one of the runs that can be compared (#3260).
 * @param {string} hash The address (`location.hash`).
 * @param {number[]} available The runs that can be compared.
 * @returns {boolean} True when some entry is not a valid number or not among the available runs.
 */
export const compareHasMissing = (hash, available) => compareAsked(hash).some((n) => !(Number.isInteger(Number(n)) && Number(n) > 0 && available.includes(Number(n))));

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

/* The new run is a view of the page with its own address (#4098): `#training/new?family=&network=&size=` keeps the
 * choice of the picker, so F5 and Back bring it back. Opening it adds a history entry; picking a card replaces the
 * address (a click is not a step of the history). Ported from the CL's train-choice.js (placeChoice) and the
 * readQuery/writeChoice helpers of its shell. */
const NEW = '#training/new';

/**
 * Whether an address is the new run's.
 * @param {string} hash The address (`location.hash`).
 * @returns {boolean} True for `#training/new` with or without its query.
 */
export const isNewAddress = (hash) => hash === NEW || hash.startsWith(`${NEW}?`);

/**
 * The choice an address of the new run names; a broken escape is ignored, the address still opens.
 * @param {string} hash The address (`location.hash`).
 * @returns {{family?: string, network?: string, size?: string}} The keys found (none when the address is not the new run's).
 */
export function newChoiceOf(hash) {
  const at = hash.indexOf('?');
  /** @type {Record<string, string>} */
  const found = {};
  if (!isNewAddress(hash) || at === -1) return found;
  for (const part of hash.slice(at + 1).split('&')) {
    const [key, ...rest] = part.split('=');
    if (!['family', 'network', 'size'].includes(key)) continue;
    try { found[key] = decodeURIComponent(rest.join('=')); } catch (e) { /* a broken escape is ignored */ }
  }
  return found;
}

/**
 * The address of the new run with a choice.
 * @param {{family?: string|null, network?: string|null, size?: string|null}} [choice] The family, the network and the size chosen.
 * @returns {string} `#training/new`, with the keys that have a value.
 */
export function newAddress(choice = {}) {
  const pairs = [['family', choice.family], ['network', choice.network], ['size', choice.size]].filter(([, value]) => value);
  return pairs.length ? `${NEW}?${pairs.map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join('&')}` : NEW;
}

/**
 * Keeps the choice of the picker in the address without a new history entry, only while the address is the new run's.
 * @param {{family?: string|null, network?: string|null, size?: string|null}} choice The choice.
 * @returns {void}
 */
export function placeNewChoice(choice) {
  if (!isNewAddress(window.location.hash)) return;
  const next = newAddress(choice);
  if (next !== window.location.hash) window.history.replaceState(window.history.state, '', next);
}
