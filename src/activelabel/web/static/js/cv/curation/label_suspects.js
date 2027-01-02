// @ts-check
/* The images the label check put under suspicion (#1742), the highest score first and "Load more" for the next ones
 * (#3991): each with its thumbnail, its labels now, the class the check suggests, why it is under suspicion (the
 * share the check gives each class, the objects, or the near duplicate with another class) and its score. A row is fixed in place: "Accept" gives the
 * image the suggested class, "Keep" says its label is right (both take it out of the list, with Undo in the toast),
 * and "Open" shows it in the annotator. "Kept (N)" lists the kept labels, each with "Back to the list", the way back
 * once the toast is gone (as "Kept" in Curation, #2939). The list can keep the images of one class only (the class picker) and starts from a lowest score
 * that keeps about one page (#2305): a large project does not open on dozens of pages. "Accept all" takes at once
 * the suggestions of the list shown the model is sure enough of (`accept_confidence`, 50%), and one Undo takes them
 * back; the weaker ones are accepted one by one. Each row says what besides its suspicion put it on the list (its `reasons`). */
import { ANNOTATOR_TYPES, annotatorPath, placeOf } from '../annotator/annotator_queue.js';
import { api } from '../../shell/api.js';
import { classPicker } from '../../shell/class_picker.js';
import { dataTable } from '../../shell/data_table.js';
import { el, fill } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { nf1, num, t, tn } from '../../shell/i18n.js';
import { closeToast, toast, toastError } from '../../shell/toast.js';

/** Rows per page. */
export const PAGE_SIZE = 50;

/**
 * The score of a row as a percentage ("87.5%").
 * @param {number|string} score The score, from 0 to 1.
 * @returns {string} The text.
 */
export const scoreText = (score) => `${nf1.format((Number(score) || 0) * 100)}%`;

/**
 * The labels of a row now, joined; a dash for an image without one.
 * @param {string[]|null|undefined} labels The labels of the image.
 * @returns {string} The text.
 */
export const labelsText = (labels) => (labels && labels.length ? [...new Set(labels)].join(', ') : '—');

/** How long the toast with "Undo" stays (ms). */
const UNDO_MS = 10000;

/**
 * The query of one page of the list.
 * @param {{page: number, label: string|null, minScore?: number|null, showKept?: boolean}} view The page, the class
 *   chosen, the lowest score (null lets the server start from the level that keeps one page) and whether the kept
 *   labels are listed.
 * @returns {string} The query string.
 */
export function pageQuery(view) {
  const q = new URLSearchParams({ offset: String(view.page * PAGE_SIZE), limit: String(PAGE_SIZE) });
  if (view.showKept) q.set('kept', 'true');
  if (view.label) q.set('label', view.label);
  if (view.minScore != null) q.set('min_score', String(view.minScore));
  return q.toString();
}

/**
 * The text of one level of the lowest-score picker: "All (1,524)" or "≥ 90% (37)".
 * @param {[number, number]} level The lowest score of the level and how many rows it keeps.
 * @returns {string} The text of the option.
 */
export function levelText([score, count]) {
  return score > 0 ? t('lcs.level', { score: scoreText(score), n: num(count) }) : t('lcs.level_all', { n: num(count) });
}

/** @typedef {object} SuspectsList What the list keeps: the page's `projectId`, `task()`, `classification()` and `onChange()`,
 *  its `node`, the class picker, the last `page` loaded (0: the first one), the class (`label`) and the lowest score
 *  (`minScore`) shown, whether the kept labels are listed (`showKept`) and the server's answer (`data`, with the
 *  `items` of every page loaded). */

/** Reads one page of the list. @param {SuspectsList} s The list. @param {number} page The page (0: the first one).
 *  @returns {Promise<*>} The server's answer. */
const readPage = (s, page) => api('GET', `/projects/${s.projectId}/curation/mistakenness/suspects?${pageQuery({ ...s, page })}`);

/** Reads the pages loaded again (after a decision the rows move up), from the first one: a page that comes back
 *  empty ends the list. @param {SuspectsList} s The list. */
