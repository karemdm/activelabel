// @ts-check
/* The "History" tab of the Activity page (#1387): the finished trainings, versions and jobs of every project
 * (GET /api/activity/history), newest first, with the filters Project, Type, Period and Status, 50 at a time
 * ("Load more") and a drawer with the details of a row. */
import { clockText } from './queue.js';
import { api } from '../shell/api.js';
import { dataTable } from '../shell/data_table.js';
import { menuButton } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { fmtDateTime, num, t } from '../shell/i18n.js';
import { emptyState, errorState } from '../shell/widgets.js';
import { openDetails } from './activity_detail.js';
import { EVENT_TYPES, eventName, projectCell, relativeTime, resultText, statusDot, statusWord } from '../cv/activity/activity_format.js';

/** Events read per page. */
export const PAGE = 50;
const PERIODS = ['all', 'today', '7d', '30d'];
const NO_FILTERS = { project: '', type: '', period: 'all', status: 'all' };

/**
 * The query of a read.
 * @param {{project: string, type: string, period: string, status: string}} filters The filters ('' is "all").
 * @param {number} offset The events to skip.
 * @returns {string} The path with its query string.
 */
export function historyPath(filters, offset) {
  const query = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
  if (filters.project) query.set('project', filters.project);
  if (filters.type) query.set('type', filters.type);
  if (filters.period !== 'all') query.set('period', filters.period);
  if (filters.status !== 'all') query.set('status', filters.status);
  return `/activity/history?${query}`;
}

/**
 * How long an event took.
 * @param {{duration?: number|null}} event An event of GET /api/activity/history.
 * @returns {string} The clock, or '—' when the start is unknown.
 */
export const durationText = (event) => (event.duration == null ? '—' : clockText(event.duration));

/** The detail drawer of an event. */
function showDetails(event) {
  openDetails({
    title: eventName(event),
    jobId: /^(run|version)-/.test(event.id) ? '' : event.id,
    fields: [
      [t('activity.col_status'), statusWord(event.status)],
      [t('activity.col_when'), fmtDateTime(event.when)],
      [t('activity.col_project'), projectCell(event)],
      [t('activity.col_duration'), durationText(event)],
      [t('activity.col_result'), resultText(event) || '—'],
    ],
  });
}

/** The columns of the table. */
const columns = () => [
  { key: 'when', label: t('activity.col_when'), cell: (e) => el('span', { title: fmtDateTime(e.when) }, relativeTime(e.when)) },
  { key: 'status', label: t('activity.col_status'), cell: (e) => statusDot(e.status, statusWord(e.status)) },
  { key: 'event', label: t('activity.col_event'), cell: eventName },
  { key: 'project', label: t('activity.col_project'), cell: projectCell },
  { key: 'duration', label: t('activity.col_duration'), numeric: true, secondary: true, cell: durationText },
  { key: 'result', label: t('activity.col_result'), cell: (e) => el('span', { class: e.status === 'failed' ? 'act-error' : null, title: resultText(e) || null }, resultText(e) || '—') },
  { key: 'actions', label: el('span', { class: 'sr-only' }, t('activity.col_actions')), cell: (e) => menuButton('more', t('activity.actions', { what: eventName(e) }), () => [{ label: t('activity.details'), onclick: () => showDetails(e) }]) },
];

/** A select with its own label, kept in step with the filters. */
function filterSelect(label, key, options, filters, onChange) {
  const select = el('select', { 'aria-label': label, 'data-filter': key, onchange: () => { filters[key] = select.value; onChange(); } },
    ...options.map(([value, text]) => el('option', { value, selected: filters[key] === value }, text)));
  return el('label', { class: 'act-filter' }, el('span', { class: 'muted' }, label), select);
}

/**
 * The tab's content.
 * @returns {HTMLElement} The panel; it reads the first page at once.
 */
export function historyPanel() {
  const filters = { ...NO_FILTERS };
  const state = { items: [], total: 0, projects: [], loading: false, failed: false, slow: false };
  const bar = el('div', { class: 'act-filters' });
  const body = el('div', { class: 'act-panel', 'aria-live': 'polite' });
  const root = el('div', null, bar, body);
  const clear = () => { Object.assign(filters, NO_FILTERS); drawBar(); load(false); };
  const drawBar = () => fill(bar,
    filterSelect(t('activity.f_project'), 'project', [['', t('activity.f_project_all')], ...state.projects.map((p) => [String(p.id), p.name])], filters, () => load(false)),
    filterSelect(t('activity.f_type'), 'type', [['', t('activity.f_type_all')], ...EVENT_TYPES.map((x) => [x, t(`activity.type_${x}`)])], filters, () => load(false)),
    filterSelect(t('activity.f_period'), 'period', PERIODS.map((x) => [x, t(`activity.p_${x}`)]), filters, () => load(false)),
    filterSelect(t('activity.f_status'), 'status', [['all', t('activity.s_all')], ['failed', t('activity.status_failed')]], filters, () => load(false)),
    el('span', { class: 'act-count muted' }, state.failed || !state.total ? '' : t('activity.showing', { shown: num(state.items.length), total: num(state.total) })));
  const draw = () => {
    drawBar();
    if (state.failed) { fill(body, errorState({ text: t('activity.history_failed') }, el('button', { type: 'button', class: 'btn small', onclick: () => load(false) }, t('activity.retry')))); return; }
    if (state.loading && !state.items.length) { fill(body, loadingBox(state, () => load(false))); return; }
    if (!state.items.length) {
      fill(body, emptyState('check', { text: t('activity.history_empty'), compact: true }, el('button', { type: 'button', class: 'btn small', onclick: clear }, t('activity.clear_filters'))));
      return;
    }
    fill(body, dataTable({ columns: columns(), rows: state.items, rowKey: (e) => e.id, caption: t('activity.tab_history'), className: 'act-table act-history' }),
      state.items.length < state.total
        ? el('div', { class: 'act-more-row' }, el('button', { type: 'button', class: 'btn', 'data-act': 'more', disabled: state.loading, onclick: () => load(true) }, t('activity.load_more')))
        : null);
  };
  const load = async (more) => {
    state.loading = true;
    state.failed = false;
    if (!more) { state.items = []; state.total = 0; }
    draw();
    try {
      const page = await api('GET', historyPath(filters, state.items.length));
      state.items = more ? [...state.items, ...page.items] : page.items;
      state.total = page.total;
    } catch { state.failed = true; }
    state.loading = false;
    draw();
  };
  api('GET', '/projects').then((list) => { state.projects = list; drawBar(); }, () => {});
  load(false);
  return root;
}

/** The skeleton of the table: it shows after 150 ms, and after 8 s the page says it is still loading. */
function loadingBox(state, retry) {
  const box = el('div', { class: 'act-skeleton', hidden: true, 'aria-hidden': 'true' }, ...[0, 1, 2, 3].map(() => el('div', { class: 'act-skeleton-row' })));
  const slow = el('p', { class: 'muted', hidden: true }, t('activity.loading_slow'), ' ', el('button', { type: 'button', class: 'btn small', onclick: retry }, t('activity.retry')));
  setTimeout(() => { box.hidden = !state.loading; box.removeAttribute('aria-hidden'); }, 150);
  setTimeout(() => { slow.hidden = !state.loading; }, 8000);
  return el('div', null, box, slow);
}
