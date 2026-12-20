// @ts-check
/* The runs of the Training step as a table (#866): name, tags and note, status, model, best result and duration,
   sorted by any column and filtered by text and by tags, with the button that saves a run as a model, a menu with the
   other actions and the notes of a run (failure, warnings, alerts) under its row. */
import { compareCheck } from '../models/compare.js';
import { dataTable } from '../../shell/data_table.js';
import { el, icon } from '../../shell/dom.js';
import { runName, t } from '../../shell/i18n.js';

const STATUS_ORDER = { running: 0, queued: 1, done: 2, failed: 3, cancelled: 4, skipped: 5 };
/** The columns of a training run that change on every read (its progress and the time it has taken): they are
 *  drawn again in their cells instead of the whole table (#1772). */
export const LIVE_COLUMNS = ['status', 'duration'];

/**
 * The tags of the runs, each once, in alphabetical order.
 *
 * @param {object[]} runs The runs.
 * @returns {string[]} The tags.
 */
export function allTags(runs) {
  return [...new Set(runs.flatMap((r) => (Array.isArray(r.tags) ? r.tags : [])))].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/**
 * The runs that match the filter: every word of the text in the number, name, note or tags, and every chosen tag.
 *
 * @param {object[]} runs The runs.
 * @param {{text?: string, tags?: Iterable<string>}} filter The text typed and the tags chosen.
 * @returns {object[]} The runs kept, in their order.
 */
export function filterRuns(runs, { text = '', tags = [] } = {}) {
  const words = String(text).toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const wanted = [...tags];
  return runs.filter((r) => {
    const own = Array.isArray(r.tags) ? r.tags : [];
    if (!wanted.every((tag) => own.includes(tag))) return false;
    const hay = [`#${r.number}`, r.name || '', r.note || '', ...own].join(' ').toLocaleLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * Draws the runs table.
 *
 * Each cell carries the key of its column (`data-col`), so {@link updateRunCells} can draw the live ones again.
 *
 * @param {object} o
 * @param {object[]} o.runs The runs to show (already filtered).
 * @param {{key: string, dir: 'ascending'|'descending'}} o.sort The sorted column.
 * @param {(sort: object) => void} o.onSort Called with a new sort.
 * @param {Set<number>} o.chosen The runs chosen for the comparison.
 * @param {(r: object) => boolean} o.comparable Whether a run can be compared.
 * @param {(n: number, on: boolean) => void} o.onChoose Called when a run is chosen or left out.
 * @param {(n: number) => void} o.onOpen Opens the details of a run.
 * @param {(r: object) => (Node|null)} o.saved The button that saves a run as a model, or the link to its model.
 * @param {(r: object) => (string|null)} o.foldNote Why the best result of a run over the folds is optimistic (null for other runs).
 * @param {(r: object) => Node} o.menu The menu of a run's row.
 * @param {(r: object) => (Node|null)} o.notes What is written under a run's row, if anything.
 * @param {(r: object) => Node} o.status The badge of a run (with its progress while it trains).
 * @param {(r: object) => string} o.modelText The model of a run.
 * @param {string} o.metricLabel The name of the metric of the best result, empty when the runs have different ones.
 * @param {(v: number) => string} o.fmtVal Formats a result.
 * @param {(r: object) => (number|null)} o.durationMs How long a run took (or has taken).
 * @param {(ms: number) => string} o.fmtDuration Formats a duration.
 * @param {(n: number) => (string|null)} [o.colorOf] The colour of a run's curves in the comparison, if drawn.
 * @returns {HTMLElement} The table.
 */
export function runsTable(o) {
  return dataTable({
    columns: runColumns(o), rows: o.runs, sort: o.sort, onSort: o.onSort, caption: t('rt.caption'), className: 'rt-table',
    rowKey: (r) => String(r.number), rowDetail: o.notes, rowClass: (r) => (o.chosen.has(r.number) ? 'is-chosen' : ''),
  });
}

/**
 * Draws again, in place, the live cells ({@link LIVE_COLUMNS}) of the runs of a table drawn by {@link runsTable}:
 * the rest of the table, and a menu or dialog open on it, stays as it is (#1772).
 *
 * @param {HTMLElement} box What holds the table.
 * @param {object} o What {@link runsTable} was given, with the runs as read now.
 * @returns {void}
 */
export function updateRunCells(box, o) {
  const live = runColumns(o).filter((c) => LIVE_COLUMNS.includes(c.key));
  for (const r of o.runs) {
    const row = box.querySelector(`tr[data-key="${r.number}"]`);
    for (const c of row ? live : []) {
      const td = row.querySelector(`td[data-col="${c.key}"]`);
      const shown = td ? c.cell(r) : null;
      if (td) td.replaceChildren(...(shown == null ? [] : [shown]));
    }
  }
}

/**
 * The columns of the runs table.
 *
 * @param {object} o What {@link runsTable} is given.
 * @returns {import('../../shell/data_table.js').Column[]} The columns, in their order.
 */
function runColumns(o) {
  const best = (r) => (r.best && typeof r.best.value === 'number' ? r.best.value : null);
  const tagChips = (r) => ((r.tags || []).length
    ? el('span', { class: 'rt-tags' }, ...r.tags.map((tag) => el('span', { class: 'chip static' }, tag)))
    : null);
  return [
    { key: 'cmp', label: el('span', { class: 'sr-only' }, t('rt.compare')),
      cell: (r) => (o.comparable(r) ? el('span', { class: 'rt-cmp' },
        compareCheck({ id: `run-${r.number}-tcmp`, label: runName(r.number), checked: o.chosen.has(r.number), onChange: (on) => o.onChoose(r.number, on) }),
        o.colorOf && o.colorOf(r.number) ? el('span', { class: `tr-swatch ${o.colorOf(r.number)}`, 'aria-hidden': 'true' }) : null) : null) },
    { key: 'number', label: t('rt.run'), numeric: true, value: (r) => r.number,
      cell: (r) => el('button', { type: 'button', class: 'rt-open', 'data-act': 'detail', onclick: () => o.onOpen(r.number) }, runName(r.number)) },
    { key: 'name', label: t('rt.name'), secondary: true, value: (r) => r.name || '',
      cell: (r) => el('span', { class: 'rt-name' }, r.name ? el('strong', null, r.name) : el('span', { class: 'muted' }, '—'), tagChips(r)) },
    { key: 'status', label: t('rt.status'), value: (r) => STATUS_ORDER[r.status] ?? 9, cell: (r) => o.status(r) },
    { key: 'model', label: t('rt.model'), secondary: true, value: (r) => o.modelText(r) },
    /* a star only when every run has the same metric: values of different metrics do not rank */
    { key: 'best', label: o.metricLabel || t('rt.best'), numeric: true, best: o.metricLabel ? 'max' : undefined, value: best,
      cell: (r) => {
        const note = best(r) == null ? null : o.foldNote(r);
        if (best(r) == null) return '—';
        return note ? el('span', { class: 'rt-fold', title: note }, o.fmtVal(best(r)), icon('info', 14)) : o.fmtVal(best(r));
      } },
    { key: 'duration', label: t('rt.duration'), numeric: true, secondary: true, value: (r) => o.durationMs(r),
      cell: (r) => (o.durationMs(r) == null ? '—' : o.fmtDuration(o.durationMs(r))) },
    { key: 'note', label: t('rt.note'), secondary: true, value: (r) => r.note || '',
      cell: (r) => (r.note ? el('span', { class: 'rt-note muted', title: r.note }, r.note) : null) },
    { key: 'saved', label: t('rt.col_saved'), cell: o.saved },
    { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('rt.details')), cell: o.menu },
  ];
}

/**
 * The figures of the stats strip above the runs: the best result of the finished runs (when every run has the same
 * metric), how many runs there are (running, queued and failed among them) and how long they trained.
 *
 * @param {object[]} runs The runs.
 * @param {(r: object) => (number|null)} durationMs How long a run took (or has taken).
 * @param {boolean} ranked Whether the best results of the runs compare (one metric for all).
 * @returns {{best: (object|null), total: number, running: number, queued: number, failed: number, totalMs: number, timed: number}}
 *   `best` is the finished run with the highest result (#1772: not one still training or cancelled); `timed`
 *   counts the runs with a duration.
 */
export function runStats(runs, durationMs, ranked) {
  const scored = ranked ? runs.filter((r) => r.status === 'done' && r.best && Number.isFinite(r.best.value)) : [];
  const best = scored.reduce((a, r) => (!a || r.best.value > a.best.value ? r : a), null);
  const times = runs.map(durationMs).filter((ms) => Number.isFinite(ms) && ms > 0);
  return {
    best,
    total: runs.length,
    running: runs.filter((r) => r.status === 'running').length,
    queued: runs.filter((r) => r.status === 'queued').length,
    failed: runs.filter((r) => r.status === 'failed').length,
    totalMs: times.reduce((a, b) => a + b, 0),
    timed: times.length,
  };
}