async function load(s) {
  let data;
  try {
    data = await readPage(s, 0);
    if (data.min_score != null) s.minScore = data.min_score;   // the next pages keep the level the first one started from
    for (let page = 1; page <= s.page && (data.items || []).length === page * PAGE_SIZE; page += 1) {
      const next = await readPage(s, page);
      data = { ...next, items: [...data.items, ...(next.items || [])] };
    }
  } catch (err) { toastError(err); return; }
  s.data = data;
  s.page = Math.max(0, Math.ceil((data.items || []).length / PAGE_SIZE) - 1);
  if (s.showKept && !s.data.kept) { switchView(s, false); return; }   // the last kept label went back: the list again
  draw(s);
}

/** "Load more": the next page joins the rows shown. @param {SuspectsList} s The list.
 *  @param {HTMLButtonElement} button The button, disabled while it reads. */
async function loadMore(s, button) {
  button.disabled = true;
  try {
    const next = await readPage(s, s.page + 1);
    if (!(next.items || []).length) { await load(s); return; }   // decisions emptied it meanwhile: the list as it is now
    s.page += 1;
    s.data = { ...next, items: [...s.data.items, ...(next.items || [])] };
    draw(s);
    const rows = s.node.querySelectorAll('tbody tr');
    const first = /** @type {HTMLElement|undefined} */ (rows[s.page * PAGE_SIZE]);
    const target = /** @type {HTMLElement|null} */ (first ? first.querySelector('button, a') : null);
    if (target) target.focus({ preventScroll: true });   // the keyboard goes on from the first new row
  } catch (err) { button.disabled = false; toastError(err); }
}

/** Under the table: how many rows are shown and "Load more" while some are left. @param {SuspectsList} s The list.
 *  @returns {HTMLElement|null} The row, or null when every row is shown. */
function moreRow(s) {
  const d = s.data;
  const shown = d.items.length;
  if (shown >= d.total) return null;
  const button = el('button', { type: 'button', class: 'btn small', id: 'lcs-more', onclick: () => loadMore(s, button) }, t('lcs.more'));
  return el('div', { class: 'lcs-more' }, el('span', { class: 'muted' }, t('lcs.shown', { shown: num(shown), total: num(d.total) })), button);
}

/** After a decision on rows: the list, and the counts of the step, are read again. @param {SuspectsList} s The list. */
function changed(s) {
  load(s);
  if (s.onChange) s.onChange();
}

/**
 * "Accept": the image gets the suggested class in place of its labels.
 * @param {SuspectsList} s The list.
 * @param {*} row The row (id, name, suggested).
 * @returns {Promise<void>}
 */
async function accept(s, row) {
  try {
    const r = await api('POST', `/projects/${s.projectId}/labels/bulk`, { json: { ids: [row.id], label: row.suggested, mode: 'replace' } });
    toast(undoToast(s, t('lcs.accepted', { name: row.name, label: row.suggested }), r && r.undo), 'success', UNDO_MS);
    changed(s);
  } catch (err) { toastError(err); }
}

/**
 * The toast after a label was changed, with "Undo" when the server gave a token (#2305).
 * @param {SuspectsList} s The list.
 * @param {string} text What the toast says.
 * @param {string|null|undefined} token The token of the undo, if the server gave one.
 * @returns {string|HTMLElement} The text alone, or the text with the Undo button.
 */
function undoToast(s, text, token) {
  if (!token) return text;
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo', onclick: () => undo(s, token, button) }, t('bulk.undo'));
  return el('span', { class: 'bulk-toast' }, text, ' ', button);
}

/**
 * Puts the labels back; the image comes back to the list.
 * @param {SuspectsList} s The list.
 * @param {string} token The token of the undo.
 * @param {HTMLButtonElement} button The Undo button, disabled while it works.
 * @returns {Promise<void>}
 */
async function undo(s, token, button) {
  button.disabled = true;
  try {
    const r = await api('POST', `/projects/${s.projectId}/labels/bulk/undo`, { json: { token } });
    closeToast(button);   // its Undo is spent
    toast(tn('bulk.undone', r.restored), 'success', 4000);
    changed(s);
  } catch (err) { button.disabled = false; toastError(err); }
}

/** "Accept all": every row of the list shown (its level and class, all pages) takes its suggestion, with one Undo.
 *  @param {SuspectsList} s The list.
 *  @param {HTMLButtonElement} button The button, disabled while it works.
 *  @returns {Promise<void>} */
