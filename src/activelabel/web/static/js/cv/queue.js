// @ts-check
/* The queue of heavy work, from any screen (#603): a button in the sidebar (and the shortcut Alt+Q) opens a
 * small panel with the trainings, pre-annotations, curation analyses and model exports that run or wait, with
 * their place in the queue, progress and Cancel. It reads the global queue (GET /api/queue, the scheduler of
 * #604) and cancels through the one cancel route of every job (POST /api/jobs/{id}/cancel). */
import { durationText } from './grid_plan.js';
import { jobMessage } from '../integrations/tools.js';
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t, tn, tr } from '../shell/i18n.js';
import { poll } from '../shell/poll.js';
import { PANEL_OPEN, focusBackTo } from '../shell/sidebar.js';
import { toastError } from '../shell/toast.js';
import { progressBar, statusBadge } from '../shell/widgets.js';

/** The event sent on the document after each read of the queue, with `detail.rows` (as rowsFromQueue gives
 *  them): the projects list follows it instead of reading the queue itself (#862). */
export const QUEUE_ROWS = 'queue:rows';

/* the rows of the last read, for a screen that starts listening after it */
let lastRows = null;

/** The rows of the last read of the queue, or null before the first one. */
export const queueRows = () => lastRows;

/** The kinds of work the queue shows (one at a time per device; the light jobs are not in it). */
export const HEAVY_KINDS = ['training', 'preannotate', 'analyze', 'export', 'box_masks'];

/** The step of the project page where each kind of work is followed. */
export const STEP_OF = { training: 'training', preannotate: 'annotations', analyze: 'curation', export: 'models', box_masks: 'annotations' };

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
    created: j.created || '', started: j.started || '', eta_seconds: j.eta_seconds ?? null, wait_seconds: j.wait_seconds ?? null,
  };
}
/* running first, then by place in the queue */
function order(a, b) {
  if (a.status !== b.status) return a.status === 'running' ? -1 : 1;
  return (a.position ?? 0) - (b.position ?? 0);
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

/**
 * The time of a row (#867): how long a running job has run (and about how long it still needs), or about when a
 * waiting one starts; a dash when the queue does not know.
 * @param {object} row A row of rowsFromQueue.
 * @param {number} now The time now, in ms.
 * @returns {HTMLElement} The cell's content.
 */
export function timeCell(row, now = Date.now()) {
  if (row.status === 'running') {
    const since = Date.parse(row.started || '');
    return el('span', { class: 'queue-time' },
      Number.isFinite(since) ? el('span', { class: 'queue-clock' }, clockText((now - since) / 1000)) : el('span', { class: 'queue-clock' }, '—'),
      row.eta_seconds != null ? el('span', { class: 'muted small' }, t('queue.eta', { d: durationText(row.eta_seconds) })) : null);
  }
  return el('span', { class: 'queue-time' }, row.wait_seconds != null
    ? el('span', { class: 'muted small' }, t('queue.wait', { d: durationText(row.wait_seconds) }))
    : el('span', { class: 'queue-clock muted' }, '—'));
}

/** One row of the table: what, of which project (a link to its step), status, progress, time and Cancel. */
export function queueRow(row, onCancel, now = Date.now()) {
  const name = tr(`job.kind.${row.kind}`, row.kind);
  const where = row.status === 'running' ? t('queue.running') : row.position ? t('queue.position', { n: num(row.position) }) : t('queue.waiting');
  const href = row.project_id ? `/projects/${row.project_id}#${STEP_OF[row.kind] || 'images'}` : null;
  const running = row.status === 'running';
  return el('tr', { class: `queue-row st-${row.status}`, 'data-job': row.id },
    el('th', { scope: 'row', class: 'queue-what' },
      el('strong', null, name),
      href ? el('a', { href, class: 'queue-project' }, row.project_name || `#${row.project_id}`) : null,
      running && row.message ? el('span', { class: 'muted small queue-msg' }, jobMessage(row)) : null),
    el('td', { class: 'queue-status', 'data-label': t('queue.col_status') }, statusBadge(row.status, where)),
    el('td', { 'data-label': t('queue.col_progress'), class: 'queue-progress' }, running
      ? [progressBar(row.done, row.total, name), row.total ? el('span', { class: 'queue-count-text' }, `${num(row.done)} / ${num(row.total)}`) : null]
      : el('span', { class: 'muted' }, '—')),
    el('td', { 'data-label': t('queue.col_time') }, timeCell(row, now)),
    el('td', { class: 'queue-act' }, row.cancel
      ? el('button', { type: 'button', class: 'btn small danger-outline', 'data-act': 'cancel', onclick: () => onCancel(row) }, t('queue.cancel'))
      : el('span', { class: 'muted small' }, t('queue.no_cancel'))));
}

/** The table of the queue (#867): one row per job, with a header for its columns. */
export function queueTable(rows, onCancel, now = Date.now()) {
  return el('table', { class: 'queue-table' },
    el('thead', null, el('tr', null,
      el('th', { scope: 'col' }, t('queue.col_job')), el('th', { scope: 'col' }, t('queue.col_status')),
      el('th', { scope: 'col' }, t('queue.col_progress')), el('th', { scope: 'col' }, t('queue.col_time')),
      el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, t('queue.col_actions'))))),
    el('tbody', null, ...rows.map((r) => queueRow(r, onCancel, now))));
}

