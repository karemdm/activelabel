// @ts-check
/* The activity indicator of the top bar (#603, #1389): a button (and the shortcut Alt+Q) with the number of heavy
 * jobs that run or wait opens a small popover with them (up to 5, with progress and Cancel), the last finished
 * ones (up to 3) and a link to the Activity page. It reads the global queue (GET /api/queue, the scheduler of
 * #604) and cancels through the one cancel route of every job (POST /api/jobs/{id}/cancel). A dot on the button
 * says a job failed since the popover was last opened. */
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t, tn, tr } from '../shell/i18n.js';
import { poll } from '../shell/poll.js';
import { PANEL_OPEN, focusBackTo } from '../shell/sidebar.js';
import { toastError } from '../shell/toast.js';
import { MAX_RECENT, menuBody } from '../cv/activity/activity_menu.js';

/** The event sent on the document after each read of the queue, with `detail.rows` (as rowsFromQueue gives
 *  them): the projects list follows it instead of reading the queue itself (#862). */
export const QUEUE_ROWS = 'queue:rows';

/** The kinds of work the queue shows (one at a time per device; the light jobs are not in it). */
export const HEAVY_KINDS = ['training', 'preannotate', 'analyze', 'export', 'box_masks'];

const isActive = (status) => status === 'queued' || status === 'running';

/** The rows of the panel from the scheduler's snapshot (`{items}`): the heavy work, running first, then waiting
 *  in the order of its place. Returns `[{ id, project_id, project_name, kind, status, position, done, total,
 *  message, cancel }]`, `cancel` being the route to POST to. */
export function rowsFromQueue(snapshot) {
  const items = ((snapshot && snapshot.items) || []).filter((i) => HEAVY_KINDS.includes(i.kind) && isActive(i.status));
  return items
    .map((i) => ({ ...pick(i), project_name: i.project_name || '', position: i.position ?? null, cancel: `/jobs/${encodeURIComponent(i.id)}/cancel` }))
    .sort(order);
}

/* the fields the panel shows */
function pick(j) {
  return {
    id: j.id, project_id: j.project_id, kind: j.kind, status: j.status, done: j.done || 0, total: j.total || 0, message: j.message || '',
    device: j.device || '', created: j.created || '', started: j.started || '', eta_seconds: j.eta_seconds ?? null, wait_seconds: j.wait_seconds ?? null,
  };
}
/* running first, then by place in the queue */
function order(a, b) {
  if (a.status !== b.status) return a.status === 'running' ? -1 : 1;
  return (a.position ?? 0) - (b.position ?? 0);
}

/* the one read of the queue is shared: the Activity page follows it instead of reading again (#1600) */
const shared = { watchers: 0, last: /** @type {{rows: object[], failed: boolean}|null} */ (null), refresh: /** @type {null|(() => Promise<void>)} */ (null) };

/**
 * Follows the top bar's read of the queue (no second loop): `onRows` gets every snapshot, the last one at once, and
 * while a follower is there the read runs every 3 s even with the popover closed. It stops by itself when `node`
 * leaves the page.
 * @param {Node} node The node of the page that follows.
 * @param {(rows: object[], failed: boolean) => void} onRows Called with the rows (each with its `device`) and whether the read failed.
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
    onRows(e.detail.rows, !!e.detail.failed);
  };
  shared.watchers += 1;
  document.addEventListener(QUEUE_ROWS, listener);
  if (shared.last) onRows(shared.last.rows, shared.last.failed);
  if (shared.refresh) shared.refresh();   // the next read comes now, then every 3 s
  return stop;
}

/** Reads the queue now (after a move or a cancel); nothing without the top bar. */
export function refreshQueue() {
  return shared.refresh ? shared.refresh() : Promise.resolve();
}

/** Reads the heavy work of every project from the global queue. */
export async function loadQueue() {
  return rowsFromQueue(await api('GET', '/queue'));
}

/**
 * A running time as a clock: "4:05", or "1:02:09" from an hour on.
 * @param {number} seconds The seconds.
 * @returns {string} The clock.
 */
