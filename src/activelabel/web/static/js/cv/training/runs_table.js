// @ts-check
/* The runs of the Training step as a table (#866): name, tags and note, status, model, best result, duration, version
   and date, a page at a time as the server sorted and filtered them (#1775), with the button that saves a run as a model, a menu with the
   other actions and the notes of a run (failure, warnings, alerts) under its row. */
import { compareCheck } from '../models/compare.js';
import { dataTable } from '../../shell/data_table.js';
import { el, fill, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { fmtDate, runName, t } from '../../shell/i18n.js';
import { datasetText, foldsDoneText } from './run_format.js';
import { readingNode } from './metric_ci.js';

/** The columns of a training run that change on every read (its progress and the time it has taken): they are
 *  drawn again in their cells instead of the whole table (#1772). */
const LIVE_COLUMNS = ['status', 'duration'];

/**
 * Draws the runs table.
 *
 * Each cell carries the key of its column (`data-col`), so {@link updateRunCells} can draw the live ones again.
 *
 * @param {object} o
 * @param {object[]} o.runs The runs to show, as the server filtered and sorted them.
 * @param {{key: string, dir: 'ascending'|'descending'}} o.sort The column the server sorted by.
 * @param {(sort: object) => void} o.onSort Called with a new sort.
 * @param {Set<number>} o.chosen The runs chosen for the comparison.
 * @param {(r: object) => boolean} o.comparable Whether a run can be compared.
 * @param {(n: number, on: boolean) => void} o.onChoose Called when a run is chosen or left out.
 * @param {(n: number) => void} o.onOpen Opens the details of a run.
 * @param {(n: number) => void} [o.onMove] Called when ↑ ↓ Home End on the name of a run move the focus to another run (#4105).
 * @param {(r: object) => (Node|null)} o.saved The button that saves a run as a model, or the link to its model.
 * @param {(r: object) => (string|null)} o.foldNote Why the best result of a run over the folds is optimistic (null for other runs).
 * @param {(r: object) => (Node|null)} [o.alerts] The badge with the count of a run's quality alerts (beside its status, #3542).
 * @param {(r: object) => Node} o.menu The menu of a run's row.
 * @param {(r: object) => (Node|null)} [o.warning] The warning icon beside a run's model, its texts as the tooltip (#3340).
 * @param {(r: object) => (Node|null)} o.notes What is written under a run's row, if anything.
 * @param {(r: object) => Node} o.status The badge of a run (with its progress while it trains).
 * @param {(r: object) => string} o.modelText The model of a run.
 * @param {number|null} [o.bestNumber] The run the summary names best (`info.best`): its result gets the star.
 * @param {string} o.metricLabel The name of the metric of the best result, empty when the runs have different ones.
 * @param {(r: object) => string} o.metricText The name of the metric of a run, written beside its value when the runs have different ones (#1773).
 * @param {(v: number) => string} o.fmtVal Formats a result.
 * @param {(r: object) => (number|null)} o.durationMs How long a run took (or has taken).
 * @param {(ms: number) => string} o.fmtDuration Formats a duration.
 * @param {(n: number) => (string|null)} [o.colorOf] The color of a run's curves in the comparison, if drawn.
 * @returns {HTMLElement} The table.
 */
export function runsTable(o) {
  const box = dataTable({
    columns: runColumns(o), rows: o.runs, sort: o.sort, onSort: o.onSort, presorted: true, caption: t('rt.caption'), className: 'rt-table',
    rowKey: (r) => String(r.number), rowDetail: o.notes, rowClass: (r) => [o.chosen.has(r.number) ? 'is-chosen' : '', bestReading(r)?.short ? 'is-short' : ''].filter(Boolean).join(' '),
  });
  /* the whole row opens the run, as a row of Activity and Projects does (#3583); a control inside it keeps its own action */
  box.addEventListener('click', (e) => {
    const target = /** @type {Element} */ (e.target);
    const row = target.closest('tr[data-key]');
    if (!row || target.closest('button, a, input, label, select, summary, textarea')) return;
    o.onOpen(Number(row.getAttribute('data-key')));
  });
  box.addEventListener('keydown', (e) => onNameKey(box, o, e));
  return box;
}

/**
 * The row a key moves the selection to (ported from the CL's run-list.js).
 * @param {number} count The rows.
 * @param {number} at The row selected.
 * @param {string} key The key pressed.
 * @returns {number|null} The row, or null for a key that does not move.
 */
export function moveSelection(count, at, key) {
  if (count === 0) return null;
  const target = /** @type {Record<string, number>} */ ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: count - 1 })[key];
  return target === undefined ? null : Math.min(count - 1, Math.max(0, target));
}

