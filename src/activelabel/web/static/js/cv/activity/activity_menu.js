// @ts-check
/* What the popover of the activity indicator (#1389) shows: "Running" (up to 5 jobs, each with its status, what and
 * of which project, a thin progress bar and a cancel button), "Recently finished" (up to 3) and the link to the
 * Activity page. Pure builders: the button, the reading and the cancel confirmation are in queue.js. */
import { el, icon } from '../../shell/dom.js';
import { num, t, tr } from '../../shell/i18n.js';
import { progressBar } from '../../shell/widgets.js';
import { eventName, relativeTime, statusDot, statusWord } from './activity_format.js';

/** Running or waiting jobs the popover lists. */
export const MAX_RUNNING = 5;
/** Finished events the popover lists. */
export const MAX_RECENT = 3;

/** The status word for screen readers only (the dot is the eye's). */
const hidden = (text) => el('span', { class: 'sr-only' }, text);

/** The job's name and the project it belongs to, in one line ("Training · Cats and dogs"). */
const titleOf = (name, project) => (project ? `${name} · ${project}` : name);

/**
 * One running or waiting job: its status, what it is, a 4 px progress bar with the percentage (a running job) or its
 * place in the queue (a waiting one), and the cancel button.
 * @param {{id: string, kind: string, status: string, done: number, total: number, position: number|null, project_id: number, project_name: string, cancel: string|null}} row A row of rowsFromQueue.
 * @param {(row: object) => void} onCancel Called when the cancel button is pressed.
 * @returns {HTMLElement} The list item.
 */
export function runningRow(row, onCancel) {
  const name = tr(`job.kind.${row.kind}`, row.kind);
  const running = row.status === 'running';
  const pct = row.total > 0 ? Math.min(100, Math.round((row.done / row.total) * 100)) : null;
  const where = row.position ? t('queue.position', { n: num(row.position) }) : t('queue.waiting');
  return el('li', { class: `act-menu-row st-${row.status}`, 'data-job': row.id },
    el('div', { class: 'act-menu-what' },
      statusDot(row.status, hidden(running ? t('queue.running') : t('queue.waiting'))),
      el('span', { class: 'act-menu-title' }, titleOf(name, row.project_name || (row.project_id ? `#${row.project_id}` : ''))),
      row.cancel ? el('button', { type: 'button', class: 'act-menu-x', 'data-act': 'cancel', 'aria-label': `${t('queue.cancel')}: ${name}`, title: t('queue.cancel'), onclick: () => onCancel(row) }, icon('close', 14)) : null),
    running
      ? el('div', { class: 'act-menu-progress' }, progressBar(row.done, row.total, name), pct == null ? null : el('span', { class: 'act-menu-pct' }, `${num(pct)}%`))
      : el('div', { class: 'muted small' }, where));
}

/**
 * One finished event: its status, what it was and of which project, and how long ago.
 * @param {{type: string, status: string, when: string, project_name?: string}} event An event of GET /api/activity/history.
 * @returns {HTMLElement} The list item.
 */
export function recentRow(event) {
  return el('li', { class: 'act-menu-row' },
    el('div', { class: 'act-menu-what' },
      statusDot(event.status, hidden(statusWord(event.status))),
      el('span', { class: 'act-menu-title' }, titleOf(eventName(event), event.project_name || '')),
      el('span', { class: 'muted small act-menu-when' }, relativeTime(event.when))));
}

/** A titled list of the popover. */
const section = (title, rows) => el('section', { class: 'act-menu-section' }, el('h3', null, title), el('ul', null, ...rows));

/**
 * Where "See all activity" leads: the Running chip of the Activity page when jobs run or wait, else the whole list.
 * @param {object[]} rows The running and waiting jobs.
 * @param {boolean} failed Whether the queue could not be read (the whole list then).
 * @returns {string} The address.
 */
export function seeAllHref(rows, failed) {
  if (failed) return '/activity';
  return rows.length ? '/activity?status=running' : '/activity';
}

/**
 * The body of the popover.
 * @param {object} o What to show.
 * @param {object[]} o.rows The running and waiting jobs (rowsFromQueue).
 * @param {object[]} o.recent The latest finished events (newest first).
 * @param {boolean} o.failed Whether the queue could not be read.
 * @param {(row: object) => void} o.onCancel Called when a cancel button is pressed.
 * @returns {HTMLElement[]} The sections and the footer link.
 */
export function menuBody({ rows, recent, failed, onCancel }) {
  const parts = [];
  if (failed) parts.push(el('p', { class: 'muted act-menu-note' }, icon('warning', 16), t('queue.failed')));
  else if (rows.length) parts.push(section(t('queue.section_running'), rows.slice(0, MAX_RUNNING).map((r) => runningRow(r, onCancel))));
  else parts.push(el('p', { class: 'muted act-menu-note' }, t('queue.nothing')));
  if (recent.length) parts.push(section(t('queue.section_recent'), recent.slice(0, MAX_RECENT).map(recentRow)));
  parts.push(el('a', { class: 'act-menu-foot', href: seeAllHref(rows, failed) }, t('queue.see_all')));
  return parts;
}
