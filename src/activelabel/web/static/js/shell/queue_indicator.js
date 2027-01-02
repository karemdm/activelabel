// @ts-check
/* The activity indicator of the top bar (#603, #1389): a button (and the shortcut Alt+Q) with the number of heavy
 * jobs that run or wait opens a small popover with them (up to 5, with progress and Cancel), the last finished
 * ones (up to 3) and a link to the Activity page. It reads the global queue (GET /api/queue, the scheduler of
 * #604) and cancels through the one cancel route of every job (POST /api/jobs/{id}/cancel). A dot on the button
 * says a job failed since the popover was last opened. */
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';
import { cancelJob } from '../shell/job_cancel.js';
import { poll } from '../shell/poll.js';
import { onLanguage } from '../shell/language.js';
import { readItem, writeItem } from '../shell/storage.js';
import { PANEL_OPEN, focusBackTo } from '../shell/sidebar.js';
import { toastError } from '../shell/toast.js';
import { MAX_RECENT, menuBody } from './activity_menu.js';
import { jobName } from './activity_format.js';
import { isActiveJob } from './job_status.js';

/** The event sent on the document after each read of the queue, with `detail.rows` (as rowsFromQueue gives
 *  them) and `detail.ended` (jobs ended per project id): the projects list follows it instead of reading the queue
 *  itself (#862), and a project page reads its steps again when one of its jobs ended (#1737). */
export const QUEUE_ROWS = 'queue:rows';

/**
 * The rows of the panel from the scheduler's snapshot (`{items}`): every job that runs or waits, running first, then waiting
 *  in the order of its place. Returns `[{ id, project_id, project_name, kind, status, position, done, total,
 *  message, number, version, cancel }]`, `cancel` being the route to POST to.
 * @param {{items?: any[]}|null|undefined} snapshot The answer of `GET /queue`.
 * @returns {Array<Record<string, any>>} The rows.
 */
export function rowsFromQueue(snapshot) {
  const items = ((snapshot && snapshot.items) || []).filter(isActiveJob);
  return items
    .map((i) => ({ ...pick(i), project_name: i.project_name || '', position: i.position ?? null, cancel: `/jobs/${encodeURIComponent(i.id)}/cancel` }))
    .sort(order);
}

/**
 * The fields the panel shows. A resumed training counts the epochs it kept in its progress (#4616), as the detail of
 * the training does, and says when the training began, not this job; the time left stays the queue's, over the
 * epochs this job trains.
 * @param {any} j The job of the scheduler.
 * @returns {object} The row.
 */
function pick(j) {
  const params = j.params || {};
  const kept = Number(params.kept_epochs) || 0;
  return {
    id: j.id, project_id: j.project_id, kind: j.kind, status: j.status, done: (j.done || 0) + (j.total ? kept : 0), total: j.total ? j.total + kept : 0, message: j.message || '',
    device: j.device || '', created: j.created || '', started: params.run_started || j.started || '', eta_seconds: j.eta_seconds ?? null, wait_seconds: j.wait_seconds ?? null,
    number: (j.params && j.params.number) ?? null, version: (j.params && j.params.version) ?? null,   // a training's number and data version
  };
}
/**
 * Running first, then by place in the queue
 * @param {any} a A row.
 * @param {any} b Another row.
 * @returns {number} The order, as `sort` wants it.
 */
function order(a, b) {
  if (a.status !== b.status) return a.status === 'running' ? -1 : 1;
  return (a.position ?? 0) - (b.position ?? 0);
}

/* the one read of the queue is shared: the Activity page follows it instead of reading again (#1600) */
const shared = { watchers: 0, last: /** @type {{rows: object[], failed: boolean, ended: Record<string, number>}|null} */ (null), refresh: /** @type {null|(() => Promise<void>)} */ (null) };

