/* The queue of heavy work, from any screen (#603): a button in the sidebar (and the shortcut Alt+Q) opens a
 * small panel with the trainings, pre-annotations, curation analyses and model exports that run or wait, with
 * their place in the queue, progress and Cancel. It reads the global queue (GET /api/queue, the scheduler of
 * #604) and cancels through the one cancel route of every job (POST /api/jobs/{id}/cancel). */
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
  return { id: j.id, project_id: j.project_id, kind: j.kind, status: j.status, done: j.done || 0, total: j.total || 0, message: j.message || '', created: j.created || '' };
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

/** One line of the panel: what, of which project (a link to its step), where it is, progress and Cancel. */
export function queueRow(row, onCancel) {
  const name = tr(`job.kind.${row.kind}`, row.kind);
  const where = row.status === 'running' ? t('queue.running') : row.position ? t('queue.position', { n: num(row.position) }) : t('queue.waiting');
  const href = row.project_id ? `/projects/${row.project_id}#${STEP_OF[row.kind] || 'images'}` : null;
  return el('li', { class: `queue-row st-${row.status}`, 'data-job': row.id },
    el('div', { class: 'queue-row-top' },
      el('strong', null, name),
      href ? el('a', { href, class: 'queue-project' }, row.project_name || `#${row.project_id}`) : null,
      statusBadge(row.status, where),
      row.cancel
        ? el('button', { type: 'button', class: 'btn small danger-outline', 'data-act': 'cancel', onclick: () => onCancel(row) }, t('queue.cancel'))
        : el('span', { class: 'muted small' }, t('queue.no_cancel'))),
    row.status === 'running'
      ? el('div', { class: 'queue-progress' }, progressBar(row.done, row.total, name), row.total ? el('span', { class: 'muted small' }, `${num(row.done)} / ${num(row.total)}`) : null)
      : null,
    row.status === 'running' && row.message ? el('p', { class: 'muted small queue-msg' }, jobMessage(row)) : null);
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

  function draw() {
    const n = rows.length;
    count.hidden = !n;
    button.classList.toggle('is-running', rows.some((r) => r.status === 'running'));
    count.textContent = num(n);
    button.setAttribute('aria-label', n ? tn('queue.button_n', n) : t('queue.title'));
    const sig = JSON.stringify(rows);
    if (panel.hidden || sig === shown) return;
    shown = sig;
    /* the keyboard stays on the same button of the same job */
    const focused = document.activeElement && list.contains(document.activeElement) ? document.activeElement : null;
    const job = focused && focused.closest('[data-job]') ? focused.closest('[data-job]').dataset.job : null;
    fill(list, n
      ? el('ul', { class: 'plain queue-rows' }, ...rows.map((r) => queueRow(r, cancel)))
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
    } catch (err) {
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
    const inside = !e.target.isConnected || e.target.closest('dialog') || panel.contains(e.target) || button.contains(e.target);
    if (!panel.hidden && !inside && !document.querySelector('dialog[open]')) close(false);
  });
  refresh();
  return { open, close, stop: () => poller.stop() };
}