async function acceptAll(s, button) {
  button.disabled = true;
  try {
    const r = await api('POST', `/projects/${s.projectId}/curation/mistakenness/accept`, { json: { min_score: s.minScore ?? 0, label: s.label || '' } });
    toast(undoToast(s, tn('lcs.accepted_all', r.changed), r.undo), 'success', UNDO_MS);
    changed(s);
  } catch (err) { button.disabled = false; toastError(err); }
}

/** The button that accepts the confident suggestions of the list shown, for one class per image only; a note when
 *  every suggestion is below the bar. @param {SuspectsList} s The list. */
function acceptAllButton(s) {
  const d = s.data || {};
  if (!d.suggestions || !s.classification()) return null;
  const bar = scoreText(d.accept_confidence ?? 0.5);
  if (!d.acceptable) return el('span', { class: 'muted', id: 'lcs-accept-none' }, t('lcs.accept_none', { bar }));
  const button = el('button', { type: 'button', class: 'btn small', id: 'lcs-accept-all', title: t('lcs.accept_all_help', { bar }), onclick: () => acceptAll(s, button) },
    tn('lcs.accept_all', d.acceptable, { bar }));
  return button;
}

/** The suspicion of a row and, under it, what else put the image under suspicion: confident learning or its objects
 *  (a suspicion under 50% alone would not) or a near-duplicate image with another class (#3633, no score: '—'),
 *  each short with its meaning in its title.
 *  @param {{score: number|null, reasons?: string[], missing?: number, spurious?: number}} row The row.
 *  @returns {HTMLElement} The cell. */
export function scoreCell(row) {
  const other = (row.reasons || []).filter((code) => code !== 'score');
  return el('span', { class: 'lcs-score' }, row.score == null ? '—' : scoreText(row.score), ...other.map((code) => explained(el('span', { class: 'lcs-reason muted' },
    t(`lcs.reason_${code}`, { n: num(code === 'missing' ? row.missing : row.spurious) })), t(`lcs.reason_${code}_help`))));
}

/** The picker of the lowest score shown, each level with its count. @param {SuspectsList} s The list. */
function levelPicker(s) {
  const levels = s.data.levels || [];
  if (!levels.length) return null;
  const select = el('select', {
    id: 'lcs-level', 'aria-label': t('lcs.level_label'),
    onchange: () => { s.minScore = Number(select.value); s.page = 0; load(s); },
  }, ...levels.map((level) => el('option', { value: String(level[0]), selected: level[0] === s.minScore }, levelText(level))));
  return el('label', { class: 'lcs-level' }, el('span', null, t('lcs.level_label')), select);
}

/**
 * "Keep": the label is right; the image leaves the list until the next check, and the toast can undo it.
 * @param {SuspectsList} s The list.
 * @param {*} row The row (id, name).
 * @returns {Promise<void>}
 */
async function keep(s, row) {
  try {
    await setKept(s, row, true);
    const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-keep', onclick: () => undoKeep(s, row, button) }, t('bulk.undo'));
    toast(el('span', { class: 'bulk-toast' }, t('lcs.kept', { name: row.name }), ' ', button), 'success', UNDO_MS);
    changed(s);
  } catch (err) { toastError(err); }
}

/**
 * Keeps the label of a row, or puts the row back on the list.
 * @param {SuspectsList} s The list.
 * @param {{id: string}} row The row.
 * @param {boolean} kept Whether the label is kept.
 * @returns {Promise<any>} The answer of the server.
 */
function setKept(s, row, kept) {
  return api('POST', `/projects/${s.projectId}/curation/mistakenness/keep`, { json: { ids: [row.id], kept } });
}

/**
 * The Undo of a Keep, from its toast.
 * @param {SuspectsList} s The list.
 * @param {{id: string, name: string}} row The row kept.
 * @param {HTMLButtonElement} button The Undo button, disabled while it works.
 * @returns {Promise<void>}
 */
async function undoKeep(s, row, button) {
  button.disabled = true;
  try {
    await setKept(s, row, false);
    closeToast(button);
    changed(s);
  } catch (err) { button.disabled = false; toastError(err); }
}

/**
 * "Back to the list": a kept label is under suspicion again (the way back once the toast is gone).
 * @param {SuspectsList} s The list.
 * @param {{id: string, name: string}} row The row.
 * @returns {Promise<void>}
 */
async function unkeep(s, row) {
  try {
    await setKept(s, row, false);
    toast(t('lcs.unkept', { name: row.name }), 'success', 4000);
    changed(s);
  } catch (err) { toastError(err); }
}

