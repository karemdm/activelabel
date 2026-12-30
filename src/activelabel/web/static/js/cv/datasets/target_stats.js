// @ts-check
/* Step 4, Data split: the values of the targets of a regression version, part by part (#961). Per target a table
 * with the size, mean, spread, range, shift from the training data and values outside its range of each part,
 * with a histogram on the bins all the parts share; the outliers by Tukey's rule (a dialog shows their images);
 * and the correlation of each pair of targets. */
import { leakPartName } from './leaks.js';
import { openModal } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { num, t, tn } from '../../shell/i18n.js';

/** A shift of the mean beyond this many standard deviations of the training data is marked. */
const SHIFT_MARK = 0.5;

/**
 * A number for the table, or a dash when there is none.
 * @param {number|null|undefined} x The number.
 * @returns {string} The number in the language of the page, or "—".
 */
export function figure(x) {
  return x == null ? '—' : num(x);
}

/**
 * A small histogram: one bar per shared bin, the tallest bar of the part full height.
 * @param {number[]} counts The values of the part in each bin.
 * @param {string} cls The color class of the part (`train`, `fold-0`...).
 * @param {number[]} edges The edges of the bins (their range is the title of a bar).
 * @returns {HTMLElement} The `span.tg-hist`.
 */
export function histBars(counts, cls, edges) {
  const top = Math.max(1, ...counts);
  return el('span', { class: 'tg-hist', 'aria-hidden': 'true' }, ...counts.map((n, i) => el('span', {
    class: `tg-bar ds-${cls}`,
    style: `height:${Math.round((n / top) * 100)}%`,
    title: `${num(edges[i])} – ${num(edges[i + 1])}: ${num(n)}`,
  })));
}

/**
 * The table of one target: a row per part.
 * @param {any} item One target of the report (`target`, `edges`, `parts`).
 * @param {Array<{key: string, label: string, cls: string}>} items The parts shown, in order.
 * @returns {HTMLElement} The table.
 */
export function targetTable(item, items) {
  const head = ['tg.part', 'tg.count', 'tg.mean', 'tg.range', 'tg.shift', 'tg.outside', 'tg.hist'];
  return el('div', { class: 'ds-table-wrap' }, el('table', { class: 'ds-table tg-table' },
    el('thead', null, el('tr', null, ...head.map((k) => el('th', { scope: 'col' }, t(k))))),
    el('tbody', null, ...items.filter((x) => item.parts[x.key]).map((x) => {
      const p = item.parts[x.key];
      const far = p.shift != null && Math.abs(p.shift) > SHIFT_MARK;
      return el('tr', null,
        el('th', { scope: 'row' }, x.label),
        el('td', null, num(p.count)),
        el('td', null, p.mean == null ? '—' : `${num(p.mean)} ± ${figure(p.std)}`),
        el('td', null, p.min == null ? '—' : `${num(p.min)} – ${num(p.max)}`),
        explained(el('td', { class: far ? 'tg-far' : '' }, p.shift == null ? '—' : `${p.shift > 0 ? '+' : ''}${num(p.shift)} σ`), t('tg.shift_help')),
        el('td', { class: p.outside ? 'tg-far' : '' }, num(p.outside)),
        el('td', null, histBars(p.hist || [], x.cls, item.edges || [])));
    }))));
}

/**
 * The dialog with the images of the outliers of a target, each with its value and its part.
 * @param {any} item One target of the report (`target`, `outliers`).
 * @param {number|string} projectId The project (for the thumbnails).
 * @returns {HTMLDialogElement} The open dialog.
 */
export function openOutliers(item, projectId) {
  const o = item.outliers;
  const close = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.close'));
  const dlg = el('dialog', { class: 'dialog wide tg-dialog', 'aria-label': t('tg.outliers_title', { target: item.target }) },
    el('div', { class: 'dialog-body' },
      el('h2', null, t('tg.outliers_title', { target: item.target })),
      el('p', null, t('tg.fences', { low: num(o.low), high: num(o.high) })),
      o.examples.length < o.count ? el('p', { class: 'muted' }, t('tg.outliers_shown', { shown: num(o.examples.length), n: num(o.count) })) : null,
      el('ul', { class: 'tg-thumbs' }, ...o.examples.map((x) => el('li', null, el('figure', null,
        el('img', { src: `/api/projects/${projectId}/images/${x.id}/thumb`, alt: '', loading: 'lazy', width: '120', height: '120' }),
        el('figcaption', null, el('strong', null, num(x.value)), el('span', { class: 'muted' }, ` · ${leakPartName(x.part)}`)))))),
      el('div', { class: 'form-actions' }, close)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
  close.focus();
  return dlg;
}

/**
 * The line of the outliers of a target, with the button that shows their images.
 * @param {any} item One target of the report.
 * @param {number|string} projectId The project.
 * @returns {HTMLElement} The line.
 */
export function outlierLine(item, projectId) {
  const o = item.outliers || { count: 0 };
  if (!o.count) return el('p', { class: 'muted tg-outliers' }, t('tg.no_outliers'));
  return el('p', { class: 'tg-outliers' }, tn('tg.outliers', o.count, { n: num(o.count), low: num(o.low), high: num(o.high) }), ' ',
    el('button', { type: 'button', class: 'btn small', onclick: () => openOutliers(item, projectId) }, icon('images', 14), t('tg.see')));
}

/**
 * The block of the target values of a regression version.
 * @param {any} report `stats.targets` of a preview or a version (`targets`, `correlations`), or undefined.
 * @param {Array<{key: string, label: string, cls: string}>} items The parts shown, in order.
 * @param {number|string} projectId The project.
 * @param {boolean} [titled] With its own title (false inside a section that has one).
 * @returns {HTMLElement|null} The block, or null without a report.
 */
export function targetPanel(report, items, projectId, titled = true) {
  if (!report || !(report.targets || []).length) return null;
  const pairs = (report.correlations || []).filter((c) => c.r != null);
  return el('section', { class: 'tg-panel' },
    titled ? el('h4', { class: 'section-title' }, t('tg.title')) : null,
    el('p', { class: 'muted ds-help' }, t('tg.help')),
    ...report.targets.map((item) => el('div', { class: 'tg-target' },
      el('h5', null, item.target), targetTable(item, items), outlierLine(item, projectId))),
    pairs.length ? el('p', { class: 'tg-corr' }, el('strong', null, `${t('tg.correlation')}: `),
      pairs.map((c) => `${c.a} × ${c.b} r = ${num(c.r)}`).join(' · ')) : null);
}