/**
 * Follows the top bar's read of the queue (no second loop): `onRows` gets every snapshot, the last one at once, and
 * while a follower is there the read runs every 3 s even with the popover closed. It stops by itself when `node`
 * leaves the page.
 * @param {Node} node The node of the page that follows.
 * @param {(rows: object[], failed: boolean, ended: Record<string, number>) => void} onRows Called with the rows (each with its `device`),
 *   whether the read failed and how many jobs ended per project id (a job that began and ended between two reads is seen only there).
 * @returns {() => void} Stops following.
 */
export function followQueue(node, onRows) {
  let on = true;
  const stop = () => {
    if (!on) return;
    on = false;
    shared.watchers -= 1;
    document.removeEventListener(QUEUE_ROWS, listener);
  };
  const listener = (e) => {
    if (!node.isConnected) { stop(); return; }
    onRows(e.detail.rows, !!e.detail.failed, e.detail.ended || {});
  };
  shared.watchers += 1;
  document.addEventListener(QUEUE_ROWS, listener);
  if (shared.last) onRows(shared.last.rows, shared.last.failed, shared.last.ended);
  if (shared.refresh) shared.refresh();   // the next read comes now, then every 3 s
  return stop;
}

/**
 * Asks for the fast read of the queue (every 3 s even with the popover closed) while a page that listens to
 * `queue:rows` itself is open, so a job started elsewhere (another tab, the API) shows within seconds.
 * @returns {() => void} Gives the request back (once).
 */
export function holdQueue() {
  let on = true;
  shared.watchers += 1;
  if (shared.refresh) shared.refresh();
  return () => {
    if (!on) return;
    on = false;
    shared.watchers -= 1;
  };
}

/**
 * Reads the queue now (after a move or a cancel); nothing without the top bar.
 * @returns {Promise<void>} Resolves when the read is done.
 */
export function refreshQueue() {
  return shared.refresh ? shared.refresh() : Promise.resolve();
}

/**
 * How many jobs have ended, in all projects (the count only grows: a change says a job ended, even one that began and
 * ended between two reads of the queue and so was never in its rows).
 * @param {Record<string, number>|undefined} ended Jobs ended per project id, as the queue tells.
 * @returns {number} The sum.
 */
export const endedTotal = (ended) => Object.values(ended || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);

/**
 * Reads the heavy work of every project from the global queue, and how many jobs ended per project id; the jobs
 * the application starts by itself (SAM preparing the next images) are left out (#4067, CL #5155).
 * @returns {Promise<{rows: Array<Record<string, any>>, ended: Record<string, number>}>} The rows and the jobs ended per project id.
 */
export async function loadQueue() {
  const snapshot = await api('GET', '/queue?hide_internal=true');
  return { rows: rowsFromQueue(snapshot), ended: (snapshot && snapshot.ended) || {} };
}

/** The key in localStorage with the moment the popover was last opened (a failure after it puts the dot on the button). */
export const SEEN_KEY = 'al-activity-seen';

/**
 * Wires the top bar button (#queue-toggle) and the Alt+Q shortcut to the activity popover; the button shows how
 * many heavy jobs run or wait (the one place of the count: the Activity link of the sidebar only leads to the page, #2570), pulses while
 * one runs and carries a dot when a job failed since the popover was last opened (#1389). The popover closes the
 * drawer when it opens. Does nothing on a page without the button.
 * @returns {{ open: () => void, close: (focusButton?: boolean) => void, stop: () => void } | undefined} The
 *   panel and a way to stop reading the queue, or nothing without the button.
 */
export function initQueue() {
  const fm = {  };
  fm.cancelFn = (row) => cancel(fm, row);
  fm.readFn = () => read(fm);
  fm.toggleFn = () => toggle(fm);
  fm.openFn = () => open(fm);
  fm.closeFn = (focusButton) => close(fm, focusButton);
  fm.button = document.getElementById('queue-toggle');
  if (!fm.button) return undefined;
  initQueueStage1(fm);
  return { open: fm.openFn, close: fm.closeFn, stop: () => fm.poller.stop() };
}

/**
 * First half of the set-up: builds the count, the failure dot and the panel with its list, and the state.
 * @param {any} fm The state of the queue indicator.
 */
