// @ts-check
/* The Activity page (#1590), /activity: one list of the jobs of every project, newest first, with the chips All,
 * Running (and how many run or wait), Done, Failed or cancelled and Versions, and the Project select. The jobs that
 * run or wait come from GET /api/queue every 3 s; the finished ones from GET /api/activity/history, 50 at a time
 * ("Load more"). The chip and the project are kept in the address (?status=running&project=3), so a reload and a
 * link keep them; the old #running and #history addresses open the chips that took their place. */
import { api } from '../shell/api.js';
import { el, fill } from '../shell/dom.js';
import { num, t } from '../shell/i18n.js';
import { poll } from '../shell/poll.js';
import { emptyState, errorState } from '../shell/widgets.js';
import { STATUSES, filtersHref, historyPath, readFilters } from './activity_filters.js';
import { fromEvent, fromQueue, jobRow } from './activity_rows.js';
import { cancelJob, menuItems, moveJob, readQueue } from './activity_running.js';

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

/** The list for the chosen chip: the live jobs first (All, Running), then the finished events. */
function drawList(s) {
  const { status } = s.filters;
  const live = status === 'all' || status === 'running' ? queueLines(s) : [];
  const done = status === 'running' ? [] : s.events;
  const pending = (status === 'running' && !s.queueSeen) || (status !== 'running' && s.loading && !s.events.length);
  if ((status === 'running' && s.queueFailed) || (status !== 'running' && s.failed)) {
    fill(s.body, errorState({ text: t('activity.failed') }, el('button', { type: 'button', class: 'btn small', onclick: () => { loadEvents(s, false); s.poller.start(); } }, t('activity.retry'))));
    return;
  }
  if (pending) { fill(s.body, el('p', { class: 'muted act-note' }, t('common.loading'))); return; }
  if (!live.length && !done.length) { fill(s.body, emptyState('check', { text: t(`activity.empty_${status}`), compact: true })); return; }
  const rows = live.map((line) => jobRow(line, () => menuItems(line, act, queueLines(s))));
  rows.push(...done.map((e) => { const line = fromEvent(e); return jobRow(line, () => menuItems(line, act, [])); }));
  const more = status !== 'running' && s.events.length < s.total
    ? el('div', { class: 'act-more-row' }, el('button', { type: 'button', class: 'btn', 'data-act': 'more', disabled: s.loading, onclick: () => loadEvents(s, true) }, t('activity.load_more')))
    : null;
  fill(s.body, el('ul', { class: 'plain act-list' }, ...rows), more);
}

/** Reads a page of finished events (the first one again unless `more`). */
async function loadEvents(s, more) {
  if (s.filters.status === 'running') return;
  const asked = filtersHref(s.filters);
  s.loading = true;
  s.failed = false;
  if (!more) { s.events = []; s.total = 0; }
  drawList(s);
  try {
    const page = await api('GET', historyPath(s.filters, s.events.length));
    if (asked !== filtersHref(s.filters)) return;   // the person chose something else meanwhile
    s.events = more ? [...s.events, ...page.items] : page.items;
    s.total = page.total;
  } catch { s.failed = true; }
  s.loading = false;
  drawList(s);
}

/** One read of the queue: the count of the chip and the live rows; a job that left it adds to the finished ones.
 *  The list is not drawn again while a row menu is open or when nothing changed, so a menu never vanishes. */
async function readLive(s) {
  const ids = (rows) => rows.map((r) => r.id).join();
  const before = { ids: ids(s.queue), sig: s.sig };
  try {
    s.queue = await readQueue();
    s.queueFailed = false;
  } catch { s.queueFailed = true; }
  s.sig = JSON.stringify(s.queue.map((r) => [r.id, r.status, r.position, r.done, r.total])) + s.queueFailed;
  const first = !s.queueSeen;
  s.queueSeen = true;
  drawChips(s);
  if (s.body.querySelector('[aria-expanded="true"]') || (!first && s.sig === before.sig)) return;
  if (!first && s.filters.status !== 'running' && ids(s.queue) !== before.ids) await loadEvents(s, false);
  else drawList(s);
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
  history.replaceState(null, '', filtersHref(filters));
  const s = { filters, projects: [], queue: [], events: [], total: 0, loading: false, failed: false, queueSeen: false, queueFailed: false, sig: '', poller: /** @type {any} */ (null),
    chips: el('div', { class: 'act-chips', role: 'group', 'aria-label': t('activity.filter_status') }),
    select: el('select', { id: 'act-project', 'data-filter': 'project' }),
    body: el('div', { class: 'act-panel', 'aria-live': 'polite' }) };
  s.chips.append(...STATUSES.map((key) => el('button', { type: 'button', class: 'act-chip', 'data-status': key, onclick: () => choose(s, { status: key }) })));
  s.select.onchange = () => choose(s, { project: s.select.value });
  fill(root, el('div', { class: 'act-bar' }, s.chips, el('label', { class: 'act-filter', for: 'act-project' }, el('span', { class: 'muted' }, t('activity.f_project')), s.select)), s.body);
  fillProjects(s);
  drawChips(s);
  s.poller = poll(() => readLive(s), { every: 3000, tries: Infinity, node: s.body });
  act.move = async (row, to) => { await moveJob(row, to); s.poller.start(); };
  act.cancel = async (row) => { await cancelJob(row); s.poller.start(); };
  api('GET', '/projects').then((list) => { s.projects = list; fillProjects(s); }, () => {});
  loadEvents(s, false);
  s.poller.start();
}
