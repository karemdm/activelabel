// @ts-check
/* Step 4, Data split: the leak report of a split (#609), near-identical images that fall in different parts, in
 * the preview of a new version and on a saved one, with a dialog that shows the pairs side by side. */
import { partName } from '../common/names.js';
import { openModal } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/** The name of a part of the report: train, val, test, or `fold<N>` (0-based) for a fold.
 *  @param {string} key The part: `train`, `val`, `test` or `fold<N>`.
 *  @returns {string} The name in the interface language. */
export function leakPartName(key) {
  const fold = /^fold(\d+)$/.exec(String(key || ''));
  return fold ? t('ds.fold', { n: Number(fold[1]) + 1 }) : partName(key);
}

/** How a pair was found, in words; with its distance when that says something (bits of the hash, cosine on the map).
 *  @param {{kind: string, distance?: number}} pair The pair of the report.
 *  @returns {string} The text. */
export function kindText(pair) {
  const kind = t(`leaks.kind_${pair.kind}`);
  if (pair.kind === 'phash') return `${kind} · ${tn('leaks.bits', pair.distance, { n: num(pair.distance) })}`;
  if (pair.kind === 'map') return `${kind} · ${t('leaks.distance', { d: num(pair.distance) })}`;
  return kind;
}

/** The ways of comparing that ran, joined for a sentence ("same content, perceptual hash"). */
export const checkedText = (report) => (report.checked || []).map((k) => t(`leaks.kind_${k}`)).join(', ');

/** What could not be compared and how to fix it, one sentence per way (none when everything was compared).
 *  @param {{checked?: string[], unchecked?: {phash?: number, map?: number}}} report The leak report.
 *  @returns {string[]} The sentences. */
export function uncheckedNotes(report) {
  const out = [];
  const missing = report.unchecked || {};
  const checked = report.checked || [];
  if (!checked.includes('phash')) out.push(t('leaks.no_phash'));
  else if (missing.phash > 0) out.push(tn('leaks.unchecked_phash', missing.phash, { n: num(missing.phash) }));
  if (!checked.includes('map')) out.push(t('leaks.no_map'));
  else if (missing.map > 0) out.push(tn('leaks.unchecked_map', missing.map, { n: num(missing.map) }));
  return out;
}

/** The groups of the chosen grouping that sit in more than one part (#976), as one line, or null when there are none.
 *  @param {{groups?: {count?: number, examples?: {group: string, parts: string[]}[]}}|null|undefined} report The leak report.
 *  @returns {HTMLElement|null} The line. */
export function groupLeakLine(report) {
  const g = (report && report.groups) || {};
  if (!(g.count > 0)) return null;
  const examples = (g.examples || []).slice(0, 5).map((x) => `${x.group} (${x.parts.map(leakPartName).join(' × ')})`).join(', ');
  return el('p', { class: 'leak-groups' }, el('strong', null, tn('leaks.groups', g.count, { n: num(g.count) })), examples ? ` ${examples}` : '');
}

/**
 * The thumbnail of an image of the project, loaded when it comes into view.
 * @param {any} projectId The project.
 * @param {any} id The image.
 * @returns {HTMLElement} The picture.
 */
export const thumb = (projectId, id) => el('img', { src: `/api/projects/${projectId}/images/${id}/thumb`, alt: '', loading: 'lazy', width: '160', height: '160' });

/** The dialog with the pairs of the report: each pair side by side, with its parts and how it was found.
 *  @param {{examples?: object[], pairs: number, images: number}} report The leak report.
 *  @param {number} projectId The project.
 *  @returns {HTMLElement} The dialog (already open). */