/**
 * Lists the kept labels, or the ones to review again.
 * @param {SuspectsList} s The list.
 * @param {boolean} on Whether the kept labels are listed.
 */
function switchView(s, on) {
  s.showKept = on;
  s.page = 0;
  s.minScore = on ? 0 : null;   // every kept label, without a level to pick
  load(s);
}

/** The toggle of the kept labels, with their number (none: no toggle). @param {SuspectsList} s The list. */
function keptToggle(s) {
  const n = (s.data && s.data.kept) || 0;
  if (!n) return null;
  return el('button', {
    type: 'button', class: 'btn small', id: 'lcs-kept', 'aria-pressed': String(s.showKept),
    title: t('lcs.kept_help'), onclick: () => switchView(s, !s.showKept),
  }, tn('lcs.kept_toggle', n, { n: num(n) }));
}

/**
 * The buttons of a row.
 * @param {SuspectsList} s The list.
 * @param {*} row The row (id, suggested).
 * @returns {HTMLElement} The buttons.
 */
function actions(s, row) {
  const task = s.task();
  const canAccept = !s.showKept && !!row.suggested && s.classification();   // the suggestion replaces the class of the image
  const name = row.name;
  const button = (act, text, label, onclick) => el('button', { type: 'button', class: 'btn small', 'data-act': act, 'aria-label': label, onclick }, text);
  return el('span', { class: 'lcs-actions' },
    canAccept ? button('accept', t('lcs.accept'), t('lcs.accept_name', { name, label: row.suggested }), () => accept(s, row)) : null,
    s.showKept ? button('unkeep', t('lcs.unkeep'), t('lcs.unkeep_name', { name }), () => unkeep(s, row))
      : button('keep', t('lcs.keep'), t('lcs.keep_name', { name }), () => keep(s, row)),
    ANNOTATOR_TYPES.includes(task) ? el('a', { class: 'btn small', 'data-act': 'open', 'aria-label': t('lcs.open_name', { name }), href: annotatorPath(s.projectId, { image: row.id }, false, placeOf(window.location.hash), window.location.search) }, t('lcs.open')) : null);
}

/**
 * The suggested class with the probability the check gives it (#1936), or '—'.
 * @param {{suggested?: string|null, confidence?: number|null}} row The row.
 * @returns {string|HTMLElement} The cell.
 */
export function suggestionCell(row) {
  if (!row.suggested) return '—';
  return row.confidence == null ? row.suggested
    : el('span', null, row.suggested, ' ', explained(el('span', { class: 'muted' }, scoreText(row.confidence)), t('lcs.confidence_help')));
}

/**
 * Under the name of an image of a near-duplicate pair with different classes (#3633): the other image, its name
 * and its classes, so both labels are seen side by side.
 * @param {number} projectId The project.
 * @param {{pair?: string, pair_name?: string, pair_labels?: string[]}} row The row.
 * @returns {HTMLElement|null} The note, or null for a row without a pair.
 */
export function pairNote(projectId, row) {
  if (!row.pair) return null;
  const name = row.pair_name || row.pair;
  return el('span', { class: 'lcs-pair muted' },
    el('img', { src: `/api/projects/${projectId}/images/${row.pair}/thumb`, alt: '', loading: 'lazy', width: '32', height: '32' }),
    el('span', null, t('lcs.pair', { name, labels: labelsText(row.pair_labels || []) })));
}

/**
 * Why a row is under suspicion, in words (#3991): the share the check gives the suggested class and the labeled one,
 * the objects the model and the labels do not agree on, or the near duplicate with another class.
 * @param {{labels?: string[], suggested?: string|null, confidence?: number|null, own?: number|null, score?: number|null,
 *   missing?: number, spurious?: number, reasons?: string[], pair_name?: string}} row The row.
 * @returns {string} The text.
 */
