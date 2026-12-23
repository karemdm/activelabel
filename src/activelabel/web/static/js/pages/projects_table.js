// @ts-check
/* The List mode of the Projects page (#1383): one row of 44 px per project, as a table with the name, the type,
 * the classes as colour chips, the numbers, the current model, the steps as a mini bar and the last update. The
 * rows come from GET /projects; the model and the steps 4-6 are read later (projects.js) and drawn into the cells
 * that `fillDetails` gives back. The sort is made by the heads of the table. */
import { taskBadge } from '../cv/common/names.js';
import { segModeOf } from '../cv/common/seg_mode.js';
import { classColour } from '../cv/common/class_colors.js';
import { PROGRESS_STEPS } from '../cv/project/stepper.js';
import { dataTable } from '../shell/data_table.js';
import { el } from '../shell/dom.js';
import { fmtDate, fmtMomentFull, fmtTime, num, t, tn } from '../shell/i18n.js';
import { projectMenu } from './project_actions.js';
import { can } from '../shell/capabilities.js';

/** How many colour dots the class cell draws; the pill beside them has the total. */
export const DOTS_SHOWN = 8;

/**
 * How many images of the project are annotated, and the share of its images.
 * @param {object} p The project, as GET /projects gives it.
 * @returns {{n: number, pct: number}} The count, and the percent (0 without images).
 */
export function annotatedOf(p) {
  const c = p.counts || {};
  const total = c.active || 0;
  const n = c.annotated || 0;
  return { n, pct: total ? Math.round((100 * n) / total) : 0 };
}

/** The colour square of a class: the colour it was given, else by its place in the project (dashed from the 13th class on). */
function classSquare(p, name) {
  const { color, dashed } = classColour(p, name);
  return el('span', { class: `picker-chip${dashed ? ' is-dashed' : ''}`, style: `--c:${color}`, 'aria-hidden': 'true' });
}

/**
 * The classes of a row: up to DOTS_SHOWN colour dots (each with its name as the tooltip) and the total in a pill whose
 * tooltip lists every name. A regression project has targets, not classes, so its cell is a dash.
 * @param {{task: string, classes?: string[], class_count?: number, class_colors?: Record<string, string>}} p The project.
 * @returns {HTMLElement|string} The cell.
 */
export function classesCell(p) {
  const names = p.classes || [];
  const total = p.class_count ?? names.length;   // the list gives the first classes and how many there are
  if (can(p, 'numeric_targets') || !total) return '—';
  const dots = names.slice(0, DOTS_SHOWN).map((name) => {
    const dot = classSquare(p, name);
    dot.setAttribute('title', name);
    return dot;
  });
  return el('span', { class: 'pt-classes' },
    el('span', { class: 'pt-dots' }, ...dots),
    el('span', { class: 'sr-only' }, total > names.length ? `${names.join(', ')}…` : names.join(', ')),   // touch and keyboard cannot reach a tooltip
    el('span', { class: 'pt-total', title: total > names.length ? `${names.join(', ')}…` : names.join(', ') }, num(total)));
}

/**
 * The current model of a row: "#3 · mAP50 0.81" (the same line as the card), a grey bar while it is read and a dash
 * without a model.
 * @param {string|null} line The line `modelLine` gives, like "#3 · mAP50 0.812" or "#3"; null while it is read.
 * @returns {HTMLElement} The cell's content.
 */
export function modelCell(line) {
  if (line === null) return el('span', { class: 'pt-model skeleton', 'aria-hidden': 'true' });
  return el('span', { class: 'pt-model' }, line || '—');
}

/**
 * A moment as the Updated column writes it: the date (as `fmtDate` writes it) and the time, apart because the time hides
 * on a narrow screen.
 * @param {string} iso The moment as the server writes it.
 * @returns {{date: string, time: string, full: string}} The date, the time and the exact moment with seconds for the
 *   tooltip (all empty when the moment cannot be read).
 */
export function updatedParts(iso) {
  return { date: fmtDate(iso), time: fmtTime(iso), full: fmtMomentFull(iso) };
}

/**
 * What the row says under the bar: the step to go on with, or "Pending: Curation" when a later step is done already
 * (a trained project does not start again at Curation), or that all are done.
 * @param {Array<{step: string, state: string}>} steps The steps, as `projectSteps` gives them.
 * @param {string} next The next step ('' when all are done).
 * @returns {string} The text.
 */
function nextText(steps, next) {
  if (!next) return t('projects.all_done');
  const later = steps.slice(steps.findIndex((s) => s.step === next) + 1).some((s) => s.state === 'done');
  return later ? t('projects.pending', { step: t(`step.${next}`) }) : t(`step.${next}`);
}

/**
 * The steps as a mini bar of one segment each and the name of the next one; the tooltip says where each stands.
 * @param {Array<{step: string, state: string}>} steps The steps, as `projectSteps` gives them.
 * @param {string} next The next step ('' when all are done).
 * @returns {HTMLElement} The cell's content.
 */
