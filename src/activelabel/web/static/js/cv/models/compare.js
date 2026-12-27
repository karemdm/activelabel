// @ts-check
/* Comparing only the chosen training runs or models (#214): the checkbox of a card, the compare bar (how many
 * are chosen, select all of this list, clear) and the table, one row per metric with the best value of each
 * row highlighted. The classes whose value is 0 (or missing) in every chosen column are folded away. Under the
 * table, the difference of each column with the first on the same test images (#2814). */
import { el, icon } from '../../shell/dom.js';
import { emptyState } from '../../shell/widgets.js';
import { fmtBytes, fmtMetric, num, t, tn } from '../../shell/i18n.js';
import { configTable, dataVerdict, verdictTexts } from './compare_config.js';
import { ciOf, ciText } from '../training/metric_ci.js';
import { metricName } from '../common/names.js';
import { LOWER_IS_BETTER } from '../common/model_quality.js';
import { pairedPanel } from './paired.js';
import { differencePanel } from './compare_difference.js';
import { foldsNote } from '../training/run_format.js';

const PER_CLASS_KEYS = ['f1', 'ap50_95', 'iou'];


/** The rows of a comparison of `cols`, read through `resultsOf(col)` (an object with `val` and `test` parts).
 *  `sizeOf(col)`, when given, adds a size row. Returns `{ groups, zeroClasses }`: `groups` is a list of
 *  `{ title, rows }` (validation, its classes, test, size) whose rows are `{ label, values, lower, size }`, and
 *  `zeroClasses` the names of the classes left out because every column has 0 or nothing for them.
 *  @param {any[]} cols The runs or models.
 *  @param {function(*): *} resultsOf The results of a column.
 *  @param {(function(*): number)|null} [sizeOf] The size of a column, to add the size row.
 *  @returns {{groups: {title: string, rows: object[]}[], zeroClasses: string[]}} The groups of rows and the classes left out. */
export function comparisonRows(cols, resultsOf, sizeOf = null) {
  const groups = [];
  const zeroClasses = [];
  for (const part of ['val', 'test']) {
    const keys = [];
    cols.forEach((c) => Object.entries((resultsOf(c) || {})[part] || {})
      .forEach(([k, v]) => { if (typeof v === 'number' && k !== 'images' && !keys.includes(k)) keys.push(k); }));
    if (keys.length) {
      groups.push({
        title: t(part === 'val' ? 'tr.val' : 'tr.test'),
        rows: keys.map((k) => {
          const cis = cols.map((c) => ciOf(((resultsOf(c) || {})[part] || {}), k));   // the test interval (#964)
          return { key: k, label: metricName(k), values: cols.map((c) => ((resultsOf(c) || {})[part] || {})[k]), lower: LOWER_IS_BETTER.includes(k), ...(cis.some(Boolean) ? { cis } : {}) };
        }),
      });
    }
    /* the classes are those of the validation: right under it, and titled so, never under the test (#2365) */
    if (part === 'val') groups.push(...perClassGroup(cols, resultsOf, zeroClasses));
  }
  if (sizeOf) groups.push({ title: t('md.size'), rows: [{ label: t('md.size'), values: cols.map(sizeOf), lower: true, size: true }] });
  return { groups, zeroClasses };
}

/**
 * The group of the validation values of each class, the classes with nothing in every column left in `zeroClasses`.
 * @param {any[]} cols The columns.
 * @param {(col: any) => any} resultsOf The results of a column.
 * @param {string[]} zeroClasses Filled with the classes left out.
 * @returns {{title: string, rows: object[]}[]} The group, or none.
 */
function perClassGroup(cols, resultsOf, zeroClasses) {
  const perClass = (c) => (((resultsOf(c) || {}).val || {}).per_class || {});
  const perKey = PER_CLASS_KEYS.find((k) => cols.some((c) => Object.values(perClass(c)).some((x) => x && k in x)));
  if (!perKey) return [];
  const classes = [];
  cols.forEach((c) => Object.keys(perClass(c)).forEach((name) => { if (!classes.includes(name)) classes.push(name); }));
  const rows = [];
  classes.forEach((name) => {
    const values = cols.map((c) => (perClass(c)[name] || {})[perKey]);
    if (values.every((v) => !v)) zeroClasses.push(name); else rows.push({ label: name, values });
  });
  return rows.length ? [{ title: t('cmp.per_class', { metric: metricName(perKey) }), rows }] : [];
}

/** The best value of a row: the highest (the lowest for a loss or a size); null when there is nothing to choose
 *  (fewer than two numbers, or all equal).
 *  @param {{values: *[], lower?: boolean}} row The row.
 *  @returns {number|null} The best value, or null. */
export function bestOf(row) {
  const nums = row.values.filter((v) => typeof v === 'number');
  if (nums.length < 2 || new Set(nums).size < 2) return null;
  return row.lower ? Math.min(...nums) : Math.max(...nums);
}