function initQueueStage1(fm) {
  fm.count = el('span', { class: 'queue-count', hidden: true });
  fm.alert = el('span', { class: 'queue-alert', hidden: true, 'aria-hidden': 'true' });
  fm.button.append(fm.count, fm.alert);
  fm.list = el('div', { class: 'queue-list', 'aria-live': 'polite' });
  fm.panel = el('div', { class: 'queue-panel card', id: 'queue-panel', role: 'dialog', 'aria-labelledby': 'queue-title', hidden: true },
    el('div', { class: 'queue-head' },
      el('h2', { id: 'queue-title' }, t('queue.title')),
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => close(fm, true) }, icon('close', 18))),
    fm.list);
  fm.button.setAttribute('aria-controls', 'queue-panel');
  document.body.appendChild(fm.panel); // out of the sidebar, which slides away on a phone
  fm.rows = [];
  fm.recent = []; // the latest finished events, read when the popover opens and when a job ends
  fm.shown = null; // the rows the list shows (it is drawn again only when they change)
  fm.lastError = ''; // a failing read is said once, not at every poll
  fm.failed = false; // the last read failed: the list says so instead of "nothing running"
  /* slower while the panel is closed; the helper waits while the tab is hidden and reads once on return */
  fm.poller = poll(fm.readFn, { every: () => (fm.panel.hidden && !shared.watchers ? 15000 : 3000), tries: Infinity });
  shared.last = null;
  shared.refresh = () => fm.poller.start();
  fm.button.addEventListener('click', fm.toggleFn);
  /* a language switch draws the list again: the swap in place cannot match "3 days ago" or a name joined to a text,
   * and a closed panel would keep the old language in its markup (#2235) */
  onLanguage(fm.panel, () => { fm.shown = null; if (fm.panel.hidden) fill(fm.list); else draw(fm); });
  document.addEventListener('keydown', (e) => {
    /* by the key's place (KeyQ): Option+Q on a Mac types another character */
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyQ') {
      if (document.querySelector('dialog[open]')) return;   // a window is open on top: it keeps the keyboard
      e.preventDefault();
      toggle(fm);
    }
    else if (e.key === 'Escape' && !fm.panel.hidden && !document.querySelector('dialog[open]')) close(fm, true);
  });
  document.addEventListener('click', (e) => {
    /* a click in a window (Cancel of the confirmation closes it at once) or on a node a redraw removed is not outside */
    const target = /** @type {Element} */ (e.target);
    const inside = !target.isConnected || target.closest('dialog') || fm.panel.contains(target) || fm.button.contains(target);
    if (!fm.panel.hidden && !inside && !document.querySelector('dialog[open]')) close(fm, false);
  });
  if (!readItem(SEEN_KEY)) writeItem(SEEN_KEY, new Date().toISOString());   // an old failure is not news
  checkFailures(fm);
  refresh(fm);
}

/**
 * Draws the count and the list of the panel from the rows read last.
 * @param {any} fm The state of the queue indicator.
 */
function draw(fm) {
  const n = fm.rows.length;
  fm.count.hidden = !n;
  fm.count.textContent = num(n);
  fm.button.classList.toggle('is-running', fm.rows.some((r) => r.status === 'running'));
  fm.button.setAttribute('aria-label', n ? tn('queue.button_n', n) : t('queue.title'));
  const sig = JSON.stringify([fm.rows, fm.failed, fm.recent]);
  if (fm.panel.hidden || sig === fm.shown) return;
  fm.shown = sig;
  /* the keyboard stays on the same button of the same job */
  const focused = document.activeElement && fm.list.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
  const job = focused && focused.closest('[data-job]') ? /** @type {HTMLElement} */ (focused.closest('[data-job]')).dataset.job : null;
  fill(fm.list, ...menuBody({ rows: fm.rows, recent: fm.recent, failed: fm.failed, onCancel: fm.cancelFn }));
  if (focused) {
    const again = (job && fm.list.querySelector(`[data-job="${CSS.escape(job)}"] [data-act="cancel"]`)) || fm.panel.querySelector('.icon-btn');
    again.focus();
  }
}

