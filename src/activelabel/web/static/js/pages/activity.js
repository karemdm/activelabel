// @ts-check
/* The Activity page (#1590), /activity: one list of the jobs of every project, newest first, with the chips All,
 * Running (and how many run or wait), Done, Failed or cancelled and Versions, and the Project select. The jobs that
 * run or wait come from the top bar's read of GET /api/queue (every 3 s here); the finished ones from GET /api/activity/history, 50 at a time
 * ("Load more"). The chip and the project are kept in the address (?status=running&project=3), so a reload and a
 * link keep them; the old #running and #history addresses open the chips that took their place. */
import { api } from '../shell/api.js';
import { cancelJob } from '../shell/job_cancel.js';
import { el, fill } from '../shell/dom.js';
import { num, t } from '../shell/i18n.js';
import { emptyState, errorState } from '../shell/widgets.js';
import { STATUSES, filtersHref, historyPath, readFilters } from './activity_filters.js';
import { newList, syncList } from './activity_list.js';
import { fromEvent, fromQueue } from './activity_rows.js';
import { jobName } from '../shell/activity_format.js';
import { menuItems, moveJob, showJobById } from './activity_running.js';
import { jobInAddress } from './activity_detail.js';
import { followQueue, refreshQueue } from '../shell/queue_indicator.js';

/** What the rows of the menu do; each one reads the queue again afterwards. */
const act = { move: async (_row, _to) => {}, cancel: async (_row) => {} };

/** The lines of the queue the filters keep. */
const queueLines = (s) => (s.filters.project ? s.queue.filter((r) => String(r.project_id) === s.filters.project) : s.queue).map(fromQueue);

/** The chips: the chosen one is pressed and Running carries how many jobs run or wait. */
function drawChips(s) {
  const count = s.queue.length;
  [...s.chips.children].forEach((chip) => {
    const key = /** @type {HTMLElement} */ (chip).dataset.status || '';
    chip.setAttribute('aria-pressed', String(key === s.filters.status));
    chip.textContent = key === 'running' && count ? `${t('activity.chip_running')} (${num(count)})` : t(`activity.chip_${key}`);
  });
}

/** The "Load more" button under the list: made once, then only shown, hidden or disabled. */
function moreRow(s) {
  if (!s.more) s.more = el('div', { class: 'act-more-row' }, el('button', { type: 'button', class: 'btn', 'data-act': 'more', onclick: () => loadEvents(s, true) }, t('activity.load_more')));
  const shown = s.filters.status !== 'running' && s.events.length < s.total;
  s.more.hidden = !shown;
  s.more.firstChild.disabled = s.loading;
  return s.more;
}

/** The list for the chosen chip: the live jobs first (All, Running), then the finished events. It is brought up to
 *  date row by row (activity_list.js), so a read that changed nothing visible touches nothing. */
function drawList(s) {
  const { status } = s.filters;
  const live = status === 'all' || status === 'running' ? queueLines(s) : [];
  const done = status === 'running' ? [] : s.events;
  const pending = (status === 'running' && !s.queueSeen) || (status !== 'running' && s.loading && !s.events.length);
  const lone = (node) => { s.list = null; fill(s.body, node); };
  if ((status === 'running' && s.queueFailed) || (status !== 'running' && s.failed)) {
    lone(errorState({ text: t('activity.failed') }, el('button', { type: 'button', class: 'btn small', onclick: () => { loadEvents(s, false); refreshQueue(); } }, t('activity.retry'))));
    return;
  }
  if (pending) { lone(el('p', { class: 'muted act-note' }, t('common.loading'))); return; }
  if (!live.length && !done.length) { lone(emptyState('check', { text: t(`activity.empty_${status}`), compact: true })); return; }
  const lines = [...live, ...done.map(fromEvent)];
  s.byId = new Map(lines.map((line) => [line.id, line]));
  if (!s.list) { s.list = newList(); fill(s.body, s.list, moreRow(s)); }
  syncList(s.list, lines, (line) => () => menuItems(s.byId.get(line.id) || line, act, line.status === 'running' || line.status === 'queued' ? queueLines(s) : []));
  moreRow(s);
}

