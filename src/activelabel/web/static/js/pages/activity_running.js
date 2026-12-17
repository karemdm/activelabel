// @ts-check
/* The "Running" tab of the Activity page (#1387): the heavy work of every project in the order it runs (the
 * running jobs first, then the queue), read from GET /api/queue every 3 s. A waiting job moves by its handle
 * (drag, or Alt+Up / Alt+Down) or by the menu of its row (POST /api/queue/<id>/move), and any job is cancelled
 * after a confirmation (POST /api/queue/<id>/cancel). */
import { clockText, rowsFromQueue } from './queue.js';
import { api } from '../shell/api.js';
import { confirmDialog, menuButton } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t, tr } from '../shell/i18n.js';
import { poll } from '../shell/poll.js';
import { dataTable } from '../shell/data_table.js';
import { toastError } from '../shell/toast.js';
import { errorState, progressBar } from '../shell/widgets.js';
import { openDetails } from './activity_detail.js';
import { recentRow } from '../cv/activity/activity_menu.js';
import { projectCell, relativeTime, statusDot } from '../cv/activity/activity_format.js';

/**
 * The place a waiting job takes after a move.
 * @param {{position: number|null, device: string}} row The job.
 * @param {number} step -1 to go up, 1 to go down.
 * @param {{position: number|null, device: string}[]} rows Every row of the table.
 * @returns {number|null} The new place in the lane, or null when the job is already at that end.
 */
export function stepPosition(row, step, rows) {
  if (!row.position) return null;
  const waiting = rows.filter((r) => r.position && r.device === row.device).length;
  const to = row.position + step;
  return to >= 1 && to <= waiting ? to : null;
}

/** The detail drawer of a running or waiting job. */
function showDetails(row) {
  const name = tr(`job.kind.${row.kind}`, row.kind);
  openDetails({
    title: name,
    jobId: row.id,
    fields: [
      [t('activity.col_status'), row.status === 'running' ? t('queue.running') : t('queue.waiting')],
      [t('activity.col_project'), projectCell({ ...row, project_deleted: row.project_id && !row.project_name })],
      [t('activity.col_started'), relativeTime(row.started || row.created)],
    ],
  });
}

/** The columns of the table; `act` has what the rows do (move, cancel). */
function columns(act, rows) {
  return [
    { key: 'handle', label: el('span', { class: 'sr-only' }, t('activity.col_handle')), cell: (r) => handleCell(r, act, rows) },
    { key: 'status', label: t('activity.col_status'), cell: (r) => statusDot(r.status, r.status === 'running' ? t('queue.running') : t('queue.position', { n: num(r.position || 0) })) },
    { key: 'job', label: t('activity.col_job'), cell: (r) => tr(`job.kind.${r.kind}`, r.kind) },
    { key: 'project', label: t('activity.col_project'), cell: (r) => projectCell({ ...r, project_deleted: r.project_id && !r.project_name }) },
    { key: 'progress', label: t('activity.col_progress'), cell: progressCell },
    { key: 'started', label: t('activity.col_started'), cell: (r) => relativeTime(r.started || r.created) || '—' },
    { key: 'duration', label: t('activity.col_duration'), numeric: true, secondary: true, cell: durationCell },
    { key: 'actions', label: el('span', { class: 'sr-only' }, t('activity.col_actions')), cell: (r) => menuCell(r, act, rows) },
  ];
}

/** Bar and percentage of a running job (an unfilled bar that moves when the total is not known). */
function progressCell(row) {
  if (row.status !== 'running') return '—';
  const pct = row.total ? Math.round((row.done / row.total) * 100) : 0;
  return el('span', { class: `act-progress${row.total ? '' : ' indeterminate'}` }, progressBar(row.done, row.total, tr(`job.kind.${row.kind}`, row.kind)), row.total ? el('span', null, `${num(pct)}%`) : null);
}

/** How long a running job has run; the clock of the page ticks it every second (`data-since`). */
function durationCell(row) {
  const since = Date.parse(row.started || '');
  if (row.status !== 'running' || Number.isNaN(since)) return '—';
  return el('span', { 'data-since': String(since) }, clockText((Date.now() - since) / 1000));
}

/** The handle of a waiting job: drag it, or press Alt+Up / Alt+Down on it. */
function handleCell(row, act, rows) {
  if (!row.position) return '';
  const label = t('activity.move_handle', { what: tr(`job.kind.${row.kind}`, row.kind) });
  const button = el('button', { type: 'button', class: 'icon-btn small act-handle', 'aria-label': label, title: label, draggable: 'true', 'data-act': `handle-${row.id}` }, icon('list', 16));
  button.addEventListener('dragstart', (e) => { e.dataTransfer && e.dataTransfer.setData('text/plain', row.id); act.dragging = row; });
  button.addEventListener('dragend', () => { act.dragging = null; });
  button.addEventListener('keydown', (e) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const to = stepPosition(row, e.key === 'ArrowUp' ? -1 : 1, rows);
    if (to) act.move(row, to);
  });
  return button;
}