/**
 * The finished events the popover lists; a failed read leaves the last ones
 * @param {any} fm The state of the queue indicator.
 * @returns {Promise<void>} Resolves when read.
 */
async function loadRecent(fm) {
  try {
    fm.recent = (await api('GET', `/activity/history?limit=${MAX_RECENT}&hide_internal=true`)).items || [];
  } catch {
    return;
  }
  draw(fm);
}

/**
 * The dot: a failure newer than the last opening of the popover
 * @param {any} fm The state of the queue indicator.
 * @returns {Promise<void>} Resolves when checked.
 */
async function checkFailures(fm) {
  try {
    const { items } = await api('GET', '/activity/history?limit=1&status=failed&period=today');
    const seen = Date.parse(readItem(SEEN_KEY, ''));
    fm.alert.hidden = fm.panel && !fm.panel.hidden ? true : !(items && items[0] && Date.parse(items[0].when) > seen);
  } catch {
    /* the dot is a hint: without the history it stays as it was */
  }
}

/**
 * Reads the queue, draws it and tells the pages with the `queue:rows` event.
 * @param {any} fm The state of the queue indicator.
 * @returns {Promise<void>} Resolves when drawn.
 */
async function read(fm) {
  const before = fm.rows.length;
  const endedBefore = fm.ended === undefined ? undefined : endedTotal(fm.ended);
  try {
    ({ rows: fm.rows, ended: fm.ended } = await loadQueue());
    fm.lastError = '';
    fm.failed = false;
  } catch (err) {
    fm.failed = true;
    if (!fm.panel.hidden && err.message !== fm.lastError) toastError(err);
    fm.lastError = err.message;
  }
  const finished = fm.rows.length < before || (endedBefore !== undefined && endedTotal(fm.ended) !== endedBefore);   // something left the queue: it may have failed, and it is news for the list
  draw(fm);
  if (finished) { checkFailures(fm); if (!fm.panel.hidden) loadRecent(fm); }
  shared.last = { rows: fm.rows, failed: fm.failed, ended: fm.ended || {} };
  document.dispatchEvent(new CustomEvent(QUEUE_ROWS, { detail: { rows: fm.rows, failed: fm.failed, ended: fm.ended } }));
}
/**
 * Reads the queue now and keeps polling.
 * @param {any} fm The state of the queue indicator.
 * @returns {any} What the poller returns.
 */
function refresh(fm) {
  return fm.poller.start();
}
/**
 * Cancels a job of the queue and reads the queue again once it is canceled.
 * @param {any} fm The state of the queue indicator.
 * @param {any} row The row of the job.
 * @returns {Promise<void>} Resolves when done.
 */
async function cancel(fm, row) {
  if (await cancelJob(row, jobName(row.kind))) refresh(fm);
}
/**
 * Opens the panel and reads what it lists.
 * @param {any} fm The state of the queue indicator.
 */
function open(fm) {
  fm.panel.hidden = false;
  fm.shown = null;
  fm.button.setAttribute('aria-expanded', 'true');
  document.dispatchEvent(new CustomEvent(PANEL_OPEN, { detail: { panel: 'queue' } }));
  writeItem(SEEN_KEY, new Date().toISOString());
  fm.alert.hidden = true;
  draw(fm);
  loadRecent(fm);
  refresh(fm);
  fm.panel.querySelector('.icon-btn').focus();
}
/**
 * Closes the panel; the focus goes back to the button when asked.
 * @param {any} fm The state of the queue indicator.
 * @param {boolean} focusButton Whether to give the focus back to the button.
 */
function close(fm, focusButton) {
  if (fm.panel.hidden) return;
  fm.panel.hidden = true;
  fm.button.setAttribute('aria-expanded', 'false');
  if (focusButton) focusBackTo(fm.button).focus();
}
/**
 * Opens the panel when it is closed, closes it otherwise.
 * @param {any} fm The state of the queue indicator.
 * @returns {void}
 */
function toggle(fm) {
  return (fm.panel.hidden ? open(fm) : close(fm, true));
}
