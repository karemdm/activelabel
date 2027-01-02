// @ts-check
/* Step 4, Data split: what the new-version dialog shows once the server has worked out the split: the sizes of the
 * parts, the class table with its balance chart, the checks of the images (leaks, targets, pixels) and the warnings. */
import { partBalance, SHOWN } from './distributions.js';
import { inheritRows, inheritText } from './inherit_ui.js';
import { leakPanel } from './leaks.js';
import { partName } from '../common/names.js';
import { pixelPanel } from './pixel_stats.js';
import { sharesOf } from './split_math.js';
import { targetPanel } from './target_stats.js';
import { el, fill, icon } from '../../shell/dom.js';
import { lower, num, t, tn } from '../../shell/i18n.js';
import { barLabel, classReasonList, cleanWarnings, partsBar, sharedAlert, sharedVideos, statFor, totalOf, trainBlockReason, videoInfos, videoText, warnText } from './version_card.js';
import { can } from '../../shell/capabilities.js';

/**
 * What the dialog gives the report: only the fields it reads (the dialog's state has them).
 * @typedef {object} ReportHost
 * @property {{projectId: number, ctx: Record<string, any>}} step The Data split step.
 * @property {boolean} cls Whether the project is a classification one.
 * @property {HTMLElement} previewBox Where the report is drawn.
 * @property {HTMLInputElement} allowBox The "create anyway" switch.
 */

/**
 * The class table of the preview and the nodes around it.
 * @typedef {object} ClassTable
 * @property {boolean} cls Whether the project is a classification one (images per class, not objects).
 * @property {{label: string, n: number, cls: string, key: string}[]} items The parts shown.
 * @property {{images?: number, background?: number, objects?: Record<string, number>}[]} per The statistics of each part.
 * @property {{inherit?: any}} d The answer of the preview (its `inherit` report).
 * @property {number} bgTotal The background images of all the parts.
 * @property {{c: string, cells: number[], zero: boolean, sum: number}[]} ranked The classes with their counts per part, the rarest first.
 * @property {string[]} classList The classes, the rarest first.
 * @property {HTMLElement[]} classRows The rows of the classes.
 * @property {boolean} all Whether every class is shown, not the first few.
 * @property {HTMLElement} body The table body.
 * @property {HTMLElement} balanceBox Where the balance chart is drawn.
 * @property {HTMLButtonElement} more The button that shows all the classes or fewer.
 */

/** A class with fewer images than this in a part is too few to learn from or to be measured on (#4108). */
export const FEW_MIN = 3;
/** The classes with few images listed in the warning before the rest is folded. */
const FEW_SHOWN = 4;

/**
 * The parts that cannot be empty (training and validation) and are, as the preview says.
 * @param {{empty_parts?: string[]}} d The answer of the preview.
 * @returns {string[]} The names of those parts.
 */
export function blockedParts(d) {
  return (d.empty_parts || []).filter((p) => p === 'train' || p === 'val');
}

/**
 * The row of the table that says how many images each part has (or what a class has).
 * @param {string} label The row label.
 * @param {number[]} cells The numbers, one per part.
 * @param {string} [cl] A class of the row.
 * @returns {HTMLElement} The row.
 */
function row(label, cells, cl = '') {
  return el('tr', { class: cl }, el('th', { scope: 'row' }, label), ...cells.map((c) => el('td', null, num(c))));
}

/**
 * A class row: the count, the share of the class in each part, and a marked 0 in a part that has images.
 * @param {ClassTable['items']} items The parts shown.
 * @param {string} c The class.
 * @param {number[]} cells Its count in each part.
 * @param {boolean} zero Whether a part with images has none of it.
 * @returns {HTMLElement} The row.
 */