/** Reads a page of finished events: the first one again (`more` false, it drops the old ones) or the next one. A
 *  read that a newer reset overtook is dropped, so the answers never mix. */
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

/** A job left the queue: reads the first page and puts the events that are new on top of the loaded ones, so the
 *  pages the person loaded stay. While a "Load more" runs it waits for it (`stale`). */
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

/** The text for the screen reader when a job started or left the queue (nothing for a change of progress). */
function announce(s, before) {
  const was = new Map(before.map((r) => [r.id, r]));
  const now = new Map(s.queue.map((r) => [r.id, r]));
  const started = s.queue.find((r) => r.status === 'running' && was.get(r.id)?.status !== 'running');
  const ended = before.find((r) => !now.has(r.id));
  const row = started || ended;
  if (!row) return;
  s.status.textContent = t(started ? 'activity.live_started' : 'activity.live_ended', { what: jobName(row.kind) });
}

/** One read of the queue: the count of the chip, the live rows and, when a job left it, the new finished events.
 *  A read that changed nothing leaves the list as it is; one that did patches only the rows that changed. */
async function readLive(s, rows, failed) {
  const before = { queue: s.queue, sig: s.sig };
  if (!failed) s.queue = rows;
  s.queueFailed = failed;
  s.sig = JSON.stringify(s.queue.map((r) => [r.id, r.status, r.position, r.done, r.total])) + s.queueFailed;
  const first = !s.queueSeen;
  s.queueSeen = true;
  drawChips(s);
  if (!first && s.sig === before.sig) return;
  if (!first) announce(s, before.queue);
  if (s.body.querySelector('[aria-expanded="true"]')) { s.sig = before.sig; s.queue = before.queue; return; }   // a menu is open: read again next time
  const left = before.queue.some((r) => !s.queue.some((q) => q.id === r.id));
  if (!first && left && s.filters.status !== 'running') await addNewest(s);
  drawList(s);
}

/** Changes a filter, keeps it in the address (no new history entry) and shows the new list. */
function choose(s, change) {
  s.filters = { ...s.filters, ...change };
  history.replaceState(null, '', filtersHref(s.filters));
  s.select.value = s.filters.project;
  drawChips(s);
  loadEvents(s, false);
  drawList(s);
}

/** The Project select: all projects, then each by name. */
function fillProjects(s) {
  fill(s.select, el('option', { value: '' }, t('activity.f_project_all')), ...s.projects.map((p) => el('option', { value: String(p.id) }, p.name)));
  s.select.value = s.filters.project;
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
  const s = { filters, projects: [], queue: [], events: [], total: 0, gen: 0, stale: false, list: null, more: null, byId: new Map(), loading: false, failed: false, queueSeen: false, queueFailed: false, sig: '',
    chips: el('div', { class: 'act-chips', role: 'group', 'aria-label': t('activity.filter_status') }),
    select: el('select', { id: 'act-project', 'data-filter': 'project' }),
    status: el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' }),
    body: el('div', { class: 'act-panel' }) };
  s.chips.append(...STATUSES.map((key) => el('button', { type: 'button', class: 'act-chip', 'data-status': key, onclick: () => choose(s, { status: key }) })));
  s.select.onchange = () => choose(s, { project: s.select.value });
  fill(root, el('div', { class: 'act-bar' }, s.chips, el('label', { class: 'act-filter', for: 'act-project' }, el('span', { class: 'muted' }, t('activity.f_project')), s.select)), s.status, s.body);
  fillProjects(s);
  drawChips(s);
  act.move = async (row, to) => { await moveJob(row, to); refreshQueue(); };
  act.cancel = async (row) => { await cancelJob(row, row.name); refreshQueue(); };
  api('GET', '/projects').then((list) => { s.projects = list; fillProjects(s); }, () => {})
    .then(() => (jobId ? showJobById(jobId, s.projects) : undefined));
  loadEvents(s, false);
  followQueue(s.body, (rows, failed) => readLive(s, rows, failed));
}
