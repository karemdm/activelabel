// @ts-check
/* The rows of the Activity page (#1590): a job or an event as one line, the same for both. On the left the name in
 * the language of the interface (the one control that opens its details) and the date and time, to the second so two
 * jobs of one kind differ; then the project, what the job gave and how long it took (a finished one); on the right
 * the status, with the progress of a running job, and the menu of the row. */
import { jobFailure } from '../shell/api.js';
import { fmtDuration } from '../shell/duration.js';
import { menuButton } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { explained, fullName } from '../shell/explained.js';
import { LOCALE, num, t } from '../shell/i18n.js';
import { lineResult } from './job_result.js';
import { percent } from '../shell/numbers.js';
import { progressBar } from '../shell/widgets.js';
import { jobLabel, projectCell, shownStatus, statusDot, statusWord } from '../shell/activity_format.js';
import { isActiveJob } from '../shell/job_status.js';

/**
 * A row of the queue as a line of the list.
 * @param {{id: string, kind: string, status: string, position: number|null, done: number, total: number, project_id: number, project_name: string, started?: string, created?: string, number?: number|null, version?: number|null}} row A row of rowsFromQueue.
 * @returns {object} The line.
 */
export const fromQueue = (row) => ({
  ...row, name: jobLabel(row.kind, 'other', row), when: row.started || row.created || '', project_deleted: !!row.project_id && !row.project_name, error: '',
});

/**
 * An event of the history as a line of the list.
 * @param {{id: string, kind: string, type: string, status: string, when: string, project_id: number, project_name: string, project_deleted: boolean, error?: string, result?: object, params?: object}} event An event of GET /api/activity/history.
 * @returns {object} The line.
 */
export const fromEvent = (event) => ({ ...event, name: jobLabel(event.kind, event.type, { number: (event.result || {}).number, version: event.kind === 'version' ? (event.result || {}).version : null, params: event.params }), position: null, done: 0, total: 0 });

/**
 * A moment to the second, in the date style of the other tables ("Dec 24, 2026, 3:04:05 PM"), so two jobs of one kind started in the same minute differ.
 * @param {string} iso The moment as the server writes it.
 * @returns {string} The text, or '' when it cannot be read.
 */
export const momentText = (iso) => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'medium' });
};

/**
 * What a finished line gave, in words (a job that runs or waits has nothing yet).
 * @param {any} item A line of the list (fromQueue or fromEvent).
 * @returns {string} The text of the result.
 */
const resultOf = (item) => (isActiveJob(item) ? '' : lineResult(item));

/**
 * How long a finished line took ('' while it runs or waits, or when unknown).
 * @param {any} item A line of the list (fromQueue or fromEvent).
 * @returns {string} The duration as text.
 */
const tookOf = (item) => (isActiveJob(item) || item.duration == null ? '' : durationText(item));

/**
 * The status of a line: the dot and its word, and for a running job the bar and the percentage.
 * @param {any} item A line of the list (fromQueue or fromEvent).
 * @returns {HTMLElement} The cell.
 */
function stateCell(item) {
  if (item.status === 'queued') return statusDot('queued', t('queue.position', { n: num(item.position || 0) }));
  if (item.status !== 'running') return explained(el('span', null, statusDot(shownStatus(item), statusWord(shownStatus(item)))), jobFailure(item));
  const pct = percent(item.done, item.total);
  return el('span', { class: 'act-running' }, statusDot('running', t('queue.running')),
    el('span', { class: `act-progress${item.total ? '' : ' indeterminate'}` }, progressBar(item.done, item.total, item.name), item.total ? el('span', null, `${num(pct)}%`) : null));
}

/**
 * What shows of a line: when it changes, its row has to be patched.
 * @param {object} item A line (fromQueue or fromEvent).
 * @returns {string} A text that is equal for equal rows.
 */
export const rowSig = (item) => JSON.stringify([item.status, item.position, item.done, item.total, item.name, item.when, item.error, item.error_code, item.duration]);

