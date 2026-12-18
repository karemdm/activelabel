// @ts-check
/* One loop for every screen that asks the server again and again while something runs (a job, an analysis, the
   queue): it never has two requests in flight, waits while the browser tab is hidden and asks once when the person
   comes back, reads at once when the server answers again after being away, and stops by itself when the work is
   over, the node left the page or the server keeps failing. */
import { onConnection } from './online.js';

const FAILED = Symbol('failed');

/** Whether a job (or a run, a search, an analysis) is waiting or going: its `status` is `queued` or `running`.
 *  @param {{status?: string}|null|undefined} job What the server reports; nothing counts as not active.
 *  @returns {boolean} True while there is work to follow. */
export const isActiveJob = (job) => !!job && (job.status === 'queued' || job.status === 'running');

/**
 * @typedef {object} PollState What one poller keeps while it runs.
 * @property {() => Promise<boolean|void>|boolean|void} tick Reads and draws the state once.
 * @property {number|((result: *) => number)} every Milliseconds to wait after a read.
 * @property {number|undefined} retry Milliseconds to wait after a failed try.
 * @property {number} tries Failed tries in a row that end the loop.
 * @property {Node|null} node The loop ends when this node leaves the page.
 * @property {((err: Error, fails: number) => (boolean|void))|null} onError Called after each failed try.
 * @property {boolean} active Whether the loop is going.
 * @property {boolean} busy Whether a read is in flight.
 * @property {ReturnType<typeof setTimeout>|null} timer The timer of the next read.
 * @property {boolean} waiting Whether a timer fell due while the tab was hidden.
 * @property {{promise?: Promise<void>, resolve?: function(*): void}|null} queued Someone asked for a read while one was in flight.
 * @property {number} fails Failed tries in a row.
 * @property {(() => void)|null} unlisten Stops listening for the server coming back.
 * @property {() => void} onVisibleFn Reads when the tab is visible again.
 * @property {(up: boolean) => void} onBackFn Reads when the server answers again.
 * @property {() => void} haltFn Ends the loop.
 */

/**
 * Makes a poller around a function that reads the state once.
 *
 * @param {() => Promise<boolean|void>|boolean|void} tick Reads and draws the state once. Returning `false` ends the
 *   loop (the work is over); anything else keeps it going. Throwing counts as a failed try.
 * @param {object} [options]
 * @param {number|((result: *) => number)} [options.every=2000] Milliseconds to wait after a read, or a function of
 *   what `tick` returned (for a loop that slows down).
 * @param {number} [options.retry] Milliseconds to wait after a failed try (default: the same as `every`).
 * @param {number} [options.tries=3] Failed tries in a row that end the loop (`Infinity` keeps trying).
 * @param {Node} [options.node] The loop ends when this node is no longer in the page.
 * @param {(err: Error, fails: number) => (boolean|void)} [options.onError] Called after each failed try; returning
 *   `false` ends the loop at once.
 * @returns {{start: (delay?: number) => Promise<void>, stop: () => void, readonly running: boolean}} `start` reads
 *   now (or after `delay` ms) and keeps going; if a read is already in flight it asks for one more read after it
 *   and gives back the promise of that one. `stop` ends the loop. `running` tells whether the loop is going.
 */
export function poll(tick, { every = 2000, retry, tries = 3, node = null, onError = null } = {}) {
  /** @type {PollState} */
  const state = {
    tick, every, retry, tries, node, onError,
    active: false,
    busy: false,
    timer: null,
    waiting: false, // a timer fell due while the tab was hidden
    queued: null, // someone asked for a read while one was in flight
    fails: 0,
    unlisten: null, // the call back when the server answers again
    onVisibleFn: () => onVisible(state),
    onBackFn: (up) => onBack(state, up),
    haltFn: () => halt(state),
  };

  return {
    start(delay = 0) {
      clear(state);
      if (!state.active) document.addEventListener('visibilitychange', state.onVisibleFn);
      if (!state.unlisten) state.unlisten = onConnection(state.onBackFn);
      state.active = true;
      if (delay > 0) { arm(state, delay); return Promise.resolve(); }
      return cycle(state);
    },
    stop: state.haltFn,
    get running() { return state.active; },
  };
}

/** The wait before the next read.
 *  @param {PollState} state The poller.
 *  @param {*} [result] What the last read returned.
 *  @returns {number} Milliseconds. */
function wait(state, result) {
  return (typeof state.every === 'function' ? state.every(result) : state.every);
}
/** Cancels the timer of the next read.
 *  @param {PollState} state The poller. */
function clear(state) {
  clearTimeout(state.timer);
  state.timer = null;
  state.waiting = false;
}
/** Reads once the tab is visible, if a read fell due while it was hidden.
 *  @param {PollState} state The poller. */
function onVisible(state) {
  if (state.waiting && !document.hidden) { state.waiting = false; cycle(state); }
}
/** Reads at once when the server answers again.
 *  @param {PollState} state The poller.
 *  @param {boolean} up Whether the server is reachable. */
function onBack(state, up) {
  if (up && state.active && !state.busy && !document.hidden) { clear(state); cycle(state); }
}
/** Ends the loop and its listeners.
 *  @param {PollState} state The poller. */
function halt(state) {
  state.active = false;
  clear(state);
  document.removeEventListener('visibilitychange', state.onVisibleFn);
  if (state.unlisten) { state.unlisten(); state.unlisten = null; }
}
/** Sets the timer of the next read.
 *  @param {PollState} state The poller.
 *  @param {number} ms Milliseconds to wait. */
function arm(state, ms) {
  clear(state);
  state.timer = setTimeout(() => {
    state.timer = null;
    if (document.hidden) state.waiting = true; else cycle(state);
  }, ms);
}
/** Runs one read and plans the next.
 *  @param {PollState} state The poller.
 *  @returns {Promise<void>} Settles when the read ends. */
async function read(state) {
  let result;
  try {
    result = await state.tick();
    state.fails = 0;
  } catch (err) {
    state.fails += 1;
    const stopNow = state.onError ? state.onError(err, state.fails) === false : false;
    result = stopNow || state.fails >= state.tries ? false : FAILED;
  }
  state.busy = false;
  const waiter = state.queued;
  state.queued = null;
  if (waiter) { waiter.resolve(cycle(state)); return; }
  if (!state.active) return;
  if (result === false || (state.node && !state.node.isConnected)) halt(state);
  else arm(state, result === FAILED ? (state.retry ?? wait(state)) : wait(state, result));
}
/** Starts a read, or asks for one more after the one in flight.
 *  @param {PollState} state The poller.
 *  @returns {Promise<void>} Settles when that read ends. */
function cycle(state) {
  if (state.busy) {
    if (!state.queued) {
      state.queued = {};
      state.queued.promise = new Promise((resolve) => { state.queued.resolve = resolve; });
    }
    return state.queued.promise;
  }
  state.busy = true;
  return read(state);
}