export function stepsCell(steps, next) {
  const done = steps.filter((s) => s.state === 'done').length;
  const states = steps.map((s) => `${t(`step.${s.step}`)}: ${t(`projects.step_${s.state}`)}`).join('\n');
  const name = `${t('projects.steps_done', { n: num(done), total: num(steps.length) })}: ${states.replace(/\n/g, ' · ')}`;
  return el('span', { class: 'pt-step pt-steps', title: states, role: 'img', 'aria-label': name },
    el('span', { class: 'pt-bar', style: `--n:${PROGRESS_STEPS.length}` }, ...steps.map((s) => el('span', { class: `is-${s.state}`, title: t(`step.${s.step}`) }))),
    el('span', { class: 'pt-next' }, nextText(steps, next)));
}

/**
 * The line of a phone row: the images, the share annotated and the next step.
 * @param {object} p The project.
 * @param {string} next The next step ('' when all are done).
 * @returns {string} For example "1.240 images · 65% annotated · Next: Annotations".
 */
export function summaryLine(p, next) {
  const c = p.counts || {};
  return tn('projects.row_summary', c.active || 0, { pct: num(annotatedOf(p).pct), step: next ? t(`step.${next}`) : t('projects.all_done') });
}

/** The name cell: the link to the project, its "#id" and, on a phone, the summary line. */
function nameCell(p, next) {
  return el('span', { class: 'pt-name' },
    el('a', { class: 'pt-link', translate: 'no', href: `/projects/${p.id}`, title: p.description ? `${p.name}\n${p.description}` : p.name }, p.name),
    el('span', { class: 'pt-id' }, `#${p.id}`),
    el('span', { class: 'pt-sub' }, summaryLine(p, next)));
}

/**
 * The table of the projects.
 * @param {object} o
 * @param {object[]} o.projects The rows, as GET /projects gives them (one page, already in the order of `sort`).
 * @param {{key: string, dir: 'ascending'|'descending'}} o.sort The sorted column.
 * @param {(sort: {key: string, dir: 'ascending'|'descending'}) => void} o.onSort Called when a head is clicked.
 * @param {(p: object) => {steps: Array<{step: string, state: string}>, next: string, model: string}} o.detailsOf What is
 *   known of a project's model and steps (the steps from the list alone before the details are read).
 * @param {{onChange: (p: object) => void, onDelete: (p: object) => void}} o.actions What the menu of a row does after a
 *   rename or a description, and when Delete is chosen.
 * @returns {HTMLElement} The table in its scrolling box.
 */
export function projectsTable({ projects, sort, onSort, detailsOf, actions }) {
  /** @type {import('../shell/data_table.js').Column[]} */
  const columns = [
    { key: 'name', label: t('projects.col_name'), value: (p) => p.name, cell: (p) => nameCell(p, detailsOf(p).next) },
    { key: 'type', label: t('projects.col_type'), cell: (p) => taskBadge(p.task, segModeOf(p)) },
    { key: 'classes', label: t('projects.col_classes'), cell: classesCell },
    { key: 'images', label: t('projects.col_images'), numeric: true, value: (p) => (p.counts || {}).active || 0, cell: (p) => num((p.counts || {}).active || 0) },
    { key: 'annotated', label: t('projects.col_annotated'), numeric: true, value: (p) => annotatedOf(p).n, cell: (p) => `${num(annotatedOf(p).n)} · ${num(annotatedOf(p).pct)}%` },
    { key: 'model', label: t('projects.col_model'), cell: (p) => modelCell(detailsOf(p).model), secondary: true },
    { key: 'step', label: t('projects.col_step'), cell: (p) => stepsCell(detailsOf(p).steps, detailsOf(p).next), secondary: true },
    { key: 'updated', label: t('projects.col_updated'), value: (p) => String(p.updated || p.created || ''), cell: (p) => updatedCell(p) },
    { key: 'menu', label: el('span', { class: 'sr-only' }, t('projects.col_actions')), cell: (p) => projectMenu(p, 'pt-menu', actions) },
  ];
  return dataTable({
    columns, rows: projects, sort, onSort, rowKey: (p) => String(p.id), caption: t('projects.title'), className: 'pt-table', presorted: true,
  });
}

/** The date of the last update: the date and the time (the time hides on a narrow screen), the exact moment on hover. */
function updatedCell(p) {
  const { date, time, full } = updatedParts(p.updated || p.created);
  return el('span', { class: 'pt-updated', title: full || null }, date, time ? el('span', { class: 'pt-time' }, `, ${time}`) : null);
}

/**
 * Draws what was read of a project's model and steps into its row, without drawing the table again.
 * @param {ParentNode} table The table (or its box).
 * @param {object} p The project.
 * @param {{steps: Array<{step: string, state: string}>, next: string, model: string}} d What is known of it.
 */
export function refreshRow(table, p, d) {
  const row = table.querySelector(`tr[data-key="${p.id}"]`);
  if (!row) return;
  const model = row.querySelector('.pt-model');
  if (model) model.replaceWith(modelCell(d.model));
  const steps = row.querySelector('.pt-steps');
  if (steps) steps.replaceWith(stepsCell(d.steps, d.next));
  const sub = row.querySelector('.pt-sub');
  if (sub) sub.textContent = summaryLine(p, d.next);
}
