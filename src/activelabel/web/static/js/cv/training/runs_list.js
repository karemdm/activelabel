// @ts-check
/* Step 5, Training: the runs a page at a time (#1775). The server filters, sorts and pages the runs and sums up all of
 * them; while a run is active the panel reads only the active runs, and the whole page now and then. Here too: the
 * figures above the table, the tag chips, the count of the runs the filter keeps and the pager, all from that summary. */
import { metricName } from '../common/names.js';
import { fmtScore, foldsDoneText } from './run_format.js';
import { api, readOnce } from '../../shell/api.js';
import { fill, el } from '../../shell/dom.js';
import { fmtDuration } from '../../shell/duration.js';
import { LOCALE, num, runName, t, tn } from '../../shell/i18n.js';
import { pager } from '../../shell/pager.js';
import { isActiveJob } from '../../shell/poll.js';

/** @typedef {import('./training_state.js').TrainingState} TrainingState */

/** Runs in one page of the table. */
export const PAGE_SIZE = 50;
/** Light reads (only the active runs) between two reads of the whole page and its summary. */
export const FULL_EVERY = 10;

/**
 * What the server says of every run, whatever page it sent.
 *
 * @typedef {object} RunsSummary
 * @property {number} total How many runs the project has.
 * @property {number} matched How many pass the filter.
 * @property {Record<string, number>} counts How many runs have each status.
 * @property {number[]} active The numbers of the queued and running runs.
 * @property {string[]} tags Every tag of the runs.
 * @property {object|null} best The finished run with the best result (null when the runs have different metrics).
 * @property {number|null} lead The run whose "Save as model" is the screen's primary action.
 * @property {{ms: number, timed: number}} time How long the ended runs trained, and how many have a duration.
 */

/** The summary before the first read. @type {RunsSummary} */
export const NO_RUNS = Object.freeze({ total: 0, matched: 0, counts: {}, active: [], tags: [], best: null, lead: null, time: { ms: 0, timed: 0 } });

/**
 * The query string of a page of runs.
 *
 * @param {{text?: string, tags?: Iterable<string>, status?: string}} filter The words, tags and status asked for.
 * @param {{key: string, dir: 'ascending'|'descending'}} sort The sorted column.
 * @param {number} page The page (0-based).
 * @returns {string} The query, without the "?".
 */
export function listQuery(filter, sort, page) {
  const params = filterParams(filter, sort);
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(page * PAGE_SIZE));
  return params.toString();
}

/**
 * The filter and the order of the table as query parameters (the list and its CSV take the same).
 *
 * @param {{text?: string, tags?: Iterable<string>, status?: string}} filter The words, tags and status asked for.
 * @param {{key: string, dir: 'ascending'|'descending'}} sort The sorted column.
 * @returns {URLSearchParams} The parameters.
 */
export function filterParams(filter, sort) {
  const params = new URLSearchParams({ sort: sort.key, desc: String(sort.dir === 'descending') });
  const text = String(filter.text || '').trim();
  if (text) params.set('q', text);
  if (filter.status) params.set('status', filter.status);
  for (const tag of filter.tags || []) params.append('tag', tag);
  return params;
}

/**
 * The summary of an answer of the list.
 *
 * @param {object} d The answer of `GET /runs`.
 * @returns {RunsSummary} The summary.
 */
export function summaryOf(d) {
  const runs = d.runs || [];
  return {
    total: d.total ?? runs.length,
    matched: d.matched ?? runs.length,
    counts: d.counts || {},
    active: d.active || runs.filter(isActiveJob).map((r) => r.number),
    tags: d.tags || [],
    best: d.best || null,
    lead: d.lead ?? null,
    time: d.time || { ms: 0, timed: 0 },
  };
}

/**
 * The runs of a page with the fresh reads of some of them put in their place.
 *
 * @param {object[]} runs The runs of the page.
 * @param {object[]} fresh Runs read again.
 * @returns {object[]} The page, in its order.
 */
export function mergeRuns(runs, fresh) {
  const byNumber = new Map(fresh.map((r) => [r.number, r]));
  return runs.map((r) => byNumber.get(r.number) || r);
}

