// @ts-check
/* One loop for every screen that asks the server again and again while something runs (a job, an analysis, the
   queue): it never has two requests in flight, waits while the browser tab is hidden and asks once when the person
   comes back, reads at once when the server answers again after being away, and stops by itself when the work is
   over, the node left the page or the server keeps failing. */
import { onConnection } from './online.js';

/** Whether a job (or a run, a search, an analysis) is waiting or going: its `status` is `queued` or `running`.
 *  @param {{status?: string}|null|undefined} job What the server reports; nothing counts as not active.
 *  @returns {boolean} True while there is work to follow. */
export const isActiveJob = (job) => !!job && (job.status === 'queued' || job.status === 'running');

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
  let active = false;
  let busy = false;
  let timer = null;
  let waiting = false;   // a timer fell due while the tab was hidden
  /** @type {{promise?: Promise<void>, resolve?: function(*): void}|null} */
  let queued = null;     // someone asked for a read while one was in flight
  let fails = 0;
  let unlisten = null;   // the call back when the server answers again
  const FAILED = Symbol('failed');

  const wait = (result) => (typeof every === 'function' ? every(result) : every);

  function clear() {
    clearTimeout(timer);
    timer = null;
    waiting = false;
  }

  function onVisible() {
    if (waiting && !document.hidden) { waiting = false; cycle(); }
  }

  function onBack(up) {
    if (up && active && !busy && !document.hidden) { clear(); cycle(); }
  }

  function halt() {
    active = false;
    clear();
    document.removeEventListener('visibilitychange', onVisible);
    if (unlisten) { unlisten(); unlisten = null; }
  }

  function arm(ms) {
    clear();
    timer = setTimeout(() => {
      timer = null;
      if (document.hidden) waiting = true; else cycle();
    }, ms);
  }

  async function read() {
    let result;
    try {
      result = await tick();
      fails = 0;
    } catch (err) {
      fails += 1;
      const stopNow = onError ? onError(err, fails) === false : false;
      result = stopNow || fails >= tries ? false : FAILED;
    }
    busy = false;
    const waiter = queued;
    queued = null;
    if (waiter) { waiter.resolve(cycle()); return; }
    if (!active) return;
    if (result === false || (node && !node.isConnected)) halt();
    else arm(result === FAILED ? (retry ?? wait()) : wait(result));
  }

  function cycle() {
    if (busy) {
      if (!queued) {
        queued = {};
        queued.promise = new Promise((resolve) => { queued.resolve = resolve; });
      }
      return queued.promise;
    }
    busy = true;
    return read();
  }

  return {
    start(delay = 0) {
      clear();
      if (!active) document.addEventListener('visibilitychange', onVisible);
      if (!unlisten) unlisten = onConnection(onBack);
      active = true;
      if (delay > 0) { arm(delay); return Promise.resolve(); }
      return cycle();
    },
    stop: halt,
    get running() { return active; },
  };
}
