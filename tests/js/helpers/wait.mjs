/**
 * Waits for the tests of the interface (#2094): by event-loop turns and by condition, never by a fixed time, so a
 * busy machine slows a test down but does not make it fail.
 */

/** Turns of the event loop that `settle` lets go by: enough for chains of awaited fetches and renders. */
const TURNS = 30;

/**
 * Lets the pending promises and zero-delay timers run: the microtasks drain between the turns, so a chain of
 * awaits (a mocked fetch, then a render, then another fetch) finishes. A timer with a delay is not covered: wait
 * for what it does with `until`, or use fake timers.
 * @returns {Promise<void>} Resolves after the turns.
 */
export async function settle() {
  for (let turn = 0; turn < TURNS; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Waits until a condition holds, checking again at every turn of the event loop.
 * @param {() => unknown} condition Returns a truthy value when the wait is over.
 * @param {{timeout?: number, message?: string}} [options] Longest wait in ms (only to fail instead of hang) and the text of the failure.
 * @returns {Promise<void>} Resolves when the condition holds; rejects when `timeout` passes first.
 */
export async function until(condition, { timeout = 5000, message = 'the condition did not hold' } = {}) {
  const limit = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > limit) throw new Error(`until: ${message} (after ${timeout} ms)`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export { settle as tick, settle as wait, settle as flush };

/**
 * Lets real time pass. Only for a test whose subject is time itself (a debounce that must NOT fire yet, the gap
 * between two keys); to wait for something to happen use `until`.
 * @param {number} ms Milliseconds.
 * @returns {Promise<void>} Resolves after `ms`.
 */
export function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