function classRow(items, c, cells, zero) {
  const sum = cells.reduce((a, n) => a + n, 0);
  const shares = sharesOf(cells);   // whole percentages that add up to 100, not 101 by rounding (#3574)
  return el('tr', { class: zero ? 'ds-rare' : '' }, el('th', { scope: 'row' }, c),
    ...cells.map((n, i) => (n === 0 && items[i].n > 0
      ? el('td', { class: 'ds-zero', title: t('ds.zero_help', { class: c, part: items[i].label }) }, icon('warning', 12), el('strong', null, '0'), el('span', { class: 'sr-only' }, ` ${t('ds.zero_sr')}`))
      : n > 0 && n < FEW_MIN
        ? el('td', { class: 'ds-few', title: t('ds.few_help', { class: c, part: items[i].label, minimum: FEW_MIN }) }, icon('warning', 12), num(n), el('small', { class: 'ds-share' }, sum ? `${shares[i]}%` : ''), el('span', { class: 'sr-only' }, ` ${t('ds.few_sr')}`))
        : el('td', { title: sum ? t('ds.class_share', { pct: shares[i] }) : null }, num(n), el('small', { class: 'ds-share' }, sum ? `${shares[i]}%` : '')))));
}

/**
 * Draws the class table, the balance chart and the button that shows more classes.
 * @param {ClassTable} table The class table.
 */
function paintTable(table) {
  const rows = table.all ? table.classRows : table.classRows.slice(0, SHOWN);
  fill(table.body,
    row(table.bgTotal > 0 ? t('ds.images_with_bg') : t('ds.images'), table.items.map((x, i) => (table.per[i].images != null ? table.per[i].images : x.n)), 'strong'),
    table.bgTotal > 0 ? row(t('ds.background'), table.per.map((s) => s.background || 0)) : null,
    ...inheritRows(table.d.inherit, table.items).map((r) => row(r.label, r.cells, 'ds-inherit')),
    table.classRows.length ? el('tr', { class: 'sub' }, el('th', { scope: 'colgroup', colspan: String(table.items.length + 1) }, table.cls ? t('ds.images_per_class') : t('ds.objects_per_class'))) : null,
    ...rows);
  const chart = partBalance(table.items, table.per, table.classList.slice(0, rows.length));
  /* the table has the numbers: the chart is one click away, not a second copy under it (#2087) */
  fill(table.balanceBox, chart ? el('details', { class: 'ds-more' }, el('summary', null, t('dist.balance_title')), el('p', { class: 'muted ds-help' }, t('dist.balance_help')), chart) : null);
  table.more.hidden = table.classRows.length <= SHOWN;
  table.more.textContent = table.all ? t('ds.show_less') : t('ds.show_all', { n: num(table.classRows.length) });
  table.more.setAttribute('aria-expanded', String(table.all));
}

/**
 * The classes with their counts per part, the rarest first (those missing from a part before the others): they are
 * the ones at risk.
 * @param {ClassTable['per']} per The statistics of each part.
 * @param {ClassTable['items']} items The parts shown.
 * @returns {{c: string, cells: number[], zero: boolean, sum: number}[]} The classes, ranked.
 */
function rankClasses(per, items) {
  /** @type {string[]} */
  const names = [];
  per.forEach((s) => Object.keys(s.objects || {}).forEach((c) => { if (!names.includes(c)) names.push(c); }));
  return names.map((c) => {
    const cells = per.map((s) => (s.objects || {})[c] || 0);
    const zero = cells.some((n, i) => n === 0 && items[i].n > 0);
    return { c, cells, zero, sum: cells.reduce((a, n) => a + n, 0) };
  }).sort((a, b) => (Number(b.zero) - Number(a.zero)) || (a.sum - b.sum) || a.c.localeCompare(b.c));
}

/**
 * The warning box of the classes that have a few images (fewer than `FEW_MIN`, not none) in a part: one line per class
 * with its parts, the rest folded, closed until opened (as in the Continuous Learning export).
 * @param {{c: string, cells: number[]}[]} ranked The classes with their counts per part.
 * @param {ClassTable['items']} items The parts shown.
 * @returns {HTMLElement|null} The box, or null when every class has enough.
 */
export function fewWarning(ranked, items) {
  const lines = ranked.map(({ c, cells }) => ({
    c, parts: cells.map((n, i) => (n > 0 && n < FEW_MIN && items[i].n > 0 ? t('ds.few_part', { count: num(n), part: lower(items[i].label) }) : null)).filter(Boolean),
  })).filter((x) => x.parts.length).map((x) => el('li', null, t('ds.few_item', { name: x.c, parts: x.parts.join(', ') })));
  if (!lines.length) return null;
  const rest = lines.splice(FEW_SHOWN);
  const more = rest.length ? el('details', { class: 'ds-few-more' }, el('summary', null, tn('ds.few_more', rest.length, { n: num(rest.length) })), el('ul', null, ...rest)) : null;
  return el('details', { class: 'ds-few-box', role: 'note' }, el('summary', null, icon('warning'), t('ds.few_title', { minimum: FEW_MIN })), el('ul', null, ...lines), more);
}

