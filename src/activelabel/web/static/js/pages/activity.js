// @ts-check
/* The Activity page (#1590), /activity: one list of the jobs of every project, newest first, with the chips All,
 * Running and waiting, Done, Failed, paused or canceled and Versions, the Project select under its label and Clear
 * finished processes in the head of the page (#4067, as the Continuous Learning). The jobs that
 * run or wait come from the top bar's read of GET /api/queue (every 3 s here); the finished ones from GET /api/activity/history, 50 at a time
 * ("Load more"). The chip and the project are kept in the address (?status=running&project=3), so a reload and a
 * link keep them; the old #running and #history addresses open the chips that took their place. */
import { api } from '../shell/api.js';
import { cancelJob } from '../shell/job_cancel.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { emptyState, errorState } from '../shell/widgets.js';
import { STATUSES, filtersHref, historyPath, readFilters } from './activity_filters.js';
import { newList, syncList } from './activity_list.js';
import { fromEvent, fromQueue } from './activity_rows.js';
import { bulkLabel, cancelWaiting, clearFinished, waitingIds } from './activity_bulk.js';
import { itemPicker } from '../shell/item_picker.js';
import { jobName } from '../shell/activity_format.js';
import { onLanguage } from '../shell/language.js';
import { menuItems, moveJob, openLine, pauseJob, resumeJob, showJobById } from './activity_running.js';
import { jobInAddress } from './activity_detail.js';
import { endedTotal, followQueue, refreshQueue } from '../shell/queue_indicator.js';
import { isActiveJob } from '../shell/job_status.js';

/** What the rows of the menu do; each one reads the queue again afterwards. */
const act = { move: async (_row, _to) => {}, cancel: async (_row) => {}, pause: async (_row) => {}, resume: async (_row) => {} };

/** The chips whose list can hold finished processes, so Clear finished processes shows on them. */
const CLEARABLE = ['all', 'done', 'failed'];

/**
 * The lines of the queue the filters keep.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 * @returns {object[]} The lines of the queue that the filters keep.
 */
const queueLines = (s) => (s.filters.project ? s.queue.filter((r) => String(r.project_id) === s.filters.project) : s.queue).map(fromQueue);

/**
 * The button that cancels every waiting job the list shows: only where the list shows jobs and 2 or more wait.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 */
function drawBulk(s) {
  const live = s.filters.status === 'all' || s.filters.status === 'running';
  const waiting = live ? waitingIds(queueLines(s)) : [];
  s.bulk.hidden = waiting.length < 2;
  if (!s.bulk.hidden) s.bulk.textContent = bulkLabel(waiting.length);
}

/**
 * The chips: the chosen one is pressed. How many jobs run or wait is told by the sidebar and the top bar, once each.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 */
function drawChips(s) {
  drawBulk(s);
  s.clear.textContent = t('activity.clear');
  s.clear.hidden = !CLEARABLE.includes(s.filters.status);
  s.clear.disabled = !s.events.length;   // nothing finished in the list: nothing to clear
  s.pickLabel.textContent = t('activity.f_project');
  [...s.chips.children].forEach((chip) => {
    const key = /** @type {HTMLElement} */ (chip).dataset.status || '';
    chip.setAttribute('aria-pressed', String(key === s.filters.status));
    fill(/** @type {HTMLElement} */ (chip), t(`activity.chip_${key}`));
  });
}

/**
 * The "Load more" button under the list: made once, then only shown, hidden or disabled.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 * @returns {HTMLElement} The row with the button.
 */
function moreRow(s) {
  if (!s.more) s.more = el('div', { class: 'act-more-row' }, el('button', { type: 'button', class: 'btn', 'data-act': 'more', onclick: () => loadEvents(s, true) }, t('activity.load_more')));
  const shown = s.filters.status !== 'running' && s.events.length < s.total;
  s.more.hidden = !shown;
  s.more.firstChild.disabled = s.loading;
  return s.more;
}

/**
 * The list for the chosen chip: the live jobs first (All, Running), then the finished events. It is brought up to
 *  date row by row (activity_list.js), so a read that changed nothing visible touches nothing.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 */
