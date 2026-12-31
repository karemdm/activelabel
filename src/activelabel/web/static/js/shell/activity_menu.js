// @ts-check
/* What the popover of the activity indicator (#1389) shows: "Running" (up to 5 jobs, each with its status and what,
 * under it the project and the time left or the place in the queue, a thin progress bar and a cancel button),
 * "Recently finished" (up to 3, with the project, how long each took and when, #4067) and the link to the Activity
 * page. The project sits under the name, as on the Activity page and in the Continuous Learning. Pure builders: the
 * button, the reading and the cancel confirmation are in queue.js. */
import { el, icon } from './dom.js';
import { fmtDuration } from './duration.js';
import { fullName } from './explained.js';
import { num, t } from './i18n.js';
import { percent } from './numbers.js';
import { progressBar } from './widgets.js';
import { deletedProject, eventName, jobLabel, kindHref, relativeTime, shownStatus, statusDot, statusWord, timeLeft } from './activity_format.js';
import { isStoppedJob } from './job_status.js';

/** Running or waiting jobs the popover lists. */
export const MAX_RUNNING = 5;
/** Finished events the popover lists. */
export const MAX_RECENT = 3;

/**
 * The status word for screen readers only (the dot is the eye's).
 * @param {string} text The status word.
 * @returns {HTMLElement} The span.
 */
const hidden = (text) => el('span', { class: 'sr-only' }, text);

/**
 * The line under the name: the project and the other details, the empty ones left out ("Cats · 2m 05s · 3 days ago").
 * @param {string[]} parts The texts.
 * @returns {HTMLElement} The line.
 */
const subLine = (parts) => el('div', { class: 'muted small act-menu-sub' }, parts.filter(Boolean).join(' · '));

/**
 * The title of a line: a link to the place that made it, or plain text when it has none (#3330).
 * @param {string} text The title.
 * @param {string} href The address ('' when the line leads nowhere).
 * @returns {HTMLElement} The link or the span.
 */
const titleNode = (text, href) => (href ? fullName(el('a', { class: 'act-menu-title', href }, text), text) : el('span', { class: 'act-menu-title' }, text));

/**
 * Where a finished event leads: the place that made it, or the log of the Activity page for one that failed or was canceled.
 * @param {{id?: string, kind?: string, status: string, project_id?: number, project_deleted?: boolean}} event An event.
 * @returns {string} The address ('' when it leads nowhere).
 */
export function eventHref(event) {
  if (isStoppedJob(event)) return event.id ? `/activity?job=${encodeURIComponent(event.id)}` : '';
  return kindHref(event.kind || '', event);
}

/**
 * The project of a row as the line shows it: its name, or its id marked as deleted (as the Activity page does).
 * @param {{project_id?: number, project_name?: string, project_deleted?: boolean}} row A job or an event.
 * @returns {string} The text ('' for the work that belongs to no project).
 */
export function projectLabel(row) {
  if (!row.project_id) return '';
  if (row.project_deleted || !row.project_name) return deletedProject(row);
  return row.project_name;
}

/**
 * One running or waiting job: its status, what it is, a 4 px progress bar with the percentage (a running job) or its
 * place in the queue (a waiting one), and the cancel button.
 * @param {{id: string, kind: string, status: string, done: number, total: number, position: number|null, project_id: number, project_name: string, cancel: string|null, number?: number|null, version?: number|null, eta_seconds?: number|null}} row A row of rowsFromQueue.
 * @param {(row: object) => void} onCancel Called when the cancel button is pressed.
 * @returns {HTMLElement} The list item.
 */
export function runningRow(row, onCancel) {
  const name = jobLabel(row.kind, 'other', row);
  const running = row.status === 'running';
  const pct = row.total > 0 ? percent(row.done, row.total) : null;
  const where = row.position ? t('queue.position', { n: num(row.position) }) : t('queue.waiting');
  return el('li', { class: `act-menu-row st-${row.status}`, 'data-job': row.id },
    el('div', { class: 'act-menu-what' },
      statusDot(row.status, hidden(running ? t('queue.running') : t('queue.waiting'))),
      titleNode(name, kindHref(row.kind, row)),
      row.cancel ? el('button', { type: 'button', class: 'act-menu-x', 'data-act': 'cancel', 'aria-label': `${t('queue.cancel')}: ${name}`, title: t('queue.cancel'), onclick: () => onCancel(row) }, icon('close', 14)) : null),
    subLine([projectLabel(row), running ? timeLeft(row) : where]),
    running ? el('div', { class: 'act-menu-progress' }, progressBar(row.done, row.total, name), pct == null ? null : el('span', { class: 'act-menu-pct' }, `${num(pct)}%`)) : null);
}

/**
 * One finished event: its status and what it was, and under it the project, how long it took and how long ago.
 * @param {{id?: string, type: string, kind?: string, status: string, when: string, duration?: number|null, project_id?: number, project_name?: string, project_deleted?: boolean}} event An event of GET /api/activity/history.
 * @returns {HTMLElement} The list item.
 */
export function recentRow(event) {
  return el('li', { class: 'act-menu-row' },
    el('div', { class: 'act-menu-what' },
      statusDot(shownStatus(event), hidden(statusWord(shownStatus(event)))),
      titleNode(eventName(event), eventHref(event))),
    subLine([projectLabel(event), event.duration == null ? '' : fmtDuration(event.duration * 1000), relativeTime(event.when)]));
}

/**
 * A titled list of the popover.
 * @param {string} title The heading.
 * @param {HTMLElement[]} rows The list items.
 * @returns {HTMLElement} The section.
 */
const section = (title, rows) => el('section', { class: 'act-menu-section' }, el('h3', null, title), el('ul', null, ...rows));

/**
 * Where "See all activity" leads: the Running chip of the Activity page when jobs run or wait, else the whole list.
 * @param {object[]} rows The running and waiting jobs.
 * @param {boolean} failed Whether the queue could not be read (the whole list then).
 * @returns {string} The address.
 */
function seeAllHref(rows, failed) {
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
