// @ts-check
/* The curves of the runs chosen for the comparison (#866): up to three runs, each in its own color for as long as it
   stays chosen (the same color beside its checkbox), drawn as small multiples with the name at the end of each line,
   and the series shown exported as CSV. */
import { lineChart } from './line_chart.js';
import { el, icon } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/** The colors of the compared runs, in the order they were chosen (`--series-1`, `--series-3`, `--series-7`). */
const CURVE_SLOTS = ['r1', 'r2', 'r3'];

/**
 * The color of each of the first three chosen runs.
 *
 * @param {Iterable<number>} chosen The chosen run numbers.
 * @param {(n: number) => boolean} [can] Whether a run can be compared.
 * @returns {Map<number, string>} Run number to color class.
 */
export function curveSlots(chosen, can = () => true) {
  /* in the order of the columns of the comparison, not of the clicks (#2365) */
  return new Map([...chosen].filter(can).sort((a, b) => a - b).slice(0, CURVE_SLOTS.length).map((n, i) => [n, CURVE_SLOTS[i]]));
}

/**
 * One series per run for a key of the metrics by epoch.
 *
 * @param {{label: string, end?: string, cls: string, metrics: object[]}[]} entries The runs (`end`: a short name).
 * @param {string} key The key of the metrics (`val_loss`, `val_map50`…).
 * @returns {{name: string, end?: string, cls: string, points: number[][]}[]} The series that have values.
 */
export function seriesOf(entries, key) {
  return entries
    .map((e) => ({ name: e.label, end: e.end, cls: e.cls, points: (e.metrics || []).filter((r) => Number.isFinite(r[key])).map((r) => [r.epoch, r[key]]) }))
    .filter((s) => s.points.length);
}

/**
 * The series of the charts as CSV: one row per epoch, one column per chart and run.
 *
 * @param {{title: string, series: {name: string, points: number[][]}[]}[]} charts The charts shown.
 * @param {{sep?: string, decimal?: string, epoch?: string}} [o] The separator, the decimal sign and the head of the
 *   first column.
 * @returns {string} The CSV text (lines ended by CRLF).
 */
export function curvesCsv(charts, { sep = ',', decimal = '.', epoch = 'epoch' } = {}) {
  const cols = charts.flatMap((c) => c.series.map((s) => ({ head: `${s.name} · ${c.title}`, map: new Map(/** @type {Array<[number, number]>} */ (s.points)) })));
  const epochs = [...new Set(cols.flatMap((c) => [...c.map.keys()]))].sort((a, b) => a - b);
  const quote = (v) => (/["\r\n]/.test(v) || v.includes(sep) ? `"${v.replace(/"/g, '""')}"` : v);
  const num = (v) => (v == null ? '' : String(v).replace('.', decimal));
  const lines = [[epoch, ...cols.map((c) => c.head)].map(quote).join(sep)];
  for (const e of epochs) lines.push([String(e), ...cols.map((c) => num(c.map.get(e)))].join(sep));
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * The curves of the compared runs.
 *
 * @param {object} o
 * @param {{label: string, cls: string, metrics: object[]}[]} o.entries The runs with a color, in the order chosen.
 * @param {{key: string, title: string}[]} o.charts The keys to draw, each with its title.
 * @param {number} o.more How many runs are chosen beyond the ones drawn.
 * @param {{sep: string, decimal: string}} o.csv How numbers are written in the CSV.
 * @returns {HTMLElement|null} The section, or null when no chart has values.
 */
export function compareCurves({ entries, charts, more = 0, csv }) {
  const drawn = charts.map((c) => ({ title: c.title, series: seriesOf(entries, c.key) })).filter((c) => c.series.length);
  if (!drawn.length) return null;
  const download = () => {
    const blob = new Blob([`﻿${curvesCsv(drawn, { ...csv, epoch: t('cc.epoch') })}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: 'curves.csv', hidden: true });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return el('section', { class: 'tr-section cc', 'aria-labelledby': 'cc-title' },
    el('div', { class: 'rl-head' },
      el('h3', { id: 'cc-title', class: 'section-title' }, t('cc.title')),
      el('button', { type: 'button', class: 'btn small', id: 'cc-csv', onclick: download }, icon('download', 16), t('rt.csv'))),
    more > 0 ? el('p', { class: 'muted tr-note' }, tn('cc.more', CURVE_SLOTS.length)) : null,
    el('div', { class: 'tr-charts' }, ...drawn.map((c) => lineChart({ title: c.title, series: c.series, endLabels: true, tableKey: `cc-${c.title}` }))));
}