export function openLeakPairs(report, projectId) {
  const examples = report.examples || [];
  const row = (pair) => el('li', { class: 'leak-pair' },
    ...[[pair.a, pair.parts[0]], [pair.b, pair.parts[1]]].map(([id, part]) => el('figure', null, thumb(projectId, id),
      el('figcaption', null, el('strong', null, leakPartName(part)), el('span', { class: 'muted' }, ` · ${id}`)))),
    el('p', { class: 'muted leak-kind' }, kindText(pair), pair.video ? ` · ${t('leaks.same_video')}` : ''));
  const close = el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.close'));
  const dlg = el('dialog', { class: 'dialog wide leak-dialog', 'aria-label': t('leaks.title') },
    el('div', { class: 'dialog-body' },
      el('h2', null, t('leaks.title')),
      el('p', null, tn('leaks.found', report.pairs, { n: num(report.pairs), images: num(report.images) })),
      examples.length < report.pairs ? el('p', { class: 'muted' }, tn('leaks.more', report.pairs, { shown: num(examples.length) })) : null,
      el('ul', { class: 'leak-pairs' }, ...examples.map(row)),
      el('p', { class: 'muted' }, t('leaks.fix')),
      el('div', { class: 'form-actions' }, close)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
  close.focus();
  return dlg;
}

/** The leak report of a split: an alert with the pairs per part and a button to see them, a line saying none were
 *  found (with what was compared), or null for a version made before the check existed. `compact` leaves out the
 *  "none found" line (the cards of the versions only say when there is a leak). A saved version's report checked
 *  again after the curation (`rechecked`) says so, with what to do. A saved version offers its groups in the Leaks tile
 *  of Curation (#4117).
 *  @param {object|null|undefined} report The leak report of the split.
 *  @param {number} projectId The project.
 *  @param {boolean} [compact] Leave out the "none found" line.
 *  @param {(() => void)|null} [openCuration] Opens the Leaks tile of Curation on this version, or null (a preview).
 *  @returns {HTMLElement|null} The panel. */
export function leakPanel(report, projectId, compact = false, openCuration = null) {
  if (!report || typeof report !== 'object') return null;
  const groups = groupLeakLine(report);
  if (!(report.pairs > 0) && groups) return el('div', { class: 'ds-shared leak-alert', role: 'alert' }, icon('warning', 16), el('div', null, groups));
  if (!(report.pairs > 0)) {
    if (compact) return null;
    const exactOnly = !(report.checked || []).includes('phash');   // "none found" would contradict "duplicates not checked" (#2522)
    return el('div', { class: `report-line leak-none ${exactOnly ? 'ds-info' : 'ds-ok'}` }, icon(exactOnly ? 'info' : 'check'),
      el('div', null, el('p', null, t(exactOnly ? 'leaks.none_exact' : 'leaks.none')),
        el('p', { class: 'muted ds-help' }, t('leaks.checked', { list: checkedText(report) }), ...uncheckedNotes(report).map((x) => ` ${x}`))));
  }
  const between = (report.by_parts || []).map((x) => el('li', null, `${leakPartName(x.parts[0])} × ${leakPartName(x.parts[1])}: `, el('strong', null, num(x.pairs))));
  return el('div', { class: 'ds-shared leak-alert', role: 'alert' }, icon('warning', 16),
    el('div', null,
      el('p', null, el('strong', null, tn('leaks.found', report.pairs, { n: num(report.pairs), images: num(report.images) }))),
      between.length ? el('ul', { class: 'leak-between' }, ...between) : null,
      groups,
      report.rechecked ? el('p', { class: 'ds-help leak-rechecked' }, t('leaks.rechecked')) : null,   // a version made before the curation (#2818)
      compact ? null : el('p', { class: 'muted ds-help' }, t('leaks.checked', { list: checkedText(report) }), ...uncheckedNotes(report).map((x) => ` ${x}`)),
      el('div', { class: 'leak-actions' },
        el('button', { type: 'button', class: 'btn small leak-see', onclick: () => openLeakPairs(report, projectId) }, icon('images', 14), t('leaks.see')),
        openCuration ? el('button', { type: 'button', class: 'btn small leak-curation', 'data-act': 'leaks-curation', onclick: openCuration }, t('leaks.open_curation')) : null)));
}