/**
 * Makes the class table of a preview and draws it once.
 * @param {boolean} cls Whether the project is a classification one.
 * @param {ClassTable['items']} items The parts shown.
 * @param {ClassTable['d']} d The answer of the preview.
 * @param {Record<string, any>} stats The statistics of the answer.
 * @param {boolean} [regression] Whether the project is a regression one (no classes or objects to count).
 * @returns {{table: ClassTable, head: HTMLElement}} The table and its header row.
 */
function buildClassTable(cls, items, d, stats, regression = false) {
  const per = items.map((x) => statFor(stats, x));
  const ranked = regression ? [] : rankClasses(per, items); // the values of the targets have their own panel (#2234)
  const table = /** @type {ClassTable} */ ({
    cls, items, per, d, ranked,
    bgTotal: per.reduce((a, s) => a + (Number(s.background) || 0), 0),
    classList: ranked.map((r) => r.c),
    classRows: ranked.map((r) => classRow(items, r.c, r.cells, r.zero)),
    all: false,
    body: el('tbody'),
    balanceBox: el('div', { class: 'ds-balance' }),
  });
  table.more = el('button', { type: 'button', class: 'btn small', 'aria-expanded': 'false', onclick: () => { table.all = !table.all; paintTable(table); } });
  paintTable(table);
  const head = el('tr', null, el('th', { scope: 'col' }, ''), ...items.map((x) => el('th', { scope: 'col' }, x.label)));
  return { table, head };
}

/**
 * The line that says a training or validation part is empty (with the "create anyway" choice), or why the version
 * cannot train.
 * @param {ReportHost} host The dialog.
 * @param {string[]} blocked The empty parts that matter.
 * @param {string|null} reason Why the sizes cannot train, or null.
 * @returns {HTMLElement|null} The line, or null when nothing is wrong.
 */
function emptyPartNote(host, blocked, reason) {
  if (blocked.length) {
    return el('li', { class: 'report-line ds-warn ds-blocked', role: 'alert' }, icon('warning'),
      el('div', null,
        el('p', null, t('ds.empty_blocked', { parts: blocked.map((p) => lower(partName(p))).join(t('ds.and')) })),
        el('label', { for: host.allowBox.id, class: 'ds-check' }, host.allowBox, el('span', null, t('ds.allow_empty')))));
  }
  return reason ? el('li', { class: 'report-line ds-warn ds-blocked' }, icon('warning'), reason) : null;
}

/**
 * One warning line of the report: its text and, for classes missing from a part, the reason of each (#2294).
 * @param {Record<string, any>} w The warning.
 * @param {ClassTable['items']} items The parts shown.
 * @returns {HTMLElement} The line's content.
 */
function warnLine(w, items) {
  const reasons = classReasonList(w);
  return el('span', null, warnText(w, items, false, !!reasons), reasons);
}

/**
 * The warning lines of the report, and the information lines (videos, the version it started from).
 * @param {ReportHost} host The dialog.
 * @param {Record<string, any>} d The answer of the preview.
 * @param {ClassTable['items']} items The parts shown.
 * @param {string[]} blocked The empty parts that matter (said above, with the choice).
 * @param {boolean} driftSaid Whether the line under the fields already gives the real shares (said once, #1771).
 * @returns {{warns: HTMLElement[], infos: HTMLElement[]}} The lines.
 */