/**
 * Whether the next read can be a light one: the page was read, runs are active and it is not time for the whole page.
 *
 * @param {TrainingState} state The panel's state.
 * @returns {boolean} True when only the active runs need reading.
 */
export function lightReadDue(state) {
  return !state.full && !!state.loaded && !!state.info && state.info.active.length > 0 && (state.lightReads || 0) < FULL_EVERY;
}

/**
 * Reads the runs: only the active ones when that is enough, else the page and the summary of every run. An active run
 * that ended (or went away), or a change in how many runs the project has, makes the next read a whole one, as its result changes the summary.
 *
 * @param {TrainingState} state The panel's state; `runs`, `live`, `info`, `pageNo`
 *   and `lightReads` are set.
 * @returns {Promise<void>}
 */
export async function readRuns(state) {
  if (lightReadDue(state)) {
    const wanted = state.info.active;
    const d = await api('GET', `/projects/${state.projectId}/runs?numbers=${wanted.join(',')}`);
    const fresh = d.runs || [];
    // a different total means runs were created or deleted elsewhere: the whole list is read
    if (fresh.length === wanted.length && fresh.every(isActiveJob) && (d.total ?? state.info.total) === state.info.total) {
      state.lightReads = (state.lightReads || 0) + 1;
      state.runs = mergeRuns(state.runs, fresh);
      state.live = fresh;
      return;
    }
  }
  state.full = false;
  state.lightReads = 0;
  const d = await readOnce(state, !state.loaded && defaultView(state), () => api('GET', `/projects/${state.projectId}/runs?${listQuery(state.runFilter, state.runSort, state.pageNo)}`));
  const info = summaryOf(d);
  const last = Math.max(0, Math.ceil(info.matched / PAGE_SIZE) - 1);
  if (state.pageNo > last) {   // the page emptied (runs deleted, a narrower filter): the last one with runs
    state.pageNo = last;
    state.full = true;
    await readRuns(state);
    return;
  }
  state.runs = d.runs || [];
  state.info = info;
  state.live = state.runs.filter(isActiveJob);
}

/**
 * Whether the filter keeps only some runs (words, a status or tags).
 *
 * @param {{text?: string, tags?: Set<string>, status?: string}} filter The filter.
 * @returns {boolean} True when something is asked for.
 */
export const filtering = (filter) => !!(String(filter.text || '').trim() || filter.status || (filter.tags && filter.tags.size));

/**
 * Whether the page shown is the one the rest of the project page reads (the newest runs, nothing filtered).
 *
 * @param {TrainingState} state The panel's state.
 * @returns {boolean} True on the first page of every run, newest first.
 */
export const defaultView = (state) => state.pageNo === 0 && !filtering(state.runFilter) && state.runSort.key === 'number' && state.runSort.dir === 'descending';

/**
 * How long the runs trained: the ended ones as the server summed them, plus the active ones until now.
 *
 * @param {RunsSummary} info The summary.
 * @param {object[]} live The active runs as read last.
 * @param {(r: object) => (number|null)} durationMs How long a run has taken.
 * @returns {{ms: number, timed: number}} The time and how many runs it counts.
 */
export function trainedTime(info, live, durationMs) {
  const times = live.map(durationMs).filter((ms) => Number.isFinite(ms) && ms > 0);
  return { ms: info.time.ms + times.reduce((a, b) => a + b, 0), timed: info.time.timed + times.length };
}

/**
 * A metric's name inside a sentence ("Melhor acurácia"): a word starts in lower case, a name such as mAP50-95 or
 * F1 stays as it is (#1772).
 *
 * @param {string} name The metric's name.
 * @returns {string} The name as written inside a sentence.
 */
export const inSentence = (name) => (/^\p{Lu}\p{Ll}/u.test(name) ? name.charAt(0).toLocaleLowerCase(LOCALE) + name.slice(1) : name);

/** The number of runs from which the summary figures appear above the table. */
const STATS_FROM = 3;

/**
 * Draws the figures above the runs: the best result (one metric for all runs), how many runs and how long they
 * trained (#866). The model of the best run is named only when the catalog knows it (#1772).
 *
 * @param {TrainingState} state The panel's state; `statsSig` is set.
 * @returns {void}
 */
