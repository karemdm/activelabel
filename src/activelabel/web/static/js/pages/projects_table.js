// @ts-check
/* The List mode of the Projects page (#1383), as in Continuous Learning (#4062; CL `components/project-card.js`
 * projectRow and `css/projects.css`): one row of one height per project with the name (its #id under it in mono, then
 * the description), the type, the classes as small swatches with their number, the images, the annotated ones as
 * "14 of 20 (70%)", the progress (the steps as a mini bar, the next one and the current model, #4186), the last update
 * and the ⋯ menu. The sort is made by the heads of the table. */
import { taskBadge } from '../cv/common/names.js';
import { segModeOf } from '../cv/common/seg_mode.js';
import { PROGRESS_STEPS } from '../cv/project/stepper.js';
import { classColour } from '../cv/common/class_colors.js';
import { dataTable } from '../shell/data_table.js';
import { el } from '../shell/dom.js';
import { explained, fullName } from '../shell/explained.js';
import { fmtDate, fmtMomentFull, fmtTime, num, t, tn } from '../shell/i18n.js';
import { projectMenu } from './project_actions.js';
import { can } from '../shell/capabilities.js';

/** How many class swatches the cell draws (as CL `MAX_SWATCHES`); the number beside them is the total. */
const DOTS_SHOWN = 6;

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

/**
 * The color square of a class: the color it was given, else by its place in the project (dashed from the 13th class on).
 * @param {Record<string, any>} p The project.
 * @param {string} name The name of the class.
 * @returns {HTMLElement} The square.
 */
function classSquare(p, name) {
  const { color, dashed } = classColour(p, name);
  return el('span', { class: `picker-chip${dashed ? ' is-dashed' : ''}`, style: `--c:${color}`, 'aria-hidden': 'true' });
}

/**
 * The classes of a row: up to DOTS_SHOWN color dots (each with its name as the tooltip) and the total in a pill whose
 * tooltip lists every name. A regression project has targets, not classes: its cell says how many ("2 targets", the
 * names as the tooltip, like the card), and a project with neither has a dash.
 * @param {{task: string, classes?: string[], class_count?: number, class_colors?: Record<string, string>}} p The project.
 * @returns {HTMLElement|string} The cell.
 */
