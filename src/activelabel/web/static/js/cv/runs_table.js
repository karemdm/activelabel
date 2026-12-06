/* The runs of the Training step as a table (#866): name, tags and note, status, model, best result and duration,
   sorted by any column and filtered by text and by tags; the cards stay as the other view. */
import { compareCheck } from './compare.js';
import { dataTable } from '../shell/data_table.js';
import { el, icon } from '../shell/dom.js';
import { runName, t } from '../shell/i18n.js';

const STATUS_ORDER = { running: 0, queued: 1, done: 2, failed: 3, cancelled: 4, skipped: 5 };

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
 * @param {object} o
 * @param {object[]} o.runs The runs to show (already filtered).
 * @param {{key: string, dir: string}} o.sort The sorted column.
 * @param {(sort: object) => void} o.onSort Called with a new sort.
 * @param {Set<number>} o.chosen The runs chosen for the comparison.
 * @param {(r: object) => boolean} o.comparable Whether a run can be compared.
 * @param {(n: number, on: boolean) => void} o.onChoose Called when a run is chosen or left out.
 * @param {(n: number) => void} o.onOpen Opens the details of a run.
 * @param {(r: object) => Node} o.status The badge of a run (with its progress while it trains).
 * @param {(r: object) => string} o.modelText The model of a run.
 * @param {string} o.metricLabel The name of the metric of the best result, empty when the runs have different ones.
 * @param {(v: number) => string} o.fmtVal Formats a result.
 * @param {(r: object) => (number|null)} o.durationMs How long a run took (or has taken).
 * @param {(ms: number) => string} o.fmtDuration Formats a duration.
 * @returns {HTMLElement} The table.
 */
export function runsTable(o) {
  const best = (r) => (r.best && typeof r.best.value === 'number' ? r.best.value : null);
  const tagChips = (r) => ((r.tags || []).length
    ? el('span', { class: 'rt-tags' }, ...r.tags.map((tag) => el('span', { class: 'chip static' }, tag)))
    : null);
  const columns = [
    { key: 'cmp', label: el('span', { class: 'sr-only' }, t('rt.compare')),
      cell: (r) => (o.comparable(r) ? compareCheck({ id: `run-${r.number}-tcmp`, label: runName(r.number), checked: o.chosen.has(r.number), onChange: (on) => o.onChoose(r.number, on) }) : null) },
    { key: 'number', label: t('rt.run'), numeric: true, value: (r) => r.number,
      cell: (r) => el('button', { type: 'button', class: 'rt-open', 'data-act': 'detail', onclick: () => o.onOpen(r.number) }, runName(r.number)) },
    { key: 'name', label: t('rt.name'), value: (r) => r.name || '',
      cell: (r) => el('span', { class: 'rt-name' }, r.name ? el('strong', null, r.name) : el('span', { class: 'muted' }, '—'), tagChips(r)) },
    { key: 'status', label: t('rt.status'), value: (r) => STATUS_ORDER[r.status] ?? 9, cell: (r) => o.status(r) },
    { key: 'model', label: t('rt.model'), secondary: true, value: (r) => o.modelText(r) },
    /* a star only when every run has the same metric: values of different metrics do not rank */
    { key: 'best', label: o.metricLabel || t('rt.best'), numeric: true, best: o.metricLabel ? 'max' : undefined, value: best,
      cell: (r) => (best(r) == null ? '—' : o.fmtVal(best(r))) },
    { key: 'duration', label: t('rt.duration'), numeric: true, secondary: true, value: (r) => o.durationMs(r),
      cell: (r) => (o.durationMs(r) == null ? '—' : o.fmtDuration(o.durationMs(r))) },
    { key: 'note', label: t('rt.note'), secondary: true, value: (r) => r.note || '',
      cell: (r) => (r.note ? el('span', { class: 'rt-note muted', title: r.note }, r.note) : null) },
    { key: 'go', label: el('span', { class: 'sr-only' }, t('rt.details')),
      cell: (r) => el('button', { type: 'button', class: 'icon-btn small', 'data-act': 'open', 'aria-label': t('rt.details_of', { n: runName(r.number) }), title: t('rt.details'), onclick: () => o.onOpen(r.number) }, icon('chevron', 16)) },
  ];
  return dataTable({
    columns, rows: o.runs, sort: o.sort, onSort: o.onSort, caption: t('rt.caption'), className: 'rt-table',
    rowKey: (r) => String(r.number), rowClass: (r) => (o.chosen.has(r.number) ? 'is-chosen' : ''),
  });
}
