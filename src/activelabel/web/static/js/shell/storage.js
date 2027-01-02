// @ts-check
/* Reads and writes what the page keeps in the browser (localStorage by default, or the `store` given). A blocked
 * or full storage never throws: a read gives the fallback and a write is only not remembered. Even touching
 * `window.localStorage` throws when the browser blocks site data, so the store is resolved inside the same guard:
 * give 'local' or 'session' (or nothing for local) instead of the global, never `localStorage` itself. */

/** @typedef {Storage|'local'|'session'} Store A storage object (a test double) or the name of the browser's. */

/**
 * Finds the storage (may throw when the browser blocks it, so callers keep it inside a `try`).
 * @param {Store} [store] The storage or its name (default: localStorage).
 * @returns {Storage} The storage.
 */
function resolve(store) {
  if (store === 'session') return sessionStorage;
  if (!store || store === 'local') return localStorage;
  return store;
}

/**
 * Reads a text.
 * @param {string} key The key.
 * @param {string|null} [fallback] What to give when nothing is kept or the storage is blocked.
 * @param {Store} [store] Where it is kept (default: localStorage).
 * @returns {string|null} The text kept, or `fallback`.
 */
export function readItem(key, fallback = null, store = undefined) {
  try {
    const value = resolve(store).getItem(key);
    return value == null ? fallback : value;
  } catch { return fallback; }
}

/**
 * Keeps a text.
 * @param {string} key The key.
 * @param {string} value The text.
 * @param {Store} [store] Where to keep it (default: localStorage).
 * @returns {boolean} False when the storage is blocked and nothing was kept.
 */
export function writeItem(key, value, store = undefined) {
  try { resolve(store).setItem(key, value); return true; } catch { return false; }
}

/**
 * Forgets a key.
 * @param {string} key The key.
 * @param {Store} [store] Where it is kept (default: localStorage).
 * @returns {void}
 */
export function removeItem(key, store = undefined) {
  try { resolve(store).removeItem(key); } catch { /* storage blocked */ }
}

/**
 * The keys kept.
 * @param {Store} [store] Where they are kept (default: localStorage).
 * @returns {string[]} The keys (none when the storage is blocked).
 */
export function storedKeys(store = undefined) {
  try {
    const kept = resolve(store);
    return Array.from({ length: kept.length }, (_, i) => kept.key(i)).filter((key) => key !== null);
  } catch {
    return [];   // storage blocked
  }
}

/**
 * Reads a value kept as JSON.
 * @param {string} key The key.
 * @param {any} fallback What to give when nothing valid is kept or the storage is blocked.
 * @param {Store} [store] Where it is kept (default: localStorage).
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
 * @param {Store} [store] Where to keep it (default: localStorage).
 * @returns {boolean} False when the storage is blocked and nothing was kept.
 */
export function writeJson(key, value, store = undefined) {
  return writeItem(key, JSON.stringify(value), store);
}