/**
 * ↑ ↓ Home End on the name of a run move the focus to the name of the run before or after it (#4105).
 * @param {HTMLElement} box What holds the table.
 * @param {{onMove?: (n: number) => void}} o What the table was given.
 * @param {KeyboardEvent} e The key.
 */
function onNameKey(box, o, e) {
  const name = /** @type {Element} */ (e.target).closest('.rt-open');
  if (!name) return;
  const names = /** @type {HTMLElement[]} */ ([...box.querySelectorAll('tbody tr[data-key] .rt-open')]);
  const at = names.indexOf(/** @type {HTMLElement} */ (name));
  const target = moveSelection(names.length, at, e.key);
  if (target === null) return;
  e.preventDefault();
  if (target === at) return;
  names[target].focus();
  const row = names[target].closest('tr[data-key]');
  if (o.onMove && row) o.onMove(Number(row.getAttribute('data-key')));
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
      if (td) fill(td, shown);
    }
  }
  fitRunColumns(box);
}

/** The columns that fold away, in the order they do, when the table is wider than its box: what the run is called and
 *  when it ran go first, the version and the duration last, to find a run among many (#2295). */
const FOLDABLE = ['created', 'note', 'name', 'duration', 'version'];

/**
 * Hides the columns of {@link FOLDABLE}, the first ones first, until the runs table fits the box that holds it (#2730).
 *
 * The box is measured, not the window: the side menu, the scroll bar, the language and what a run holds (a long name,
 * a progress bar) change the room, and a width in the stylesheet could not follow them. The hidden columns are in
 * `data-fold` of the table, and the stylesheet hides them.
 *
 * @param {HTMLElement} box What holds the table.
 * @returns {void}
 */
export function fitRunColumns(box) {
  const table = /** @type {HTMLElement|null} */ (box.querySelector('table.rt-table'));
  const wrap = table && table.parentElement;
  if (!table || !wrap) return;
  delete table.dataset.fold;
  const folded = [];
  for (const key of FOLDABLE) {
    if (table.offsetWidth <= wrap.clientWidth) break;
    folded.push(key);
    table.dataset.fold = folded.join(' ');
  }
}

/**
 * Fits the columns of the runs table again whenever the box that holds it changes its width.
 *
 * @param {HTMLElement} box What holds the table.
 * @returns {void}
 */
export function watchRunColumns(box) {
  if (typeof ResizeObserver === 'undefined') return;
  let width = 0;
  new ResizeObserver(() => {
    if (box.clientWidth === width) return;
    width = box.clientWidth;
    fitRunColumns(box);
  }).observe(box);
}

/**
 * The best result of a run as its cell shows it: the value, with the name of its metric when the table mixes metrics;
 * a run over the folds shows the mean and sample deviation on validation, then on test (#1773).
 *
 * @param {object} o What {@link runsTable} is given.
 * @param {object} r The run.
 * @param {number|null} value Its best result.
 * @returns {Node|string} The content of the cell.
 */
function bestCell(o, r, value) {
  if (value == null) return '—';
  const unit = o.metricLabel ? null : el('span', { class: 'muted rt-metric' }, ` ${o.metricText(r)}`);
  const note = o.foldNote(r);
  if (!note) {
    const shown = bestReading(r) ? readingNode(bestReading(r)) : o.fmtVal(value);
    return unit ? el('span', null, shown, unit) : shown;
  }
  const b = r.best || {};
  const spread = (mean, sd) => (sd == null ? o.fmtVal(mean) : `${o.fmtVal(mean)} ± ${o.fmtVal(sd)}`);
  const count = foldsDoneText(b.folds_done, b.folds);   // the folds that failed are out of the mean (#1947)
  return explained(el('span', { class: 'rt-fold' },
    el('span', null, t('rt.fold_val', { v: spread(value, b.std) }), unit),
    count ? el('span', { class: 'rt-fold-count muted', 'data-testid': 'rt-folds-done' }, count) : null,
    b.test_value == null ? null : el('span', { class: 'rt-fold-test' }, t('rt.fold_test', { v: spread(b.test_value, b.test_std) })),
    icon('info', 14)), note);
}

/**
 * The interval and n of a run's best result, as the server read them from its validation part (#4102).
 * @param {object} r The run.
 * @returns {import('./metric_ci.js').Reading|null} The reading, or null (a run over the folds, a run made before).
 */
export function bestReading(r) {
  const b = r.best || {};
  if (typeof b.value !== 'number' || !Number.isInteger(b.n)) return null;
  return { value: b.value, n: b.n, low: b.low ?? null, high: b.high ?? null, interval: b.interval || null, short: b.short === true, floor: b.floor || 0 };
}

/**
 * The columns of the runs table.
 *
 * @param {object} o What {@link runsTable} is given.
 * @returns {import('../../shell/data_table.js').Column[]} The columns, in their order.
 */
