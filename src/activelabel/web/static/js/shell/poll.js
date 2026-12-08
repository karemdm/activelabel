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
  const fm = { tick, every, retry, tries, node, onError };
  fm.onVisibleFn = () => onVisible(fm);
  fm.onBackFn = (up) => onBack(fm, up);
  fm.haltFn = () => halt(fm);

  pollStage1(fm);
  return {
    start(delay = 0) {
      clear(fm);
      if (!fm.active) document.addEventListener('visibilitychange', fm.onVisibleFn);
      if (!fm.unlisten) fm.unlisten = onConnection(fm.onBackFn);
      fm.active = true;
      if (delay > 0) { arm(fm, delay); return Promise.resolve(); }
      return cycle(fm);
    },
    stop: fm.haltFn,
    get running() { return fm.active; },
  };
}

function pollStage1(fm) {
  fm.active = false;
  fm.busy = false;
  fm.timer = null;
  fm.waiting = false; // a timer fell due while the tab was hidden
  /** @type {{promise?: Promise<void>, resolve?: function(*): void}|null} */
  fm.queued = null; // someone asked for a read while one was in flight
  fm.fails = 0;
  fm.unlisten = null; // the call back when the server answers again
}

function wait(fm, result) {
  return (typeof fm.every === 'function' ? fm.every(result) : fm.every);
}
function clear(fm) {
  clearTimeout(fm.timer);
  fm.timer = null;
  fm.waiting = false;
}
function onVisible(fm) {
  if (fm.waiting && !document.hidden) { fm.waiting = false; cycle(fm); }
}
function onBack(fm, up) {
  if (up && fm.active && !fm.busy && !document.hidden) { clear(fm); cycle(fm); }
}
function halt(fm) {
  fm.active = false;
  clear(fm);
  document.removeEventListener('visibilitychange', fm.onVisibleFn);
  if (fm.unlisten) { fm.unlisten(); fm.unlisten = null; }
}
function arm(fm, ms) {
  clear(fm);
  fm.timer = setTimeout(() => {
    fm.timer = null;
    if (document.hidden) fm.waiting = true; else cycle(fm);
  }, ms);
}
async function read(fm) {
  let result;
  try {
    result = await fm.tick();
    fm.fails = 0;
  } catch (err) {
    fm.fails += 1;
    const stopNow = fm.onError ? fm.onError(err, fm.fails) === false : false;
    result = stopNow || fm.fails >= fm.tries ? false : FAILED;
  }
  fm.busy = false;
  const waiter = fm.queued;
  fm.queued = null;
  if (waiter) { waiter.resolve(cycle(fm)); return; }
  if (!fm.active) return;
  if (result === false || (fm.node && !fm.node.isConnected)) halt(fm);
  else arm(fm, result === FAILED ? (fm.retry ?? wait(fm)) : wait(fm, result));
}
function cycle(fm) {
  if (fm.busy) {
    if (!fm.queued) {
      fm.queued = {};
      fm.queued.promise = new Promise((resolve) => { fm.queued.resolve = resolve; });
    }
    return fm.queued.promise;
  }
  fm.busy = true;
  return read(fm);
}