export function clockText(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60));
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

/** The key in localStorage with the moment the popover was last opened (a failure after it puts the dot on the button). */
export const SEEN_KEY = 'al-activity-seen';

/**
 * Wires the top bar button (#queue-toggle) and the Alt+Q shortcut to the activity popover; the button shows how
 * many heavy jobs run or wait (the Activity link of the sidebar, #side-activity-count, shows it too), pulses while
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

function initQueueStage1(fm) {
  fm.count = el('span', { class: 'queue-count', hidden: true });
  fm.alert = el('span', { class: 'queue-alert', hidden: true, 'aria-hidden': 'true' });
  fm.sideCount = document.getElementById('side-activity-count');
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
  if (!localStorage.getItem(SEEN_KEY)) localStorage.setItem(SEEN_KEY, new Date().toISOString());   // an old failure is not news
  checkFailures(fm);
  refresh(fm);
}

function draw(fm) {
  const n = fm.rows.length;
  for (const pill of [fm.count, fm.sideCount]) {
    if (!pill) continue;
    pill.hidden = !n;
    pill.textContent = num(n);
  }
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

/* the finished events the popover lists; a failed read leaves the last ones */
async function loadRecent(fm) {
  try {
    fm.recent = (await api('GET', `/activity/history?limit=${MAX_RECENT}`)).items || [];
  } catch {
    return;
  }
  draw(fm);
}

/* the dot: a failure newer than the last opening of the popover */
async function checkFailures(fm) {
  try {
    const { items } = await api('GET', '/activity/history?limit=1&status=failed&period=today');
    const seen = Date.parse(localStorage.getItem(SEEN_KEY) || '');
    fm.alert.hidden = fm.panel && !fm.panel.hidden ? true : !(items && items[0] && Date.parse(items[0].when) > seen);
  } catch {
    /* the dot is a hint: without the history it stays as it was */
  }
}

async function read(fm) {
  const before = fm.rows.length;
  try {
    fm.rows = await loadQueue();
    fm.lastError = '';
    fm.failed = false;
  } catch (err) {
    fm.failed = true;
    if (!fm.panel.hidden && err.message !== fm.lastError) toastError(err);
    fm.lastError = err.message;
  }
  const finished = fm.rows.length < before;   // something left the queue: it may have failed, and it is news for the list
  draw(fm);
  if (finished) { checkFailures(fm); if (!fm.panel.hidden) loadRecent(fm); }
  shared.last = { rows: fm.rows, failed: fm.failed };
  document.dispatchEvent(new CustomEvent(QUEUE_ROWS, { detail: { rows: fm.rows, failed: fm.failed } }));
}
function refresh(fm) {
  return fm.poller.start();
}
async function cancel(fm, row) {
  const ok = await confirmDialog({ title: t('queue.cancel_title'), text: t('queue.cancel_text', { what: tr(`job.kind.${row.kind}`, row.kind), project: row.project_name }), confirmLabel: t('queue.cancel_confirm'), cancelLabel: t('queue.keep') });
  if (!ok) return;
  try { await api('POST', row.cancel); } catch (err) { toastError(err); }
  refresh(fm);
}
function open(fm) {
  fm.panel.hidden = false;
  fm.shown = null;
  fm.button.setAttribute('aria-expanded', 'true');
  document.dispatchEvent(new CustomEvent(PANEL_OPEN, { detail: { panel: 'queue' } }));
  localStorage.setItem(SEEN_KEY, new Date().toISOString());
  fm.alert.hidden = true;
  draw(fm);
  loadRecent(fm);
  refresh(fm);
  fm.panel.querySelector('.icon-btn').focus();
}
function close(fm, focusButton) {
  if (fm.panel.hidden) return;
  fm.panel.hidden = true;
  fm.button.setAttribute('aria-expanded', 'false');
  if (focusButton) focusBackTo(fm.button).focus();
}
function toggle(fm) {
  return (fm.panel.hidden ? open(fm) : close(fm, true));
}