export function classesCell(p) {
  const names = p.classes || [];
  const total = p.class_count ?? names.length;   // the list gives the first classes and how many there are
  if (!total) return '—';
  if (can(p, 'numeric_targets')) return explained(el('span', { class: 'pt-targets' }, tn('ps.targets_heading', total)), names.join(', '), false);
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
 * What the row says beside the bar: the step to go on with, or "Pending: Curation" when a later step is done already
 * (a trained project does not start again at Curation), or that all are done.
 * @param {Array<{step: string, state: string}>} steps The steps, as `projectSteps` gives them.
 * @param {string} next The next step ('' when all are done).
 * @returns {string} The text.
 */
function nextText(steps, next) {
  if (!next) return t('projects.all_done');
  return laterDone(steps, next) ? t('projects.pending', { step: t(`step.${next}`) }) : t(`step.${next}`);
}

/**
 * Whether a step after the next one is done already (the next step is then pending, not next).
 * @param {Array<{step: string, state: string}>} steps The steps, as `projectSteps` gives them.
 * @param {string} next The next step.
 * @returns {boolean} True when a later step is done.
 */
function laterDone(steps, next) {
  return steps.slice(steps.findIndex((s) => s.step === next) + 1).some((s) => s.state === 'done');
}

/**
 * The model of a row on one short line: "#3 · 0,81" (the number and the value; the metric name is in the tooltip).
 * @param {string} line The line `modelLine` gives, like "#3 · mAP50 0.812" or "#3"; '' without a model.
 * @returns {string} The short line, or '' without a model.
 */
export function modelShort(line) {
  const [num0, metric] = line.split(' · ');
  const words = (metric || '').split(' ');
  return words.length > 1 ? `${num0} · ${words[words.length - 1]}` : line;
}

/**
 * The Progress cell, on one line: the steps as a mini bar of one segment each, the next step (or "Pending: X") and the
 * current model ("#3 · 0,81"). The tooltip says where each step stands and gives the model with its metric.
 * @param {Array<{step: string, state: string}>} steps The steps, as `projectSteps` gives them.
 * @param {string} next The next step ('' when all are done).
 * @param {string} model The line `modelLine` gives; '' without a model.
 * @returns {HTMLElement} The cell's content.
 */
export function progressCell(steps, next, model) {
  const done = steps.filter((s) => s.state === 'done').length;
  const states = steps.map((s) => `${t(`step.${s.step}`)}: ${t(`projects.step_${s.state}`)}`);
  const text = nextText(steps, next);
  const title = [`${t('projects.steps_done', { n: num(done), total: num(steps.length) })}: ${text}`, ...states, ...(model ? [`${t('projects.col_model')}: ${model}`] : [])].join('\n');
  return el('span', { class: 'pt-progress', title, role: 'img', 'aria-label': title.replace(/\n/g, ' · ') },
    el('span', { class: 'pt-bar', style: `--n:${PROGRESS_STEPS.length}` }, ...steps.map((s) => el('span', { class: `is-${s.state}` }))),
    el('span', { class: 'pt-next' }, text),
    model ? el('span', { class: 'pt-model' }, modelShort(model)) : null);
}

/**
 * The line of a phone row: the images, the share annotated and the next step, with the word of the wide table:
 * "Pending: Curation" when a later step is done already, "Next: Curation" otherwise (#4045).
 * @param {object} p The project.
 * @param {string} next The next step ('' when all are done).
 * @param {Array<{step: string, state: string}>} [steps] The steps, as `projectSteps` gives them.
 * @returns {string} For example "1.240 images · 65% annotated · Next: Annotations".
 */
export function summaryLine(p, next, steps = []) {
  const c = p.counts || {};
  const step = !next ? t('projects.all_done')
    : t(laterDone(steps, next) ? 'projects.pending' : 'projects.next', { step: t(`step.${next}`) });
  return tn('projects.row_summary', c.active || 0, { pct: num(annotatedOf(p).pct), step });
}

/**
 * The Annotated cell: "14 of 20 (70%)" on one line (the head says what it counts), a dash without images.
 * @param {object} p The project, as GET /projects gives it.
 * @returns {string} The text.
 */
export function annotatedCell(p) {
  const total = (p.counts || {}).active || 0;
  if (!total) return '—';
  const { n, pct } = annotatedOf(p);
  return t('projects.annotated_of', { n: num(n), total: num(total), pct: num(pct) });
}

/**
 * The name cell: the link to the project, its "#id" under it, the description and, on a phone, the summary line.
 * @param {Record<string, any>} p The project.
 * @param {string} next The next step ('' when all are done).
 * @param {Array<{step: string, state: string}>} steps The steps, as `projectSteps` gives them.
 * @returns {HTMLElement} The cell.
 */
function nameCell(p, next, steps) {
  return el('span', { class: 'pt-name' },
    fullName(el('a', { class: 'pt-link', translate: 'no', href: `/projects/${p.id}`, title: p.description ? `${p.name}\n${p.description}` : p.name }, p.name), p.name),
    el('span', { class: 'pt-id' }, `#${p.id}`),
    p.description ? el('span', { class: 'pt-desc', translate: 'no' }, p.description) : null,
    el('span', { class: 'pt-sub' }, summaryLine(p, next, steps)));
}

/**
 * The table of the projects.
 * @param {object} o
 * @param {object[]} o.projects The rows, as GET /projects gives them (one page, already in the order of `sort`).
 * @param {{key: string, dir: 'ascending'|'descending'}} o.sort The sorted column.
 * @param {(sort: {key: string, dir: 'ascending'|'descending'}) => void} o.onSort Called when a head is clicked.
 * @param {(p: object) => {steps: Array<{step: string, state: string}>, next: string, model: string}} o.detailsOf The
 *   steps, the next one and the current model of a project, from what the list says of it.
 * @param {{onChange: (p: object) => void, onDelete: (p: object) => void}} o.actions What the menu of a row does after a
 *   rename or a description, and when Delete is chosen.
 * @returns {HTMLElement} The table in its scrolling box.
 */
export function projectsTable({ projects, sort, onSort, detailsOf, actions }) {
  /** @type {import('../shell/data_table.js').Column[]} */
  const columns = [
    { key: 'name', label: t('projects.col_name'), value: (p) => p.name, cell: (p) => nameCell(p, detailsOf(p).next, detailsOf(p).steps) },
    { key: 'type', label: t('projects.col_type'), cell: (p) => taskBadge(p.task, segModeOf(p)) },
    { key: 'classes', label: t('projects.col_classes'), cell: classesCell },
    { key: 'images', label: t('projects.col_images'), numeric: true, value: (p) => (p.counts || {}).active || 0, cell: (p) => num((p.counts || {}).active || 0) },
    { key: 'annotated', label: t('projects.col_annotated'), numeric: true, value: (p) => annotatedOf(p).n, cell: annotatedCell },
    { key: 'progress', label: t('projects.col_progress'), cell: (p) => progressCell(detailsOf(p).steps, detailsOf(p).next, detailsOf(p).model), secondary: true },
    { key: 'updated', label: t('projects.col_updated'), value: (p) => String(p.updated || p.created || ''), cell: (p) => updatedCell(p) },
    { key: 'menu', label: el('span', { class: 'sr-only' }, t('projects.col_actions')), cell: (p) => projectMenu(p, 'pt-menu', actions) },
  ];
  return dataTable({
    columns, rows: projects, sort, onSort, rowKey: (p) => String(p.id), caption: t('projects.title'), className: 'pt-table', presorted: true,
  });
}

/**
 * The date of the last update: the date and the time (the time hides on a narrow screen), the exact moment on hover.
 * @param {Record<string, any>} p The project.
 * @returns {HTMLElement} The cell.
 */
function updatedCell(p) {
  const { date, time, full } = updatedParts(p.updated || p.created);
  return explained(el('span', { class: 'pt-updated' }, date, time ? el('span', { class: 'pt-time' }, `, ${time}`) : null), full, false);
}
