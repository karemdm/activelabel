// @ts-check
/* The rows of the Activity page (#1590): a job or an event as one line, the same for both, as the Activity of the
 * Continuous Learning lays it out (#4067, #4581; its shell/activity.js `jobRow` and the `.activity-page-list` rules
 * of its shell.css): on the left the name in the language of the interface, a link (the one control that opens where
 * its result shows, else its details), and under it what the job gave, how long it took (a finished one) and the date
 * and time, to the second so two jobs of one kind differ; a running job also has its bar and the time left. Then the
 * project in a column of its own, the status as a badge (an icon and a word, never the colour alone) and last the
 * action of the row, so the statuses of every row line up. */
import { jobFailure } from '../shell/api.js';
import { fmtDuration } from '../shell/duration.js';
import { menuButton } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { explained, fullName } from '../shell/explained.js';
import { LOCALE, num, t } from '../shell/i18n.js';
import { lineResult } from './job_result.js';
import { percent } from '../shell/numbers.js';
import { progressBar } from '../shell/widgets.js';
import { jobLabel, projectCell, shownStatus, statusWord, timeLeft } from '../shell/activity_format.js';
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
export const fromEvent = (event) => ({ ...event, name: jobLabel(event.kind, event.type, { number: (event.result || {}).number, version: event.kind === 'version' ? (event.result || {}).version : null, params: event.params, status: event.status }), position: null, done: 0, total: 0 });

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

/** The icon of the badge of each status, as the CL's `STATE_ICON` (a job that waits has none: its place says it). */
const STATE_ICONS = /** @type {Record<string, string>} */ ({ running: 'refresh', done: 'check', failed: 'warning', cancelled: 'close', paused: 'pause', interrupted: 'info' });

/**
 * The badge of a status, as the CL's `stateBadge`: its icon and its word, in the tone of the status.
 * @param {string} status `queued`, `running`, `done`, `failed`, `cancelled`, `paused` or `interrupted`.
 * @param {string} text The words of the badge.
 * @returns {HTMLElement} The badge.
 */
export const stateBadge = (status, text) => el('span', { class: `badge act-badge st-${status}` }, STATE_ICONS[status] ? icon(STATE_ICONS[status], 14) : null, el('span', null, text));

/**
 * The status of a line as a badge; a running job adds how far it is ("Running · 16%"), one that waits its place.
 * @param {any} item A line of the list (fromQueue or fromEvent).
 * @returns {HTMLElement} The cell.
 */
function stateCell(item) {
  if (item.status === 'queued') return stateBadge('queued', t('queue.position', { n: num(item.position || 0) }));
  if (item.status !== 'running') return explained(el('span', null, stateBadge(shownStatus(item), statusWord(shownStatus(item)))), jobFailure(item));
  return stateBadge('running', item.total ? `${t('queue.running')} · ${num(percent(item.done, item.total))}%` : t('queue.running'));
}

/**
 * The bar of a running job, under its details (nothing for another line).
 * @param {any} item A line of the list.
 * @returns {HTMLElement|null} The bar.
 */
const barOf = (item) => (item.status === 'running' ? el('span', { class: `act-progress${item.total ? '' : ' indeterminate'}` }, progressBar(item.done, item.total, item.name)) : null);

/**
 * What shows of a line: when it changes, its row has to be patched.
 * @param {object} item A line (fromQueue or fromEvent).
 * @returns {string} A text that is equal for equal rows.
 */
export const rowSig = (item) => JSON.stringify([item.status, item.position, item.done, item.total, item.name, item.when, item.error, item.error_code, item.duration, item.eta_seconds]);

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
  const left = li.querySelector('.act-left');
  if (left) left.textContent = timeLeft(item);
  const bar = li.querySelector('.act-bar');
  if (bar) fill(/** @type {HTMLElement} */ (bar), barOf(item));
}

/**
 * The main entry of a menu: the one marked `main`, else the only one (#1635).
 * @param {{onclick?: () => void, menu?: boolean, main?: boolean, separator?: boolean}[]} entries The entries of a menu.
 * @returns {*} The entry, or null when the entries have none (they all go to a menu).
 */
