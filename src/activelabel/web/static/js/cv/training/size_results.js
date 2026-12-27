// @ts-check
/* Step 5, Training, run detail of a detection, instance or keypoint run (#886): the box AP by object size. The
   workers write to each part of results.json `by_size` ({tiny|small|medium|large: {map50, map50_95, objects}}),
   the size being the area of the box relative to the photo, in the buckets of the box sizes chart
   (curation/distributions.py). A size without objects has no AP (null): shown as a dash, not 0. Older runs have
   no `by_size` and show nothing. */
import { el } from '../../shell/dom.js';
import { fmtMetric, num, t } from '../../shell/i18n.js';

/** The object sizes, smallest first (the keys of `by_size` and of the box sizes chart `dist.area.*`). */
export const SIZES = ['tiny', 'small', 'medium', 'large'];

/**
 * The rows of the table: `{ key, map50, map50_95, objects }` for each size the part has, smallest first.
 * @param {any} part The part of the results (`by_size` is read from it).
 * @returns {Array<{key: string, map50?: number|null, map50_95?: number|null, objects?: number}>} The row of each size.
 */
export function sizeRows(part) {
  const by = (part && part.by_size) || {};
  return SIZES.filter((k) => by[k]).map((k) => ({ key: k, ...by[k] }));
}

/**
 * The "by size" block of a part of the results, or null when the part has no `by_size`.
 * @param {any} part The part of the results.
 * @returns {HTMLElement|null} The block, or null without rows.
 */
export function sizeBlock(part) {
  const rows = sizeRows(part);
  if (!rows.length) return null;
  const ap = (v) => el('td', { class: 'num' }, typeof v === 'number' ? fmtMetric(v) : '—');
  return el('div', { class: 'tr-block tr-by-size' },
    el('h4', null, t('tr.by_size')),
    el('p', { class: 'muted tr-note' }, t('tr.by_size_help')),
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table' },
      el('caption', { class: 'sr-only' }, t('tr.by_size')),
      el('thead', null, el('tr', null,
        el('th', { scope: 'col' }, t('tr.size')), el('th', { scope: 'col' }, t('tr.metric.map50')),
        el('th', { scope: 'col' }, t('tr.metric.map50_95')), el('th', { scope: 'col' }, t('tr.support.objects')))),
      el('tbody', null, ...rows.map((r) => el('tr', null,
        el('th', { scope: 'row' }, t(`dist.area.${r.key}`)), ap(r.map50), ap(r.map50_95), el('td', { class: 'num' }, num(r.objects || 0))))))));
}
