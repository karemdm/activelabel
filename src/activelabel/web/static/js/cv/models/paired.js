// @ts-check
/* The paired comparison of two replicas runs (#965) in the comparison table: the same seeds trained with two
 * configurations, compared seed by seed, so that the luck of a seed cancels out. Per metric the mean
 * difference (second column minus first) with its 95 % interval, the paired t test and the exact Wilcoxon
 * test, both corrected by Holm over the metrics compared. Runs whose seeds do not match are refused. */
import { el, icon } from '../../shell/dom.js';
import { fmtMetric, num, t } from '../../shell/i18n.js';
import { metricName } from '../common/names.js';
import { ALPHA, holm, pairedT, wilcoxon } from './paired_stats.js';

/**
 * The paired comparison of two replicas summaries.
 * @param {any} a The `replicas` of the first run's results (`seeds`, `val` and `test` by metric).
 * @param {any} b The same for the second run.
 * @returns {{error?: string, seeds: Array<string|number>, rows: any[], minP: number|null, need: number|null}} The
 *   rows (`part`, `key`, `n`, `mean`, `low`, `high`, `pT`, `pW`, both Holm-corrected, and `significant`), the
 *   smallest Holm-corrected Wilcoxon p-value these seeds and rows can give (`minP`) and the seeds that would let
 *   it pass 5 % (`need`), or `error: 'seeds'` when the runs were not trained on the same seeds.
 */
export function pairedComparison(a, b) {
  const sa = (a.seeds || []).map(String);
  const sb = (b.seeds || []).map(String);
  if (sa.length !== sb.length || sa.some((s) => !sb.includes(s))) return { error: 'seeds', seeds: [], rows: [], minP: null, need: null };
  const rows = ['val', 'test'].flatMap((part) => Object.keys(a[part] || {}).filter((k) => (b[part] || {})[k]).map((key) => {
    const va = a[part][key].values || [];
    const vb = b[part][key].values || [];
    const diffs = sa.map((s, i) => vb[sb.indexOf(s)] - va[i]).filter((d) => Number.isFinite(d));
    const tt = pairedT(diffs);
    return { part, key, n: tt.n, mean: tt.mean, low: tt.low, high: tt.high, pT: tt.p, pW: wilcoxon(diffs).p };
  }));
  const pT = holm(rows.map((r) => r.pT));
  const pW = holm(rows.map((r) => r.pW));
  const out = rows.map((r, i) => ({ ...r, pT: pT[i], pW: pW[i], significant: pT[i] != null && pT[i] < ALPHA }));
  const lowest = wilcoxon(sa.map(() => 1)).minP;   // every seed on one side: the smallest exact p-value
  const m = Math.max(1, rows.length);   // Holm multiplies the smallest p-value by the number of rows
  return { seeds: a.seeds || [], rows: out, minP: lowest == null ? null : Math.min(1, m * lowest), need: seedsNeeded(m) };
}

/**
 * The seeds the Wilcoxon test needs to reach 5 % after Holm's correction over `rows` metrics: its smallest
 * two-sided p-value with n seeds is 2 / 2^n, multiplied by the number of rows.
 * @param {number} rows The metrics compared (at least 1).
 * @returns {number} The smallest number of seeds.
 */
export function seedsNeeded(rows) {
  let n = 1;
  while (rows * 2 / 2 ** n >= ALPHA) n += 1;
  return n;
}

/**
 * A p-value for the table.
 * @param {number|null} p The p-value.
 * @returns {string} The value with three digits, "< 0.001", or "—".
 */
export function pText(p) {
  if (p == null) return '—';
  return p < 0.001 ? `< ${fmtMetric(0.001)}` : fmtMetric(p);
}

/**
 * The verdict of a row: never "no effect", only whether the difference is significant.
 * @param {any} row A row of {@link pairedComparison}.
 * @returns {string} The verdict.
 */
export function verdictText(row) {
  if (row.pT == null) return '—';
  return row.significant ? t('pc.significant') : t('pc.not_significant');
}

/**
 * The section of the paired comparison, for two columns that are both replicas runs.
 * @param {any[]} cols The chosen runs.
 * @param {(c: any) => any} resultsOf The results of a column.
 * @param {(c: any) => Array<any>} head The heading of a column (its name).
 * @returns {HTMLElement|null} The section, or null unless exactly two replicas runs are compared.
 */
export function pairedPanel(cols, resultsOf, head) {
  const reps = cols.map((c) => (resultsOf(c) || {}).replicas);
  if (cols.length !== 2 || !reps.every((r) => r && (r.seeds || []).length)) return null;
  const cmp = pairedComparison(reps[0], reps[1]);
  const names = cols.map((c) => head(c).map((x) => (typeof x === 'string' ? x : x.textContent || '')).join(' ').trim());
  const title = el('h4', { class: 'section-title' }, t('pc.title'));
  if (cmp.error) {
    return el('section', { class: 'pc-panel', 'data-testid': 'pc-panel' }, title,
      el('p', { class: 'tr-warnings' }, icon('warning', 14), ` ${t('pc.seeds_differ', { a: reps[0].seeds.join(', '), b: reps[1].seeds.join(', ') })}`));
  }
  const few = cmp.minP != null && cmp.minP > ALPHA;
  return el('section', { class: 'pc-panel', 'data-testid': 'pc-panel' }, title,
    el('p', { class: 'muted tr-note' }, t('pc.help', { a: names[0], b: names[1], seeds: cmp.seeds.join(', ') })),
    few ? el('p', { class: 'tr-warnings' }, icon('warning', 14), ` ${t('pc.few_seeds', { n: num(cmp.seeds.length), need: num(cmp.need || 0) })}`) : null,
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table' },
      el('caption', { class: 'sr-only' }, t('pc.title')),
      el('thead', null, el('tr', null, ...['pc.part', 'pc.metric', 'pc.diff', 'pc.ci', 'pc.p_t', 'pc.p_w', 'pc.verdict'].map((k) => el('th', { scope: 'col' }, t(k))))),
      el('tbody', null, ...cmp.rows.map((r) => el('tr', { class: r.significant ? 'pc-significant' : '' },
        el('td', null, t(`tr.${r.part}`)),
        el('th', { scope: 'row' }, metricName(r.key)),
        el('td', { class: 'num' }, r.mean == null ? '—' : `${r.mean > 0 ? '+' : ''}${fmtMetric(r.mean)}`),
        el('td', { class: 'num' }, r.low == null ? '—' : `${fmtMetric(r.low)} – ${fmtMetric(r.high)}`),
        el('td', { class: 'num' }, pText(r.pT)),
        el('td', { class: 'num' }, pText(r.pW)),
        el('td', null, verdictText(r))))))));
}
