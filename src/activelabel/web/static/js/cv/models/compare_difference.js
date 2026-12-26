// @ts-check
/* The difference between compared columns on the same test images (#2814), as Continuous Learning compares two
 * versions: the server draws the test images again 200 times, the same draw for both runs, and gives the 95 %
 * interval of the difference of the main test metric (B − A), the verdict it gives ("better", "worse", "no clear
 * difference") and, for classification, the exact McNemar test on the images only one of them got right.
 * Each column after the first is compared with the first. Two intervals that overlap are not a test of the
 * difference, so this replaces the old "difference within the interval" mark. */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtMetric, num, t } from '../../shell/i18n.js';
import { metricName } from '../common/names.js';
import { pText } from './paired.js';

/** @type {Map<string, Promise<any>>} The answers read, by address: a finished run never changes. */
const READ = new Map();

/**
 * The paired comparison at `url`, read once (a failed read is tried again next time).
 * @param {string} url The address of the comparison.
 * @returns {Promise<any|null>} The comparison, or null when it could not be read.
 */
export function readPair(url) {
  if (!READ.has(url)) READ.set(url, api('GET', url).catch(() => { READ.delete(url); return null; }));
  return /** @type {Promise<any|null>} */ (READ.get(url));
}

/** A difference with its sign: "+0.125", "−0.250", "0.000". */
export const signed = (x) => (x > 0 ? `+${fmtMetric(x)}` : x < 0 ? `−${fmtMetric(-x)}` : fmtMetric(0));

/**
 * What a comparison says, in words for someone who never read about statistics.
 * @param {any} p The comparison (see `compare_paired.compare_runs`), or null when it could not be read.
 * @param {{a: string, b: string}} names The names of the column compared against (a) and of the one judged (b).
 * @returns {{verdict: string, kind: 'better'|'worse'|'none'|'unavailable', details: string[]}} The verdict and the lines under it.
 */
export function differenceText(p, names) {
  if (!p || p.verdict === 'unavailable') return { verdict: t(`cmpd.reason_${(p && p.reason) || 'no_stats'}`, names), kind: 'unavailable', details: [] };
  const d = p.difference;
  const kind = p.verdict === 'better' ? 'better' : p.verdict === 'worse' ? 'worse' : 'none';
  const verdict = t(kind === 'better' ? 'cmpd.better' : kind === 'worse' ? 'cmpd.worse' : 'cmpd.no_clear', names);
  const details = [t('cmpd.difference', { ...names, metric: metricName(p.metric), value: signed(d.value), low: signed(d.low), high: signed(d.high), level: num(Math.round(d.level * 100)) })];
  const c = p.discordant;
  if (c) details.push(t('cmpd.discordant', { ...names, nb: num(c.b_only), na: num(c.a_only), p: pText(c.p_value) }));
  if (p.blocked && c) details.push(t('cmpd.blocked', { n: num(Math.max(c.b_only, c.a_only)), floor: num(c.floor) }));
  return { verdict, kind, details };
}

/**
 * One line of the panel, filled when the comparison is read.
 * @param {string|null} url The address of the comparison (null: the columns cannot be compared image by image).
 * @param {{a: string, b: string}} names The names of the two columns.
 * @returns {HTMLElement} The line.
 */
function differenceRow(url, names) {
  const row = el('li', { class: 'cmpd-row', 'aria-busy': url ? 'true' : null }, el('span', { class: 'muted' }, t('common.loading')));
  const draw = (p) => {
    const said = differenceText(p, names);
    const mark = { better: 'check', worse: 'warning', none: 'info', unavailable: 'info' }[said.kind];
    row.removeAttribute('aria-busy');
    fill(row, el('p', { class: `cmpd-verdict cmpd-${said.kind}` }, icon(mark, 14), el('strong', null, said.verdict)),
    ...said.details.map((x) => el('p', { class: 'muted cmpd-detail' }, x)));
  };
  if (url) readPair(url).then(draw); else draw(null);
  return row;
}

/**
 * The panel of the differences on the same test images, under the comparison table.
 * @param {object} p The options.
 * @param {any[]} p.cols The compared runs or models, the first one being the reference.
 * @param {(col: any) => string} p.nameOf The short name of a column ("#3", "m2").
 * @param {(a: any, b: any) => string|null} p.urlOf The address of the comparison of `b` with `a` (null when there is none).
 * @returns {HTMLElement|null} The panel, or null with fewer than two columns.
 */
export function differencePanel({ cols, nameOf, urlOf }) {
  if (cols.length < 2) return null;
  const [first, ...rest] = cols;
  return el('section', { class: 'pc-panel cmpd-panel', 'data-testid': 'cmpd-panel' },
    el('h4', { class: 'section-title' }, t('cmpd.title')),
    el('p', { class: 'muted tr-note' }, t('cmpd.help', { a: nameOf(first) })),
    el('ul', { class: 'cmpd-list' }, ...rest.map((c) => differenceRow(urlOf(first, c), { a: nameOf(first), b: nameOf(c) }))));
}