/** The ⋯ menu of a row: move a waiting job, see its details, cancel it. */
function menuCell(row, act, rows) {
  return menuButton('more', t('activity.actions', { what: tr(`job.kind.${row.kind}`, row.kind) }), () => {
    const up = stepPosition(row, -1, rows);
    const down = stepPosition(row, 1, rows);
    return [
      ...(row.position ? [
        { label: t('activity.move_up'), disabled: !up, onclick: () => act.move(row, up) },
        { label: t('activity.move_down'), disabled: !down, onclick: () => act.move(row, down) },
        { separator: true },
      ] : []),
      { label: t('activity.details'), onclick: () => showDetails(row) },
      { label: t('queue.cancel'), onclick: () => act.cancel(row) },
    ];
  });
}

/** Lets a waiting row take a dragged handle: dropping it puts the dragged job at the place of the row. */
function wireDrops(box, act, rows) {
  box.querySelectorAll('tbody tr').forEach((tr) => {
    const row = rows.find((r) => r.id === /** @type {HTMLElement} */ (tr).dataset.key);
    if (!row || !row.position) return;
    tr.addEventListener('dragover', (e) => { if (act.dragging && act.dragging.device === row.device) e.preventDefault(); });
    tr.addEventListener('drop', (e) => {
      e.preventDefault();
      if (act.dragging && act.dragging.id !== row.id) act.move(act.dragging, row.position);
    });
  });
}

/** Finished events the tab lists when nothing runs. */
const RECENT = 5;

/**
 * What the tab says when nothing runs: a short line, the last finished events and the link to the History tab.
 * @param {object[]} recent The latest finished events (newest first).
 * @param {() => void} onHistory Opens the History tab.
 * @returns {HTMLElement} The block.
 */
export function idleBlock(recent, onHistory) {
  return el('div', { class: 'act-idle' },
    el('p', { class: 'muted' }, icon('check', 16), ' ', t('activity.running_empty')),
    recent.length ? el('ul', { class: 'plain act-idle-list' }, ...recent.map(recentRow)) : null,
    el('a', { href: '#history', 'data-act': 'full-history', onclick: (e) => { e.preventDefault(); onHistory(); } }, t('activity.see_history')));
}

/**
 * The tab's content.
 * @param {(rows: object[]) => void} onRows Called with the rows after each read (the tab shows their count).
 * @param {() => void} [onHistory] Opens the History tab (the link of the empty tab).
 * @returns {HTMLElement} The panel; it reads the queue while it is on the page.
 */
export function runningPanel(onRows, onHistory = () => {}) {
  const box = el('div', { class: 'act-panel', 'aria-live': 'polite' });
  const act = { dragging: null, move: null, cancel: null };
  const state = { rows: [], failed: false, recent: [], seen: false, hadRows: false };
  const draw = () => {
    const { rows } = state;
    if (state.failed) { fill(box, errorState({ text: t('activity.running_failed') }, el('button', { type: 'button', class: 'btn small', onclick: () => poller.start() }, t('activity.retry')))); return; }
    if (!rows.length) { fill(box, idleBlock(state.recent, onHistory)); return; }
    const table = dataTable({ columns: columns(act, rows), rows, rowKey: (r) => r.id, rowClass: (r) => `st-${r.status}`, caption: t('activity.tab_running'), className: 'act-table' });
    fill(box, table);
    wireDrops(box, act, rows);
  };
  const read = async () => {
    try {
      const snapshot = await api('GET', '/queue');
      const device = new Map(snapshot.items.map((i) => [i.id, i.device || '']));
      state.rows = rowsFromQueue(snapshot).map((r) => ({ ...r, device: device.get(r.id) || '' }));
      state.failed = false;
      if (!state.rows.length && (!state.seen || state.hadRows)) state.recent = (await api('GET', `/activity/history?limit=${RECENT}`).catch(() => ({ items: [] }))).items || [];
      state.hadRows = state.rows.length > 0;
      state.seen = true;
    } catch { state.failed = true; }
    draw();
    onRows(state.failed ? [] : state.rows);
  };
  const poller = poll(read, { every: 3000, tries: Infinity, node: box });
  act.move = async (row, position) => {
    try { await api('POST', `/queue/${encodeURIComponent(row.id)}/move`, { json: { position } }); } catch (err) { toastError(err); }
    poller.start();
  };
  act.cancel = async (row) => {
    const what = tr(`job.kind.${row.kind}`, row.kind);
    const ok = await confirmDialog({ title: t('queue.cancel_title'), text: t('queue.cancel_text', { what, project: row.project_name || `#${row.project_id}` }), confirmLabel: t('queue.cancel_confirm'), cancelLabel: t('queue.keep') });
    if (!ok) return;
    try { await api('POST', row.cancel); } catch (err) { toastError(err); }
    poller.start();
  };
  const tick = setInterval(() => {
    if (!box.isConnected) { clearInterval(tick); return; }
    box.querySelectorAll('[data-since]').forEach((node) => { node.textContent = clockText((Date.now() - Number(/** @type {HTMLElement} */ (node).dataset.since)) / 1000); });
  }, 1000);
  poller.start();
  return box;
}
