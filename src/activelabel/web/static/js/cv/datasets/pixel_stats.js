// @ts-check
/* Step 4, Data split: the pixels of each class of a segmentation version, part by part (#978). Per part the share
 * of the background and of each class, from the polygons by the pixel rule of the training, and a histogram of the
 * coverage of the images (their share that is not background); per class the regions too small to learn. */
import { histBars } from './target_stats.js';
import { el } from '../../shell/dom.js';
import { LOCALE, num, t, tn } from '../../shell/i18n.js';

/**
 * A share as a percentage, with more digits when it is small.
 * @param {number|null|undefined} share The share, from 0 to 1.
 * @returns {string} The percentage in the language of the page, or "—".
 */
export function shareText(share) {
  if (share == null) return '—';
  const digits = share > 0 && share < 0.01 ? 2 : 1;
  return new Intl.NumberFormat(LOCALE, { style: 'percent', maximumFractionDigits: digits }).format(share);
}

/**
 * The table of the shares: a row per part, a column for the background and one per class.
 * @param {any} report `stats.pixels` (`classes`, `parts`, `edges`).
 * @param {Array<{key: string, label: string, cls: string}>} items The parts shown, in order.
 * @returns {HTMLElement} The table.
 */
export function pixelTable(report, items) {
  const classes = report.classes || [];
  return el('div', { class: 'ds-table-wrap' }, el('table', { class: 'ds-table tg-table px-table' },
    el('thead', null, el('tr', null,
      el('th', { scope: 'col' }, t('tg.part')),
      el('th', { scope: 'col' }, t('px.images')),
      el('th', { scope: 'col' }, t('px.background')),
      ...classes.map((c) => el('th', { scope: 'col' }, c)),
      el('th', { scope: 'col', title: t('px.cover_help') }, t('px.cover')))),
    el('tbody', null, ...items.filter((x) => report.parts[x.key]).map((x) => {
      const p = report.parts[x.key];
      return el('tr', null,
        el('th', { scope: 'row' }, x.label),
        el('td', null, num(p.images)),
        el('td', null, shareText(p.background)),
        ...classes.map((c) => el('td', null, p.pixels ? shareText((p.classes || {})[c] || 0) : '—')),
        el('td', null, histBars(p.cover || [], x.cls, report.edges || [])));
    }))));
}

/**
 * The line of the regions under the pixel limit, class by class.
 * @param {any} report `stats.pixels` (`tiny`, `tiny_px`).
 * @returns {HTMLElement} The line.
 */
export function tinyLine(report) {
  const tiny = Object.entries(report.tiny || {}).filter(([, n]) => n > 0);
  if (!tiny.length) return el('p', { class: 'muted tg-outliers' }, t('px.no_tiny', { px: num(report.tiny_px) }));
  const total = tiny.reduce((s, [, n]) => s + n, 0);
  return el('p', { class: 'tg-outliers' }, tn('px.tiny', total, { n: num(total), px: num(report.tiny_px) }), ' ',
    tiny.map(([c, n]) => `${c} ${num(n)}`).join(' · '));
}

/**
 * The block of the pixels of a segmentation version.
 * @param {any} report `stats.pixels` of a preview or a version, or undefined.
 * @param {Array<{key: string, label: string, cls: string}>} items The parts shown, in order.
 * @param {boolean} [titled] With its own title (false inside a section that has one).
 * @returns {HTMLElement|null} The block, or null without a report.
 */
export function pixelPanel(report, items, titled = true) {
  if (!report || !report.parts || !Object.keys(report.parts).length) return null;
  return el('section', { class: 'tg-panel', 'data-testid': 'px-panel' },
    titled ? el('h4', { class: 'section-title' }, t('px.title')) : null,
    el('p', { class: 'muted ds-help' }, t('px.help')),
    pixelTable(report, items),
    tinyLine(report));
}