function drawList(s) {
  const { status } = s.filters;
  s.clear.disabled = !s.events.length;
  const live = status === 'all' || status === 'running' ? queueLines(s) : [];
  const done = status === 'running' ? [] : s.events;
  const pending = (status === 'running' && !s.queueSeen) || (status !== 'running' && s.loading && !s.events.length);
  const lone = (node) => { s.list = null; fill(s.body, node); };
  if ((status === 'running' && s.queueFailed) || (status !== 'running' && s.failed)) {
    lone(errorState({ text: t('activity.failed') }, el('button', { type: 'button', class: 'btn small', onclick: () => { loadEvents(s, false); refreshQueue(); } }, t('activity.retry'))));
    return;
  }
  if (pending) { lone(el('p', { class: 'muted act-note' }, t('common.loading'))); return; }
  if (!live.length && !done.length) { lone(emptyState('check', { title: t(`activity.empty_${status}`), text: t('activity.empty_hint'), level: 3 })); return; }
  const lines = [...live, ...done.map(fromEvent)];
  s.byId = new Map(lines.map((line) => [line.id, line]));
  if (!s.list) { s.list = newList(); fill(s.body, s.list, moreRow(s)); }
  syncList(s.list, lines, (line) => () => menuItems(s.byId.get(line.id) || line, act, isActiveJob(line) ? queueLines(s) : []), (line) => () => openLine(s.byId.get(line.id) || line));
  moreRow(s);
}

/**
 * Reads a page of finished events: the first one again (`more` false, it drops the old ones) or the next one. A
 *  read that a newer reset overtook is dropped, so the answers never mix.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 * @param {boolean} more True to read the next page, false to start again from the first.
 */
async function loadEvents(s, more) {
  if (s.filters.status === 'running') return;
  const gen = more ? s.gen : ++s.gen;
  s.loading = true;
  s.failed = false;
  if (!more) { s.events = []; s.total = 0; }
  drawList(s);
  try {
    const page = await api('GET', historyPath(s.filters, s.events.length));
    if (gen !== s.gen) return;   // a newer reset (another chip, project or retry) took over
    const known = new Set(s.events.map((e) => e.id));
    s.events = more ? [...s.events, ...page.items.filter((e) => !known.has(e.id))] : page.items;
    s.total = page.total;
  } catch { if (gen === s.gen) s.failed = true; }
  if (gen !== s.gen) return;
  s.loading = false;
  drawList(s);
  if (s.stale) { s.stale = false; await addNewest(s); }
}

/**
 * A job left the queue: reads the first page and puts the events that are new on top of the loaded ones, so the
 *  pages the person loaded stay. While a "Load more" runs it waits for it (`stale`).
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 */
async function addNewest(s) {
  if (s.filters.status === 'running') return;
  if (s.loading) { s.stale = true; return; }
  const gen = s.gen;
  try {
    const page = await api('GET', historyPath(s.filters, 0));
    if (gen !== s.gen || s.loading) { s.stale = s.stale || s.loading; return; }
    const known = new Set(s.events.map((e) => e.id));
    const fresh = page.items.filter((e) => !known.has(e.id));
    s.events = s.events.length && fresh.length < page.items.length ? [...fresh, ...s.events] : page.items;
    s.total = page.total;
    drawList(s);
  } catch { /* the next change of the queue reads it again */ }
}

/**
 * The text for the screen reader when a job started or left the queue (nothing for a change of progress).
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 * @param {Array<{id: string, kind: string, status: string}>} before The rows of the queue before this read.
 */
function announce(s, before) {
  const was = new Map(before.map((r) => [r.id, r]));
  const now = new Map(s.queue.map((r) => [r.id, r]));
  const started = s.queue.find((r) => r.status === 'running' && was.get(r.id)?.status !== 'running');
  const ended = before.find((r) => !now.has(r.id));
  const row = started || ended;
  if (!row) return;
  s.status.textContent = t(started ? 'activity.live_started' : 'activity.live_ended', { what: jobName(row.kind) });
}

/**
 * One read of the queue: the count of the chip, the live rows and, when a job left it, the new finished events.
 *  A read that changed nothing leaves the list as it is; one that did patches only the rows that changed.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 * @param {Array<any>} rows The rows of the queue this read gave.
 * @param {boolean} failed True when the queue could not be read.
 * @param {*} ended What the queue says of the jobs that ended (read with endedTotal).
 */
async function readLive(s, rows, failed, ended) {
  const before = { queue: s.queue, sig: s.sig, ended: s.endedCount };
  s.endedCount = failed ? before.ended : endedTotal(ended);
  const endedNews = before.ended !== undefined && s.endedCount !== before.ended;   // a job began and ended between two reads: no row ever showed it
  if (!failed) s.queue = rows;
  s.queueFailed = failed;
  s.sig = JSON.stringify(s.queue.map((r) => [r.id, r.status, r.position, r.done, r.total])) + s.queueFailed;
  const first = !s.queueSeen;
  s.queueSeen = true;
  drawChips(s);
  if (!first && s.sig === before.sig && !endedNews) return;
  if (!first) announce(s, before.queue);
  if (s.body.querySelector('[aria-expanded="true"]')) { s.sig = before.sig; s.queue = before.queue; s.endedCount = before.ended; return; }   // a menu is open: read again next time
  const left = endedNews || before.queue.some((r) => !s.queue.some((q) => q.id === r.id));
  if (!first && left && s.filters.status !== 'running') await addNewest(s);
  drawList(s);
}