/**
 * Wires the sidebar button (#queue-toggle) and the Alt+Q shortcut to the queue panel; the button shows how many
 * heavy jobs run or wait, and a dot while one runs (#860). The panel closes the drawer when it opens, and on a
 * narrow screen Esc gives the keyboard back to the menu button. Does nothing on a page without the button.
 * @returns {{ open: () => void, close: (focusButton?: boolean) => void, stop: () => void } | undefined} The
 *   panel and a way to stop reading the queue, or nothing without the button.
 */
export function initQueue() {
  const button = document.getElementById('queue-toggle');
  if (!button) return undefined;
  const count = el('span', { class: 'queue-count', hidden: true });
  button.appendChild(count);
  const list = el('div', { class: 'queue-list', 'aria-live': 'polite' });
  const panel = el('div', { class: 'queue-panel card', id: 'queue-panel', role: 'dialog', 'aria-labelledby': 'queue-title', hidden: true },
    el('div', { class: 'queue-head' },
      el('h2', { id: 'queue-title' }, t('queue.title')),
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => close(true) }, icon('close', 18))),
    el('p', { class: 'muted small' }, t('queue.help')),
    list);
  button.setAttribute('aria-controls', 'queue-panel');
  document.body.appendChild(panel);  // out of the sidebar, which slides away on a phone
  let rows = [];
  let shown = null;     // the rows the list shows (it is drawn again only when they change)
  let lastError = '';   // a failing read is said once, not at every poll
  let failed = false;   // the last read failed: the list says so instead of "nothing running"

  function draw() {
    const n = rows.length;
    count.hidden = !n;
    button.classList.toggle('is-running', rows.some((r) => r.status === 'running'));
    count.textContent = num(n);
    button.setAttribute('aria-label', n ? tn('queue.button_n', n) : t('queue.title'));
    const sig = JSON.stringify([rows, failed]);
    if (panel.hidden || sig === shown) return;
    shown = sig;
    /* the keyboard stays on the same button of the same job */
    const focused = document.activeElement && list.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
    const job = focused && focused.closest('[data-job]') ? /** @type {HTMLElement} */ (focused.closest('[data-job]')).dataset.job : null;
    fill(list, failed
      ? el('p', { class: 'muted queue-empty queue-failed' }, icon('warning', 16), t('queue.failed'))
      : n
        ? queueTable(rows, cancel)
        : el('p', { class: 'muted queue-empty' }, icon('check', 16), t('queue.empty')));
    if (focused) {
      const again = (job && list.querySelector(`[data-job="${CSS.escape(job)}"] [data-act="cancel"]`)) || panel.querySelector('.icon-btn');
      again.focus();
    }
  }
  async function read() {
    try {
      rows = await loadQueue();
      lastError = '';
      failed = false;
    } catch (err) {
      failed = true;
      if (!panel.hidden && err.message !== lastError) toastError(err);
      lastError = err.message;
    }
    draw();
    lastRows = rows;
    document.dispatchEvent(new CustomEvent(QUEUE_ROWS, { detail: { rows } }));
  }
  /* slower while the panel is closed; the helper waits while the tab is hidden and reads once on return */
  const poller = poll(read, { every: () => (panel.hidden ? 15000 : 3000), tries: Infinity });
  const refresh = () => poller.start();
  async function cancel(row) {
    const ok = await confirmDialog({ title: t('queue.cancel_title'), text: t('queue.cancel_text', { what: tr(`job.kind.${row.kind}`, row.kind), project: row.project_name }), confirmLabel: t('queue.cancel_confirm'), cancelLabel: t('queue.keep') });
    if (!ok) return;
    try { await api('POST', row.cancel); } catch (err) { toastError(err); }
    refresh();
  }
  function open() {
    panel.hidden = false;
    shown = null;
    button.setAttribute('aria-expanded', 'true');
    document.dispatchEvent(new CustomEvent(PANEL_OPEN, { detail: { panel: 'queue' } }));
    draw();
    refresh();
    panel.querySelector('.icon-btn').focus();
  }
  function close(focusButton) {
    if (panel.hidden) return;
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (focusButton) focusBackTo(button).focus();
  }
  const toggle = () => (panel.hidden ? open() : close(true));
  button.addEventListener('click', toggle);
  document.addEventListener('keydown', (e) => {
    /* by the key's place (KeyQ): Option+Q on a Mac types another character */
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyQ') {
      if (document.querySelector('dialog[open]')) return;   // a window is open on top: it keeps the keyboard
      e.preventDefault();
      toggle();
    }
    else if (e.key === 'Escape' && !panel.hidden && !document.querySelector('dialog[open]')) close(true);
  });
  document.addEventListener('click', (e) => {
    /* a click in a window (Cancel of the confirmation closes it at once) or on a node a redraw removed is not outside */
    const target = /** @type {Element} */ (e.target);
    const inside = !target.isConnected || target.closest('dialog') || panel.contains(target) || button.contains(target);
    if (!panel.hidden && !inside && !document.querySelector('dialog[open]')) close(false);
  });
  refresh();
  return { open, close, stop: () => poller.stop() };
}