export function drawStats(state) {
  const { info } = state;
  const b = info.best;
  const metric = b ? state.runMetric(b) : '';
  const time = trainedTime(info, state.live || [], state.durationMs);
  const c = info.counts;
  const sig = JSON.stringify([b && b.number, b && b.best, metric, info.total, c, Math.round(time.ms / 60000), time.timed, state.catalog ? 1 : 0]);
  state.statsBox.hidden = info.total < STATS_FROM;   // the figures of one or two runs say what the table already shows (#2087)
  if (sig === state.statsSig) return;
  state.statsSig = sig;
  const stat = (key, value, detail) => el('div', { class: 'rt-stat', 'data-stat': key },
    el('span', { class: 'rt-stat-k' }, t(`rs.${key}`, { metric: metric ? inSentence(metricName(metric)) : '' })),
    el('strong', { class: 'rt-stat-v' }, value), detail ? el('span', { class: 'rt-stat-d muted' }, detail) : null);
  const model = b && (state.modelOf(b.model) || (b.models && b.models.length > 1)) ? state.modelText(b) : '';
  fill(state.statsBox,
    b && metric ? stat('best', fmtScore(b.best.value), [b.name ? `${runName(b.number)} ${b.name}` : runName(b.number), model, foldsDoneText(b.best.folds_done, b.best.folds)].filter(Boolean).join(' · ')) : null,
    stat('runs', num(info.total), [c.running ? t('rs.running', { n: c.running }) : '', c.queued ? t('rs.queued', { n: c.queued }) : '', c.failed ? t('rs.failed', { n: c.failed }) : ''].filter(Boolean).join(' · ')),
    time.timed ? stat('time', fmtDuration(time.ms), time.timed > 1 ? t('rs.mean', { time: fmtDuration(time.ms / time.timed) }) : '') : null);
}

/**
 * Draws one chip per tag of the runs; the chosen ones keep only the runs that have them all. A chosen tag stays
 * until it is pressed again, even when no run has it any more.
 *
 * @param {TrainingState} state The panel's state; `tagSig` is set.
 * @param {() => void} onChange Called when a chip is pressed.
 * @returns {void}
 */
export function drawTagFilter(state, onChange) {
  const tags = state.info.tags;
  const sig = JSON.stringify([tags, [...state.runFilter.tags]]);
  if (sig === state.tagSig) return;
  state.tagSig = sig;
  const focused = document.activeElement && state.tagBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.tag : null;
  const chosen = [...new Set([...tags, ...state.runFilter.tags])];
  fill(state.tagBox, ...chosen.map((tag) => el('button', {
    type: 'button', class: `chip-btn${state.runFilter.tags.has(tag) ? ' active' : ''}`, 'aria-pressed': state.runFilter.tags.has(tag) ? 'true' : 'false', 'data-tag': tag,
    onclick: () => { if (state.runFilter.tags.has(tag)) state.runFilter.tags.delete(tag); else state.runFilter.tags.add(tag); onChange(); },
  }, tag)));
  if (focused) { const again = /** @type {HTMLElement[]} */ ([...state.tagBox.children]).find((b) => b.dataset.tag === focused); if (again) again.focus(); }
}

/**
 * Draws how many runs the filter keeps ("12 de 302 treinos"; nothing when it keeps them all) and, when they fill more
 * than a page, the pager under the table.
 *
 * @param {TrainingState} state The panel's state.
 * @param {(page: number) => void} onGo Called with the page asked for.
 * @returns {void}
 */
export function drawCount(state, onGo) {
  const { info } = state;
  state.countText.textContent = filtering(state.runFilter) ? tn('rt.count_of', info.total, { matched: num(info.matched) }) : '';
  const focused = document.activeElement && state.pagerBox.contains(document.activeElement);
  fill(state.pagerBox, info.matched > PAGE_SIZE ? pager({ page: state.pageNo, size: PAGE_SIZE, total: info.matched, onGo, id: 'tr-pager' }) : null);
  if (focused) { const again = /** @type {HTMLElement|null} */ (state.pagerBox.querySelector('[aria-current="page"]')); if (again) again.focus(); }
}