function runColumns(o) {
  const best = (r) => (r.best && typeof r.best.value === 'number' ? r.best.value : null);
  const top = (o.runs || []).find((r) => r.number === o.bestNumber);
  /* runs that tie with the best one as the cell shows it carry the star too: a tie must not look like an advantage (#2579) */
  const starred = (r) => o.bestNumber != null && (r.number === o.bestNumber
    || (!!top && r.status === top.status && best(r) != null && o.fmtVal(best(r)) === o.fmtVal(best(top)) && o.metricText(r) === o.metricText(top)));
  const tagChips = (r) => ((r.tags || []).length
    ? el('span', { class: 'rt-tags' }, ...r.tags.map((tag) => el('span', { class: 'chip static', translate: 'no' }, tag)))
    : null);
  return withoutEmpty(o.runs || [], [
    { key: 'cmp', label: el('span', { class: 'sr-only' }, t('rt.compare')),
      cell: (r) => (o.comparable(r) ? el('span', { class: 'rt-cmp' },
        compareCheck({ id: `run-${r.number}-tcmp`, label: runName(r.number), checked: o.chosen.has(r.number), onChange: (on) => o.onChoose(r.number, on) }),
        /* the color of the run in the charts; its place is kept while it is not chosen, so choosing moves nothing (#2246) */
        el('span', { class: `tr-swatch ${(o.colorOf && o.colorOf(r.number)) || 'off'}`, 'aria-hidden': 'true' })) : null) },
    { key: 'number', label: t('rt.run'), numeric: true, value: (r) => r.number,
      cell: (r) => el('button', { type: 'button', class: 'rt-open', 'data-act': 'detail', onclick: () => o.onOpen(r.number) }, runName(r.number)) },
    { key: 'name', label: t('rt.name'), secondary: true, value: (r) => r.name || '',
      cell: (r) => el('span', { class: 'rt-name' }, r.name ? el('strong', { translate: 'no' }, r.name) : el('span', { class: 'muted' }, '—'), tagChips(r)) },
    { key: 'status', label: t('rt.status'), value: (r) => r.status, cell: (r) => statusCell(o, r) },
    /* kept on a laptop (#1772): the model tells the runs apart; it folds away on a phone */
    { key: 'model', label: t('rt.model'), value: (r) => o.modelText(r),
      cell: (r) => (o.warning && o.warning(r) ? el('span', { class: 'rt-model' }, o.modelText(r), o.warning(r)) : o.modelText(r)) },
    /* the star marks the run the figure above names best (one rule, #1934): finished, one metric for every run */
    { key: 'best', label: o.metricLabel || t('rt.best'), numeric: true, value: best, starred,
      cell: (r) => bestCell(o, r, best(r)) },
    { key: 'duration', label: t('rt.duration'), numeric: true, secondary: true, value: (r) => o.durationMs(r),
      cell: (r) => (o.durationMs(r) == null ? '—' : o.fmtDuration(o.durationMs(r))) },
    { key: 'note', label: t('rt.note'), secondary: true, value: (r) => r.note || '',
      cell: (r) => (r.note ? el('span', { class: 'rt-note muted', title: r.note, translate: 'no' }, r.note) : null) },
    /* the version and the date show on a wide screen only (#1772) */
    { key: 'version', label: t('rt.version'), secondary: true, value: (r) => r.dataset ?? null, cell: (r) => datasetText(r) || '—' },
    { key: 'created', label: t('rt.created'), secondary: true, value: (r) => r.created || null, cell: (r) => (r.created ? fmtDate(r.created) : '—') },
    { key: 'saved', label: t('rt.col_saved'), cell: o.saved },
    { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('rt.details')), cell: o.menu },
  ]);
}

/**
 * The status of a run and, beside it, the badge of its quality alerts: the alerts belong to the status, not to a column
 * with no heading of its own (#3542).
 * @param {object} o The options of the table.
 * @param {object} r The run.
 * @returns {Node|null} The status, with the badge when the run has alerts.
 */
function statusCell(o, r) {
  const alerts = o.alerts ? o.alerts(r) : null;
  return alerts ? el('span', { class: 'rt-status' }, o.status(r), alerts) : o.status(r);
}

/** The columns a run fills only when the person gave it one: left out while no run has one (#2246). */
const OPTIONAL = { name: (r) => !!r.name || (r.tags || []).length > 0, note: (r) => !!r.note };

/**
 * The columns without the optional ones no run fills (a name, a note), so the table fits without scrolling sideways.
 *
 * @param {object[]} runs The runs shown.
 * @param {import('../../shell/data_table.js').Column[]} columns Every column.
 * @returns {import('../../shell/data_table.js').Column[]} The columns to draw.
 */
export function withoutEmpty(runs, columns) {
  return columns.filter((c) => !OPTIONAL[c.key] || runs.some(OPTIONAL[c.key]));
}