/**
 * What decides the entries of the menu of a line: a job that waits can move and be canceled, one that runs only be
 * canceled, a finished one has none.
 * @param {{status: string, position?: number|null}} item A line.
 * @returns {string} A text that is equal while the entries are the same.
 */
const actionsSig = (item) => `${item.status}|${item.position ? 'lane' : ''}`;

/**
 * Patches a row to show a line again (the status, the bar, the percentage), without making the row anew: the focus
 * on its link or its menu button stays. The menu or Cancel button is made again only when the entries change (a job
 * that ended must not keep its Cancel button), not at every step of a running job.
 * @param {HTMLElement} li The row made by jobRow.
 * @param {object} item The line it shows now.
 * @param {() => {label?: string, onclick?: () => void, disabled?: boolean, separator?: boolean, menu?: boolean}[]} items The entries of its menu.
 * @returns {void}
 */
export function patchRow(li, item, items) {
  li.className = `act-row st-${item.status}`;
  li.dataset.sig = rowSig(item);
  const cell = li.querySelector('.act-actions');
  if (cell && li.dataset.acts !== actionsSig(item)) {
    li.dataset.acts = actionsSig(item);
    fill(cell, items().length ? actions(item.name, items) : null);
  }
  const state = li.querySelector('.act-state');
  if (state) fill(state, stateCell(item));
  const name = li.querySelector('.act-name');
  if (name) name.textContent = item.name;
  const when = li.querySelector('.act-when');
  if (when) when.textContent = momentText(item.when);
  const result = li.querySelector('.act-result');
  if (result) { result.textContent = resultOf(item); result.setAttribute('title', resultOf(item)); }
  const took = li.querySelector('.act-duration');
  if (took) took.textContent = tookOf(item);
}

/**
 * What closes a row: the menu of its entries, or just the button when it has only one (#1635).
 * @param {string} name The name of the line (for the label of the menu).
 * @param {() => {label?: string, onclick?: () => void, disabled?: boolean, separator?: boolean, menu?: boolean}[]} items The entries of its menu.
 * @returns {HTMLElement} The button of the only entry, or the button that opens the menu.
 */
function actions(name, items) {
  const only = items();
  if (only.length !== 1 || !only[0].onclick || only[0].menu) return menuButton('more', t('activity.actions', { what: name }), items);
  return el('button', { type: 'button', class: 'btn small', 'aria-label': `${only[0].label}: ${name}`, onclick: only[0].onclick }, only[0].label);
}

/**
 * One line of the list. Its name is the one control that opens the details (a second "See details" button said the
 * same, #2085); the menu only holds what the name does not do: moving and canceling a job that runs or waits.
 * @param {object} item A line (fromQueue or fromEvent).
 * @param {() => {label?: string, onclick?: () => void, disabled?: boolean, separator?: boolean, menu?: boolean}[]} items The entries of its menu.
 * @param {() => void} open Opens the details of the line.
 * @returns {HTMLElement} The list item.
 */
export function jobRow(item, items, open) {
  const name = fullName(el('button', { type: 'button', class: 'link-btn act-name', onclick: open }, item.name), item.name);
  return el('li', { class: `act-row st-${item.status}`, 'data-job': item.id, 'data-sig': rowSig(item), 'data-acts': actionsSig(item) },
    el('div', { class: 'act-main' }, name, el('span', { class: 'act-when muted' }, momentText(item.when))),
    el('div', { class: 'act-project' }, projectCell(item)),
    el('div', { class: 'act-result muted', title: resultOf(item) }, resultOf(item)),
    el('div', { class: 'act-duration muted', title: t('activity.col_duration') }, tookOf(item)),
    el('div', { class: 'act-state' }, stateCell(item)),
    el('div', { class: 'act-actions' }, items().length ? actions(item.name, items) : null));
}

/**
 * How long a finished job took, for its details.
 * @param {{duration?: number|null}} item A line.
 * @returns {string} The time as the list of runs writes it ("20m 41s"), or '—' when unknown (#3264).
 */
export const durationText = (item) => (item.duration == null ? '—' : fmtDuration(item.duration * 1000));