/** Where the mAP of a run or model comes from (#882): `'ultralytics'` for a YOLO result scored by Ultralytics' own
 *  validation (made before the YOLO worker used the shared COCO evaluation), `'coco'` for the evaluation every
 *  worker shares; null when the result has no mAP. `results.map_source` says it; an older result of the
 *  `ultralytics` family has none and is Ultralytics'.
 *  @param {object|null|undefined} results The results of the run or model.
 *  @param {string} [family] The family of the model.
 *  @returns {string|null} `ultralytics`, `coco` or null. */
export function mapSource(results, family) {
  const val = (results || {}).val || {};
  if (typeof val.map50_95 !== 'number' && typeof val.map50 !== 'number') return null;
  if (results.map_source) return results.map_source;
  return family === 'ultralytics' ? 'ultralytics' : 'coco';
}

/** Whether the chosen columns mix mAPs of different implementations (see mapSource): their values do not
 *  measure the same thing. `sourceOf(col)` is the source of a column (null: no mAP, left out).
 *  @param {any[]} cols The chosen columns.
 *  @param {function(*): (string|null)} sourceOf The source of a column.
 *  @returns {boolean} True when there is more than one source. */
export function mixedSources(cols, sourceOf) {
  return new Set(cols.map(sourceOf).filter(Boolean)).size > 1;
}

/** How the keypoint mAP of a result was measured (#878): `'old'` for a result with a keypoint mAP but no `oks`
 *  (one tolerance 1/K for every point and the whole box area: higher, the fewer the points), otherwise its
 *  `oks` (tolerance of each point and area factor) as text; null when the result has no keypoint mAP.
 *  @param {object|null|undefined} results The results of the run or model.
 *  @returns {string|null} `old`, the `oks` as text, or null. */
export function oksConvention(results) {
  const val = (results || {}).val || {};
  if (typeof val.kp_map50 !== 'number' && typeof val.kp_map50_95 !== 'number') return null;
  return results.oks ? JSON.stringify(results.oks) : 'old';
}

/** Whether the validation values of a run or model are those of the best fold of a K-fold version, not the mean
 *  over the folds (#257): the weights of a run over every fold come from its best fold, and so do `results.val`. */
export const isBestFold = (col) => !!col && col.fold === 'all';

/** The comparison table of the chosen columns. `cols` are the runs or models, `head(col)` the nodes of a column
 *  header, `resultsOf` and `sizeOf` as in comparisonRows, `id` the id of the section, `title` its heading and
 *  `help` the line under it; `versionOf(col)`, when given, says whether the columns were trained on the same
 *  data (#958: dataset version, `foldOf(col)` and the images changed after the version, `staleOf(version)`; see
 *  dataVerdict); `sourceOf(col)`, when given, tags the columns whose mAP is Ultralytics' and warns when the
 *  columns mix the two implementations (see mapSource); `fieldsOf(col)`, when given, adds the configuration
 *  fields that differ (see configTable); `difference` (`{nameOf, urlOf}`, see differencePanel), when given, adds
 *  the difference of each column with the first on the same test images, unless the versions or folds differ.
 *  @returns {HTMLElement} The section. */