const mainOf = (entries) => {
  const main = entries.find((entry) => entry.main) || (entries.length === 1 ? entries[0] : null);
  return main && main.onclick && !main.menu ? main : null;
};

/**
 * The entries of a menu without its main one, and without a separator at either end or after another.
 * @param {{onclick?: () => void, menu?: boolean, main?: boolean, separator?: boolean}[]} entries The entries of a menu.
 * @returns {*[]} The other entries.
 */
export const otherEntries = (entries) => {
  const rest = entries.filter((entry) => entry !== mainOf(entries));
  return rest.filter((entry, k) => !entry.separator || (k > 0 && k < rest.length - 1 && !rest[k - 1].separator));
};

/**
 * An entry of a menu as a button of its own.
 * @param {{label?: string, onclick?: () => void, disabled?: boolean}} entry The entry.
 * @param {string} name The name of the line (for the name of the button).
 * @returns {HTMLElement} The button.
 */
const entryButton = (entry, name) => el('button', { type: 'button', class: 'btn small', 'aria-label': `${entry.label}: ${name}`, disabled: !!entry.disabled, onclick: entry.onclick }, entry.label);

/**
 * What closes a row, the same in every row (#4626): its main action as a button (Pause, Cancel, Resume, else the
 * other one of the name's two), as the CL's shell/activity.js `liveRow` and `endedRow` give Pause and Resume a button;
 * then the one other entry as a second button, or the menu of the others when there are two or more (a menu never
 * holds a single entry).
 * @param {string} name The name of the line (for the label of the menu).
 * @param {() => {label?: string, onclick?: () => void, disabled?: boolean, separator?: boolean, menu?: boolean, main?: boolean}[]} items The entries of its menu.
 * @returns {HTMLElement} The buttons of the row.
 */
function actions(name, items) {
  const all = items();
  const main = mainOf(all);
  if (!main) return menuButton('more', t('activity.actions', { what: name }), items);
  const others = otherEntries(all).filter((entry) => entry.label);
  const more = others.length > 1 ? menuButton('more', t('activity.actions', { what: name }), () => otherEntries(items())) : null;
  return el('span', { class: 'act-buttons' }, entryButton(main, name), others.length === 1 ? entryButton(others[0], name) : more);
}

/**
 * One line of the list: the name and under it the details, then the project, the status and the action. Its name is
 * the one control that opens the place of the job or its details (a second "See details" button said the same,
 * #2085); the action only holds what the name does not do: the other one of the two, and moving, pausing and
 * canceling a job that runs or waits.
 * @param {object} item A line (fromQueue or fromEvent).
 * @param {() => {label?: string, onclick?: () => void, disabled?: boolean, separator?: boolean, menu?: boolean}[]} items The entries of its menu.
 * @param {() => void} open Opens the place or the details of the line.
 * @returns {HTMLElement} The list item.
 */
export function jobRow(item, items, open) {
  const name = fullName(el('button', { type: 'button', class: 'link-btn act-name', onclick: open }, item.name), item.name);
  return el('li', { class: `act-row st-${item.status}`, 'data-job': item.id, 'data-sig': rowSig(item), 'data-acts': actionsSig(item) },
    el('div', { class: 'act-main' }, name,
      el('div', { class: 'act-details' },
        el('span', { class: 'act-result', title: resultOf(item) }, resultOf(item)),
        el('span', { class: 'act-duration', title: t('activity.col_duration') }, tookOf(item)),
        el('span', { class: 'act-left' }, timeLeft(item)),
        el('span', { class: 'act-when' }, momentText(item.when))),
      el('div', { class: 'act-bar' }, barOf(item))),
    el('div', { class: 'act-project' }, projectCell(item)),
    el('div', { class: 'act-state' }, stateCell(item)),
    el('div', { class: 'act-actions' }, items().length ? actions(item.name, items) : null));
}

/**
 * How long a finished job took, for its details.
 * @param {{duration?: number|null}} item A line.
 * @returns {string} The time as the list of runs writes it ("20m 41s"), or '—' when unknown (#3264).
 */
export const durationText = (item) => (item.duration == null ? '—' : fmtDuration(item.duration * 1000));
