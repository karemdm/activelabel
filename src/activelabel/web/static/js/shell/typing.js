// @ts-check
/* The pause after the last key of a search box: one wait for every list that filters while the person types. */

/** How long a search box waits after the last key before it runs (ms). */
export const TYPING_PAUSE_MS = 250;

/**
 * Runs `run` once the typing in `input` has paused; every key starts the wait again.
 * @param {HTMLInputElement} input The search box.
 * @param {(text: string) => void} run Called with the text of the box after the pause.
 * @param {number} [delay] The pause (ms).
 * @returns {() => void} Cancels the call that waits (a search run by other means, such as Enter).
 */
export function onTyping(input, run, delay = TYPING_PAUSE_MS) {
  let timer = /** @type {ReturnType<typeof setTimeout>|undefined} */ (undefined);
  const cancel = () => clearTimeout(timer);
  input.addEventListener('input', () => { cancel(); timer = setTimeout(() => run(input.value), delay); });
  return cancel;
}