export function compareTable({ id, title, help, cols, head, resultsOf, sizeOf = null, versionOf = null, foldOf = null, staleOf = null, sourceOf = null, fieldsOf = null, difference = null }) {
  const data = versionOf ? dataVerdict(cols, { versionOf, foldOf: foldOf || (() => null), staleOf }) : null;
  const verdict = data ? verdictTexts(data, cols.map(versionOf).find((v) => v != null) ?? null) : { warnings: [], same: '' };
  const sameImages = !!data && !data.versions.length && !data.folds.length;   // other images: no paired verdict
  const ultralytics = (c) => !!sourceOf && sourceOf(c) === 'ultralytics';
  const warnings = [...verdict.warnings];
  if (sourceOf && mixedSources(cols, sourceOf)) warnings.push(t('cmp.mixed_map'));
  // keypoint mAPs of the old convention are tagged and, next to newer ones, left out of the best of their rows
  const oks = cols.map((c) => oksConvention(resultsOf(c)));
  const newer = oks.filter((o) => o && o !== 'old');
  const apart = oks.map((o) => newer.length > 0 && o === 'old');
  if (apart.some(Boolean)) warnings.push(t('cmp.old_oks'));
  if (new Set(newer).size > 1) warnings.push(t('cmp.mixed_oks'));
  const { groups, zeroClasses } = comparisonRows(cols, resultsOf, sizeOf);
  const cell = (row, v, best, ci) => el('td', { class: `num${best ? ' best' : ''}` }, v == null ? '—' : row.size ? fmtBytes(v) : fmtMetric(v), ci ? el('span', { class: 'cmp-ci' }, ciText(ci)) : null);
  const body = [];
  groups.forEach((g) => {
    if (!(g.rows.length === 1 && g.rows[0].size)) body.push(el('tr', { class: 'cmp-group' }, el('th', { scope: 'colgroup', colspan: String(cols.length + 1) }, g.title)));
    g.rows.forEach((row) => {
      const kp = String(row.key || '').startsWith('kp_');
      const best = bestOf(kp ? { ...row, values: row.values.map((v, i) => (apart[i] ? undefined : v)) } : row);
      body.push(el('tr', null, el('th', { scope: 'row' }, row.label),
        ...row.values.map((v, i) => cell(row, v, best != null && v === best && !(kp && apart[i]), row.cis && row.cis[i]))));
    });
  });
  return el('section', { class: 'tr-section md-compare', id, 'aria-labelledby': `${id}-t` },
    el('h3', { id: `${id}-t`, class: 'section-title' }, title),
    groups.length ? el('p', { class: 'muted tr-note' }, help) : null,
    cols.some(isBestFold) ? el('p', { class: 'muted tr-note cmp-kfold' }, icon('info', 14), ` ${t('cmp.kfold_note')} ${foldsNote(cols.some((c) => Object.values((resultsOf(c) || {}).test || {}).some((v) => typeof v === 'number')), cols.filter(isBestFold).every((c) => (resultsOf(c) || {}).fold_epoch === 'last'))}`) : null,
    verdict.same ? el('p', { class: 'muted tr-note cmp-same-data' }, icon('check', 14), ` ${verdict.same}`) : null,
    warnings.length
      ? el('ul', { class: 'tr-warnings cmp-mixed' }, ...warnings.map((text) => el('li', null, icon('warning', 14), el('span', null, text))))
      : null,
    groups.length ? null : emptyState('chart', { text: t('cmp.no_results'), compact: true }),
    groups.length ? el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table md-table' },
      el('caption', { class: 'sr-only' }, title),
      el('thead', null, el('tr', null, el('th', { scope: 'col' }, t('md.metric')), ...cols.map((c) => el('th', { scope: 'col' }, ...head(c), isBestFold(c) ? el('span', { class: 'muted cmp-fold-tag' }, t('md.best_fold')) : null, oksConvention(resultsOf(c)) === 'old' ? el('span', { class: 'muted cmp-fold-tag', title: t('cmp.oks_old_help') }, t('cmp.oks_old')) : null, ultralytics(c) ? el('span', { class: 'muted cmp-fold-tag', title: t('cmp.map_ultralytics_help') }, t('cmp.map_ultralytics')) : null)))),
      el('tbody', null, ...body))) : null,
    zeroClasses.length
      ? el('details', { class: 'cmp-zero' },
          el('summary', null, tn('cmp.zero_classes', zeroClasses.length)),
          el('p', { class: 'muted' }, zeroClasses.join(', ')))
      : null,
    difference && sameImages && groups.length ? differencePanel({ cols, ...difference }) : null,
    pairedPanel(cols, resultsOf, head),   // two replicas runs, seed by seed (#965)
    fieldsOf ? configTable({ id: `${id}-config`, cols, head, fieldsOf }) : null);
}

/** The checkbox of a card: chooses it for the comparison. `label` names the card ("Compare #3", read out and
 *  shown on hover; the bar above the list says what the boxes are for).
 *  @returns {HTMLElement} The label with the checkbox. */
export function compareCheck({ id, label, checked, onChange }) {
  const input = el('input', { type: 'checkbox', id, 'data-act': 'compare', 'aria-label': t('cmp.choose', { name: label }) });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  return el('label', { class: 'cmp-check', for: id, title: t('cmp.choose', { name: label }) }, input);
}

/** The compare bar: select all of this list (checked, mixed or not), how many are chosen, and clear.
 *  `chosen` and `total` are counts; `onAll(on)` and `onClear()` change the choice; `prefix` makes the ids unique.
 *  @returns {HTMLElement} The bar. */
export function compareBar({ prefix, chosen, total, onAll, onClear }) {
  const all = el('input', { type: 'checkbox', id: `${prefix}-all`, 'data-act': 'compare-all' });
  all.checked = total > 0 && chosen === total;
  all.indeterminate = chosen > 0 && chosen < total;
  all.addEventListener('change', () => onAll(all.checked));
  return el('div', { class: 'cmp-bar', role: 'group', 'aria-label': t('cmp.bar') },
    el('label', { class: 'cmp-check', for: `${prefix}-all` }, all, el('span', null, t('cmp.select_all', { n: num(total) }))),
    el('span', { class: 'cmp-count', 'aria-live': 'polite' }, icon('chart', 16),
      chosen >= 2 ? tn('cmp.chosen', chosen) : chosen === 1 ? t('cmp.need_one_more') : t('cmp.need_two')),
    /* always there, at the end of the bar: disabled with nothing chosen, so choosing moves nothing (#2246) */
    el('button', { type: 'button', class: 'btn small cmp-clear', 'data-act': 'compare-clear', disabled: !chosen, onclick: onClear }, t('cmp.clear')));
}