function warningLines(host, d, items, blocked, driftSaid) {
  const warns = cleanWarnings(d.warnings, items).filter((w) => !(w.code === 'part_empty' && blocked.includes(w.part)))  // said above, with the choice
    .filter((w) => !(driftSaid && w.code === 'drift'))  // the real shares are said under the fields
    .filter((w) => !['video_parts_shared', 'split_leaks', 'split_group_leaks'].includes(w.code))   // said by the leak report
    .filter((w) => !(w.code === 'no_curation' && d.leaks))   // the leak report already says that near-identical images were not checked (#2578)
    .filter((w) => !['unlabelled_left_out', 'background_left_out', 'unreviewed_left_out', 'batch_left_out', 'in_progress_left_out'].includes(w.code))   // said once, above the table
    .map((w) => el('li', { class: 'report-line ds-warn' }, icon('warning'), warnLine(w, items)));
  const infos = videoInfos(d.warnings).map((w) => el('li', { class: 'report-line ds-info' }, icon('info'), videoText(w, d.videos)));
  if (d.inherit) infos.unshift(el('li', { class: 'report-line ds-info' }, icon('info'), inheritText(d.inherit)));
  return { warns, infos };
}

/**
 * The line of the images left out because a label of theirs was accepted in a batch and nobody checked it yet, with the
 * link to the review that shows them (#4174).
 * @param {number} projectId The project.
 * @param {number} count The images left out.
 * @returns {HTMLElement} The line.
 */
export function batchOutLine(projectId, count) {
  const review = `/projects/${projectId}/annotate?mode=review&filter=batch`;
  return el('p', { class: 'muted ds-help ds-batch-out' }, tn('ds.preview_batch_out', count, { n: num(count) }), ' ', el('a', { href: review }, t('ds.preview_batch_check')));
}

/**
 * Draws the preview report in the dialog.
 * @param {ReportHost} host The dialog.
 * @param {Record<string, any>} d The answer of the preview.
 * @param {Record<string, any>} sizes The sizes of the parts.
 * @param {ClassTable['items']} items The parts shown.
 * @param {boolean} [driftSaid] Whether the line under the fields already gives the real shares.
 */
export function drawReport(host, d, sizes, items, driftSaid = false) {
  const blocked = blockedParts(d);
  const emptyNote = emptyPartNote(host, blocked, trainBlockReason(sizes));
  const { table, head } = buildClassTable(host.cls, items, d, d.stats || {}, can(host.step.ctx.project, 'numeric_targets'));
  const few = fewWarning(table.ranked, items);
  const { warns, infos } = warningLines(host, d, items, blocked, driftSaid);
  const quiet = !driftSaid && !infos.length && !sharedVideos(d.warnings) && !few;   // "no warnings" only when nothing above warns
  const leftOut = (d.warnings || []).filter((w) => ['unlabelled_left_out', 'unreviewed_left_out', 'in_progress_left_out'].includes(w.code)).reduce((a, w) => a + (w.images || 0), 0);
  const backgroundOut = (d.warnings || []).filter((w) => w.code === 'background_left_out').reduce((a, w) => a + (w.images || 0), 0);
  const batchOut = (d.warnings || []).filter((w) => w.code === 'batch_left_out').reduce((a, w) => a + (w.images || 0), 0);
  fill(host.previewBox,
    el('h3', { class: 'section-title' }, t('ds.preview'), el('span', { class: 'muted' }, ` · ${tn('status.images_active', totalOf(items))}`)),
    leftOut ? el('p', { class: 'muted ds-help' }, tn('ds.preview_left_out', leftOut, { n: num(leftOut) })) : null,
    backgroundOut ? el('p', { class: 'muted ds-help' }, tn('ds.preview_background_out', backgroundOut, { n: num(backgroundOut) })) : null,
    batchOut ? batchOutLine(host.step.projectId, batchOut) : null,
    partsBar(items, barLabel(items)),
    el('div', { class: 'ds-table-wrap' }, el('table', { class: 'ds-table' }, el('thead', null, head), table.body)),
    table.more,
    few,
    table.balanceBox,
    targetPanel(d.stats && d.stats.targets, items, host.step.projectId),
    pixelPanel(d.stats && d.stats.pixels, items),
    sharedAlert(sharedVideos(d.warnings)),
    leakPanel(d.leaks, host.step.projectId),
    warns.length || emptyNote ? el('ul', { class: 'ds-warns', 'aria-label': t('ds.warnings') }, emptyNote, ...warns) : quiet ? el('p', { class: 'report-line ds-ok' }, icon('check'), t('ds.no_warnings')) : null,
    infos.length ? el('ul', { class: 'ds-warns ds-infos' }, ...infos) : null);
}
