// @ts-check
/* The List mode of the Projects page (#1383): one row of 44 px per project, as a table with the name, the type,
 * the classes as colour chips, the numbers, the current model, the steps as a mini bar and the last update. The
 * rows come from GET /projects; the model and the steps 4-6 are read later (projects.js) and drawn into the cells
 * that `fillDetails` gives back. The sort is made by the heads of the table. */
import { taskBadge } from '../cv/names.js';
import { segModeOf } from '../cv/seg_mode.js';
import { classColor } from '../cv/class_picker.js';
import { PROGRESS_STEPS } from '../cv/stepper.js';
import { dataTable } from '../shell/data_table.js';
import { menuButton } from '../shell/dialogs.js';
import { el } from '../shell/dom.js';
import { LOCALE, num, t, tn } from '../shell/i18n.js';

/** How many class chips a row shows by name; the rest are counted in a "+N" pill. */
export const CHIPS_SHOWN = 3;
/** How many squares the compact (medium width) class cell draws. */
export const SQUARES_SHOWN = 6;

/**
 * A moment as a table writes it: "13/12 14:05" (the year only when it is not the current one).
 * @param {string} iso The moment as the server writes it.
 * @param {Date} [now] The moment now.
 * @returns {{date: string, time: string, full: string}} The date, the time and the full text for the tooltip
 *   (all empty when the moment cannot be read).
 */
export function tableDate(iso, now = new Date()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: '', time: '', full: '' };
  const day = { day: '2-digit', month: '2-digit', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) };
  return {
    date: d.toLocaleDateString(LOCALE, /** @type {Intl.DateTimeFormatOptions} */ (day)),
    time: d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', hour12: false }),
    full: d.toLocaleString(LOCALE, { dateStyle: 'full', timeStyle: 'short' }),
  };
}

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

/** The colour square of a class, by its place in the project (dashed from the 13th class on). */
function classSquare(index) {
  const { color, dashed } = classColor(index);
  return el('span', { class: `picker-chip${dashed ? ' is-dashed' : ''}`, style: `--c:${color}`, 'aria-hidden': 'true' });
}

/**
 * The classes of a row: up to CHIPS_SHOWN chips with their name and a "+N" pill (its tooltip has every name); on a
 * medium screen the same cell shows SQUARES_SHOWN squares and the total. A regression project has targets, not
 * classes, so its cell is a dash.
 * @param {{task: string, classes?: string[]}} p The project.
 * @returns {HTMLElement|string} The cell.
 */
export function classesCell(p) {
  const names = p.classes || [];
  if (p.task === 'regression' || !names.length) return '—';
  const rest = names.length - CHIPS_SHOWN;
  const chips = names.slice(0, CHIPS_SHOWN).map((name, i) =>
    el('span', { class: 'pt-chip', title: name }, classSquare(i), el('span', { class: 'pt-chip-name' }, name)));
  return el('span', { class: 'pt-classes', title: names.join(', ') },
    el('span', { class: 'pt-chips-full' }, ...chips, rest > 0 ? el('span', { class: 'pt-more' }, `+${num(rest)}`) : null),
    el('span', { class: 'pt-chips-compact' }, ...names.slice(0, SQUARES_SHOWN).map((_, i) => classSquare(i)), el('span', { class: 'pt-total' }, num(names.length))));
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
  return el('span', { class: 'pt-step pt-steps', title: states, role: 'img', 'aria-label': t('projects.steps_done', { n: num(done), total: num(steps.length) }) },
    el('span', { class: 'pt-bar', style: `--n:${PROGRESS_STEPS.length}` }, ...steps.map((s) => el('span', { class: `is-${s.state}`, title: t(`step.${s.step}`) }))),
    el('span', { class: 'pt-next' }, next ? t(`step.${next}`) : t('projects.all_done')));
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
    el('a', { class: 'pt-link', href: `/projects/${p.id}`, title: p.description || null }, p.name),
    el('span', { class: 'pt-id' }, `#${p.id}`),
    el('span', { class: 'pt-sub' }, summaryLine(p, next)));
}

/**
 * The menu of a row: open, its settings and delete (after a separator).
 * @param {object} p The project.
 * @param {(p: object) => void} onDelete Called when Delete is chosen.
 * @returns {HTMLElement} The menu button.
 */
function rowMenu(p, onDelete) {
  const href = `/projects/${p.id}`;
  return menuButton('more', t('projects.actions', { name: p.name }), () => [
    { label: t('projects.open'), href },
    { label: t('projects.settings'), href: `${href}#overview` },
    { separator: true },
    { label: t('projects.delete'), onclick: () => onDelete(p) },
  ], 'pt-menu');
}

/**
 * The table of the projects.
 * @param {object} o
 * @param {object[]} o.projects The rows, as GET /projects gives them.
 * @param {{key: string, dir: 'ascending'|'descending'}} o.sort The sorted column.
 * @param {(sort: {key: string, dir: 'ascending'|'descending'}) => void} o.onSort Called when a head is clicked.
 * @param {(p: object) => {steps: Array<{step: string, state: string}>, next: string, model: string}} o.detailsOf What is
 *   known of a project's model and steps (the steps from the list alone before the details are read).
 * @param {(p: object) => void} o.onDelete Called when Delete is chosen in the menu of a row.
 * @returns {HTMLElement} The table in its scrolling box.
 */
export function projectsTable({ projects, sort, onSort, detailsOf, onDelete }) {
  /** @type {import('../shell/data_table.js').Column[]} */
  const columns = [
    { key: 'name', label: t('projects.col_name'), value: (p) => p.name, cell: (p) => nameCell(p, detailsOf(p).next) },
    { key: 'type', label: t('projects.col_type'), cell: (p) => taskBadge(p.task, segModeOf(p)) },
    { key: 'classes', label: t('projects.col_classes'), cell: classesCell },
    { key: 'images', label: t('projects.col_images'), numeric: true, value: (p) => (p.counts || {}).active || 0, cell: (p) => num((p.counts || {}).active || 0) },
    { key: 'annotated', label: t('projects.col_annotated'), numeric: true, value: (p) => annotatedOf(p).n, cell: (p) => `${num(annotatedOf(p).n)} · ${num(annotatedOf(p).pct)}%` },
    { key: 'model', label: t('projects.col_model'), cell: (p) => el('span', { class: 'pt-model' }, detailsOf(p).model || '—'), secondary: true },
    { key: 'step', label: t('projects.col_step'), cell: (p) => stepsCell(detailsOf(p).steps, detailsOf(p).next), secondary: true },
    { key: 'updated', label: t('projects.col_updated'), value: (p) => String(p.updated || p.created || ''), cell: (p) => updatedCell(p) },
    { key: 'menu', label: el('span', { class: 'sr-only' }, t('projects.col_actions')), cell: (p) => rowMenu(p, onDelete) },
  ];
  return dataTable({
    columns, rows: projects, sort, onSort, rowKey: (p) => String(p.id), caption: t('projects.title'), className: 'pt-table',
  });
}

/** The date of the last update: the date and the time (the time hides on a medium screen), the full text on hover. */
function updatedCell(p) {
  const { date, time, full } = tableDate(p.updated || p.created);
  return el('span', { class: 'pt-updated', title: full || null }, date, time ? el('span', { class: 'pt-time' }, ` ${time}`) : null);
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
  if (model) model.textContent = d.model || '—';
  const steps = row.querySelector('.pt-steps');
  if (steps) steps.replaceWith(stepsCell(d.steps, d.next));
  const sub = row.querySelector('.pt-sub');
  if (sub) sub.textContent = summaryLine(p, d.next);
}