/**
 * Changes a filter, keeps it in the address (no new history entry) and shows the new list.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 * @param {{status?: string, project?: string}} change The filters to change.
 */
function choose(s, change) {
  s.filters = { ...s.filters, ...change };
  history.replaceState(null, '', filtersHref(s.filters));
  if (!s.filters.project) s.picked = null;
  s.picker.setValue(s.picked);
  drawChips(s);
  loadEvents(s, false);
  drawList(s);
}

/**
 * The project filter: a search box over the projects, read from the server a page at a time (#1958).
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 * @returns {*} The picker (its node and setValue).
 */
function projectPicker(s) {
  return itemPicker({
    id: 'act-project', label: t('activity.f_project'), allText: t('activity.f_project_all'), hover: true,
    load: async (query, offset) => {
      const page = await api('GET', `/projects?${new URLSearchParams({ limit: '50', offset: String(offset), sort: 'name', q: query })}`);
      return { items: page.items, total: page.total };
    },
    text: (p) => p.name, key: (p) => String(p.id), meta: (p) => `#${p.id}`,
    onPick: (p) => { s.picked = p; choose(s, { project: p ? String(p.id) : '' }); },
  });
}

/**
 * The project of the address, named on the picker; a project that is gone keeps the filter and shows its number.
 * @param {Record<string, any>} s The state of the Activity page: the filters, the queue rows, the loaded events and the elements it draws into.
 */
async function nameProject(s) {
  if (!s.filters.project) return;
  try { s.picked = await api('GET', `/projects/${s.filters.project}`); } catch { s.picked = { id: Number(s.filters.project), name: `#${s.filters.project}` }; }
  s.picker.setValue(s.picked);
}

/**
 * Draws the page in #activity-root.
 * @returns {void}
 */
export function initActivity() {
  const root = document.getElementById('activity-root');
  if (!root) return;
  const filters = readFilters(location.search, location.hash);
  const jobId = jobInAddress(location.href);
  history.replaceState(null, '', filtersHref(filters));
  const s = { filters, queue: [], events: [], total: 0, gen: 0, stale: false, list: null, more: null, byId: new Map(), loading: false, failed: false, queueSeen: false, queueFailed: false, sig: '', endedCount: undefined,
    chips: el('div', { class: 'act-chips', role: 'group', 'aria-label': t('activity.filter_status') }),
    picked: null,
    clear: el('button', { type: 'button', class: 'btn', 'data-act': 'clear-finished' }),
    pickLabel: el('span', { class: 'act-pick-label', 'aria-hidden': 'true' }),
    bulk: el('button', { type: 'button', class: 'btn small', 'data-act': 'cancel-waiting', hidden: true }),
    status: el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' }),
    body: el('div', { class: 'act-panel' }) };
  s.chips.append(...STATUSES.map((key) => el('button', { type: 'button', class: 'act-chip', 'data-status': key, onclick: () => choose(s, { status: key }) })));
  s.picker = projectPicker(s);
  s.bulk.onclick = async () => { if (await cancelWaiting(waitingIds(queueLines(s)), s.picked ? s.picked.name : '')) refreshQueue(); };
  s.clear.onclick = async () => { if (await clearFinished(s.filters.project)) loadEvents(s, false); };
  document.querySelector('.page-head')?.append(s.clear);
  fill(root, el('div', { class: 'act-toolbar' }, s.chips, el('div', { class: 'act-filter' }, s.bulk, el('div', { class: 'act-pick' }, s.pickLabel, s.picker.node))), s.status, s.body);
  nameProject(s);
  drawChips(s);
  act.move = async (row, to) => { await moveJob(row, to); refreshQueue(); };
  act.cancel = async (row) => { await cancelJob(row, row.name); refreshQueue(); };
  act.pause = async (row) => { await pauseJob(row); refreshQueue(); };
  act.resume = async (row) => { await resumeJob(row); refreshQueue(); loadEvents(s, false); };
  if (jobId) api('GET', '/projects?brief=true').then((list) => showJobById(jobId, list), () => showJobById(jobId, []));   // the drawer names the project of the job
  onLanguage(root, () => { drawChips(s); s.list = null; drawList(s); });   // the names and the dates of the lines are built from the language
  loadEvents(s, false);
  followQueue(s.body, (rows, failed, ended) => readLive(s, rows, failed, ended));
}