export function reasonText(row) {
  const label = labelsText(row.labels || []);
  if ((row.reasons || []).includes('duplicate')) return t('lcs.why_duplicate', { name: row.pair_name || '' });
  const objects = [
    row.missing ? tn('lcs.why_missing', row.missing, { n: num(row.missing) }) : '',
    row.spurious ? tn('lcs.why_spurious', row.spurious, { n: num(row.spurious) }) : '',
  ].filter(Boolean);
  if (objects.length) return objects.join('; ');
  if (row.suggested && row.confidence != null && row.own != null) {
    return t('lcs.why_shares', { suggested: row.suggested, share: scoreText(row.confidence), label, own: scoreText(row.own) });
  }
  if (row.suggested && row.confidence != null) return t('lcs.why_suggested', { suggested: row.suggested, share: scoreText(row.confidence) });
  if (row.suggested) return t('lcs.why_prefers', { suggested: row.suggested });
  if (row.own != null) return t('lcs.why_own', { label, own: scoreText(row.own) });
  return t('lcs.why_score', { score: scoreText(row.score || 0) });
}

/** The columns of the table. @param {SuspectsList} s The list. */
function columns(s) {
  return [
    { key: 'image', label: t('lcs.image'), cell: (row) => el('span', { class: 'lcs-image' },
      el('img', { src: `/api/projects/${s.projectId}/images/${row.id}/thumb`, alt: '', loading: 'lazy', width: '64', height: '64' }),
      el('span', { class: 'lcs-name' }, el('span', { class: 'lcs-file', title: row.name, translate: 'no' }, row.name), pairNote(s.projectId, row))) },   // one line, cut with … and whole in its tip, as the Continuous Learning (.cur-row-name, #4578)
    { key: 'labels', label: t('lcs.label'), cell: (row) => labelsText(row.labels) },
    { key: 'suggested', label: t('lcs.suggested'), cell: suggestionCell },
    { key: 'reason', label: t('lcs.reason'), cell: (row) => el('span', { class: 'lcs-why' }, reasonText(row)) },
    { key: 'score', label: t('lcs.score'), numeric: true, cell: scoreCell },
    { key: 'actions', label: el('span', { class: 'sr-only' }, t('lcs.actions')), cell: (row) => actions(s, row) },
  ];
}

/** Draws the list. @param {SuspectsList} s The list. */
function draw(s) {
  const d = s.data;
  if (!d || !d.items || (!d.all && !d.kept)) { fill(s.node); s.node.hidden = true; return; }
  s.node.hidden = false;
  const kept = s.showKept;
  const empty = kept ? 'lcs.kept_none' : d.all ? 'lcs.none_of_class' : 'lcs.none';
  fill(s.node,
    el('div', { class: 'lcs-head' },
      el('h4', { id: 'h-lcs' }, kept ? tn('lcs.kept_title', d.all, { n: num(d.all) }) : tn('lcs.title', d.all, { n: num(d.all) })),
      el('span', { class: 'lcs-filters' }, d.all && !kept ? levelPicker(s) : null, d.all ? s.picker.node : null, kept ? null : acceptAllButton(s), keptToggle(s))),
    el('p', { class: 'hint' }, t(kept ? 'lcs.kept_help' : 'lcs.help')),
    d.items.length
      ? dataTable({ columns: columns(s), rows: d.items, rowKey: (row) => row.id, caption: t(kept ? 'lcs.kept_caption' : 'lcs.caption'), className: 'lcs-table', presorted: true })
      : el('p', { class: 'muted', id: 'lcs-empty' }, t(empty)),
    moreRow(s));
}

/**
 * The list of the images under suspicion.
 * @param {{projectId: number, task: () => string, classification: () => boolean, onChange?: () => void}} page The
 *   project, its type (`ctx.project.task`), whether it has one class per image (a suggested class can be accepted)
 *   and what to call after a decision (the counts of the step are read again).
 * @returns {{node: HTMLElement, load: () => Promise<void>}} The list (hidden while there is nothing to review) and how to
 *   read it again (after a check).
 */
export function suspectsList(page) {
  /** @type {SuspectsList} */
  const s = {
    projectId: page.projectId, task: page.task, classification: page.classification, onChange: page.onChange, page: 0, label: null,
    minScore: null, showKept: false, data: null,
    node: el('section', { class: 'lcs', 'aria-labelledby': 'h-lcs', hidden: true }), picker: null,
  };
  s.picker = classPicker({
    id: 'lcs-class', label: t('lcs.class'), classes: () => Object.keys((s.data && s.data.classes) || {}).sort(),
    counts: async () => ((s.data && s.data.classes) || {}), allText: t('lcs.all_classes'),
    onPick: (name) => { s.label = name; s.page = 0; s.minScore = s.showKept ? 0 : null; load(s); },   // a class starts from its own level
  });
  return { node: s.node, load: () => load(s) };
}
