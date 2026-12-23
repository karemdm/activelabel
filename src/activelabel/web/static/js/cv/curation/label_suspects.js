// @ts-check
/* The images the label check put under suspicion (#1742), a page at a time and the highest score first: each with its
 * thumbnail, its labels now, the class the check suggests and its score. A row is fixed in place: "Accept" gives the
 * image the suggested class, "Keep" says its label is right (both take it out of the list), and "Open" shows it in
 * the annotator. The list can keep the images of one class only (the class picker). */
import { ANNOTATOR_TYPES, annotatorPath } from '../annotator/annotator_queue.js';
import { api } from '../../shell/api.js';
import { classPicker } from '../../shell/class_picker.js';
import { dataTable } from '../../shell/data_table.js';
import { el, fill } from '../../shell/dom.js';
import { nf1, num, t, tn } from '../../shell/i18n.js';
import { pager } from '../../shell/pager.js';
import { toast, toastError } from '../../shell/toast.js';

/** Rows per page. */
export const PAGE_SIZE = 50;

/** The score of a row as a percentage ("87.5%"). */
export const scoreText = (score) => `${nf1.format((Number(score) || 0) * 100)}%`;

/** The labels of a row now, joined; a dash for an image without one. */
export const labelsText = (labels) => (labels && labels.length ? [...new Set(labels)].join(', ') : '—');

/** The query of one page of the list. @param {{page: number, label: string|null}} view The page and the class chosen. */
export function pageQuery(view) {
  const q = new URLSearchParams({ offset: String(view.page * PAGE_SIZE), limit: String(PAGE_SIZE) });
  if (view.label) q.set('label', view.label);
  return q.toString();
}

/** @typedef {object} SuspectsList What the list keeps: the page's `projectId`, `task()`, `classification()` and `onChange()`,
 *  its `node`, the class picker, the `page` and the class (`label`) shown, and the server's answer (`data`). */

/** Reads the page shown, and the page before it when a decision emptied the last one. @param {SuspectsList} s The list. */
async function load(s) {
  try {
    s.data = await api('GET', `/projects/${s.projectId}/curation/mistakenness/suspects?${pageQuery(s)}`);
  } catch (err) { toastError(err); return; }
  if (!(s.data.items || []).length && s.page > 0) { s.page -= 1; await load(s); return; }
  draw(s);
}

/** After a decision on rows: the list, and the counts of the step, are read again. @param {SuspectsList} s The list. */
function changed(s) {
  load(s);
  if (s.onChange) s.onChange();
}

/** "Accept": the image gets the suggested class in place of its labels. @param {SuspectsList} s The list. */
async function accept(s, row) {
  try {
    await api('POST', `/projects/${s.projectId}/labels/bulk`, { json: { ids: [row.id], label: row.suggested, mode: 'replace' } });
    toast(t('lcs.accepted', { name: row.name, label: row.suggested }), 'success', 4000);
    changed(s);
  } catch (err) { toastError(err); }
}

/** "Keep": the label is right; the image leaves the list until the next check. @param {SuspectsList} s The list. */
async function keep(s, row) {
  try {
    await api('POST', `/projects/${s.projectId}/curation/mistakenness/keep`, { json: { ids: [row.id] } });
    toast(t('lcs.kept', { name: row.name }), 'success', 4000);
    changed(s);
  } catch (err) { toastError(err); }
}

/** The buttons of a row. @param {SuspectsList} s The list. */
function actions(s, row) {
  const task = s.task();
  const canAccept = !!row.suggested && s.classification();   // the suggestion replaces the class of the image
  return el('span', { class: 'lcs-actions' },
    canAccept ? el('button', { type: 'button', class: 'btn small primary', 'data-act': 'accept', onclick: () => accept(s, row) }, t('lcs.accept')) : null,
    el('button', { type: 'button', class: 'btn small', 'data-act': 'keep', onclick: () => keep(s, row) }, t('lcs.keep')),
    ANNOTATOR_TYPES.includes(task) ? el('a', { class: 'btn small', 'data-act': 'open', href: annotatorPath(s.projectId, { image: row.id }) }, t('lcs.open')) : null);
}

/** The suggested class with the probability the check gives it (#1936), or '—'. */
export function suggestionCell(row) {
  if (!row.suggested) return '—';
  return row.confidence == null ? row.suggested
    : el('span', null, row.suggested, el('span', { class: 'muted', title: t('lcs.confidence_help') }, ` · ${scoreText(row.confidence)}`));
}

/** The columns of the table. @param {SuspectsList} s The list. */
function columns(s) {
  return [
    { key: 'image', label: t('lcs.image'), cell: (row) => el('span', { class: 'lcs-image' },
      el('img', { src: `/api/projects/${s.projectId}/images/${row.id}/thumb`, alt: '', loading: 'lazy', width: '64', height: '64' }),
      el('span', { class: 'lcs-name', title: row.name }, row.name)) },
    { key: 'labels', label: t('lcs.label'), cell: (row) => labelsText(row.labels) },
    { key: 'suggested', label: t('lcs.suggested'), cell: suggestionCell },
    { key: 'score', label: t('lcs.score'), numeric: true, cell: (row) => scoreText(row.score) },
    { key: 'actions', label: el('span', { class: 'sr-only' }, t('lcs.actions')), cell: (row) => actions(s, row) },
  ];
}

/** Draws the list. @param {SuspectsList} s The list. */
function draw(s) {
  const d = s.data;
  if (!d || !d.all || !d.items) { fill(s.node); s.node.hidden = true; return; }
  s.node.hidden = false;
  const go = (page) => { s.page = page; load(s); };
  fill(s.node,
    el('div', { class: 'lcs-head' },
      el('h4', { id: 'h-lcs' }, tn('lcs.title', d.all, { n: num(d.all) })),
      s.picker.node),
    el('p', { class: 'hint' }, t('lcs.help')),
    d.items.length
      ? dataTable({ columns: columns(s), rows: d.items, rowKey: (row) => row.id, caption: t('lcs.caption'), className: 'lcs-table', presorted: true })
      : el('p', { class: 'muted', id: 'lcs-empty' }, t('lcs.none_of_class')),
    pager({ page: s.page, size: PAGE_SIZE, total: d.total, onGo: go, id: 'lcs-pager' }));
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
    projectId: page.projectId, task: page.task, classification: page.classification, onChange: page.onChange, page: 0, label: null, data: null,
    node: el('section', { class: 'lcs', 'aria-labelledby': 'h-lcs', hidden: true }), picker: null,
  };
  s.picker = classPicker({
    id: 'lcs-class', label: t('lcs.class'), classes: () => Object.keys((s.data && s.data.classes) || {}).sort(),
    counts: async () => ((s.data && s.data.classes) || {}), allText: t('lcs.all_classes'),
    onPick: (name) => { s.label = name; s.page = 0; load(s); },
  });
  return { node: s.node, load: () => load(s) };
}
