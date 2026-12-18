// @ts-check
/* Reads and writes what the page keeps in the browser (localStorage by default, or the `store` given). A blocked
 * or full storage never throws: a read gives the fallback and a write is only not remembered. */

/**
 * Reads a text.
 * @param {string} key The key.
 * @param {string|null} [fallback] What to give when nothing is kept or the storage is blocked.
 * @param {Storage} [store] Where it is kept (default: localStorage).
 * @returns {string|null} The text kept, or `fallback`.
 */
export function readItem(key, fallback = null, store = undefined) {
  try {
    const value = (store || localStorage).getItem(key);
    return value == null ? fallback : value;
  } catch { return fallback; }
}

/**
 * Keeps a text.
 * @param {string} key The key.
 * @param {string} value The text.
 * @param {Storage} [store] Where to keep it (default: localStorage).
 * @returns {boolean} False when the storage is blocked and nothing was kept.
 */
export function writeItem(key, value, store = undefined) {
  try { (store || localStorage).setItem(key, value); return true; } catch { return false; }
}

/**
 * Forgets a key.
 * @param {string} key The key.
 * @param {Storage} [store] Where it is kept (default: localStorage).
 * @returns {void}
 */
export function removeItem(key, store = undefined) {
  try { (store || localStorage).removeItem(key); } catch { /* storage blocked */ }
}

/**
 * Reads a value kept as JSON.
 * @param {string} key The key.
 * @param {any} fallback What to give when nothing valid is kept or the storage is blocked.
 * @param {Storage} [store] Where it is kept (default: localStorage).
 * @returns {any} The value kept, or `fallback`.
 */
export function readJson(key, fallback, store = undefined) {
  const text = readItem(key, null, store);
  if (text == null) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

/**
 * Keeps a value as JSON.
 * @param {string} key The key.
 * @param {any} value The value.
 * @param {Storage} [store] Where to keep it (default: localStorage).
 * @returns {boolean} False when the storage is blocked and nothing was kept.
 */
export function writeJson(key, value, store = undefined) {
  return writeItem(key, JSON.stringify(value), store);
}
