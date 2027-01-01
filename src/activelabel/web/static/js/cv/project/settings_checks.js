// @ts-check
/* The Geometry issues section of the project settings (#4079, as the section of Continuous Learning,
 * components/check-settings.js): the thresholds of the geometry checks the annotator's strip and the chip Geometry
 * issues of the queue use, each with its default written under it, and Back to the defaults. A detection project
 * sets the very small share and the overlap of duplicates, a segmentation project the very small share and the
 * tiny loose pieces of a polygon. They only say what the checks show: a label never changes. The page's one Save
 * sends them as `geometry_limits` (PATCH /projects/{id}), only those that differ from the defaults are kept. */
import { editorSection } from './settings_editors.js';
import { LIMITS, projectLimits } from '../annotator/shapes/geometry_checks.js';
import { el } from '../../shell/dom.js';
import { nfExact, t } from '../../shell/i18n.js';

/**
 * @typedef {{key: string, limit: 'minArea'|'duplicateIou'|'islandPixels'|'islandCount', scale: number, min: number,
 *   max: number, step: string, whole: boolean, tasks: string[]}} CheckField A threshold: the key of the API, the key
 *   of the annotator's limits, how the field shows it (`scale`: the area is a percent of the image), its range and
 *   step in the field, whether it is a whole number, and the types it is read on.
 */

/** The fields, in order, as in Continuous Learning. @type {CheckField[]} */
export const FIELDS = [
  { key: 'min_area', limit: 'minArea', scale: 100, min: 0, max: 100, step: '0.01', whole: false, tasks: ['detection', 'segmentation'] },
  { key: 'duplicate_iou', limit: 'duplicateIou', scale: 1, min: 0, max: 1, step: '0.01', whole: false, tasks: ['detection'] },
  { key: 'island_pixels', limit: 'islandPixels', scale: 1, min: 1, max: 100000000, step: '1', whole: true, tasks: ['segmentation'] },
  { key: 'island_count', limit: 'islandCount', scale: 1, min: 1, max: 100000, step: '1', whole: true, tasks: ['segmentation'] },
];

/** The types of project the checks read. */
export const CHECK_TASKS = ['detection', 'segmentation'];

/**
 * Writes a threshold as its field shows it (the area as a percent, without float noise).
 * @param {CheckField} field The field.
 * @param {number} value The value of the API.
 * @returns {string} The text of the field.
 */
export const shownValue = (field, value) => String(Number((value * field.scale).toPrecision(6)));

/**
 * Reads the value of a field for the API.
 * @param {CheckField} field The field.
 * @param {string} text What the field holds.
 * @returns {number|null} The value of the API, or null when it is empty, not a number, out of range or not whole.
 */
export function readValue(field, text) {
  const trimmed = String(text).trim();
  const value = Number(trimmed.replace(',', '.'));
  if (trimmed === '' || !Number.isFinite(value) || value < field.min || value > field.max) return null;
  if (field.whole && !Number.isInteger(value)) return null;
  return value / field.scale;
}

/**
 * Builds one field: its label, the number box, the default under it and the line of what is wrong.
 * @param {CheckField} field The field.
 * @param {number} value The value kept.
 * @returns {{field: CheckField, input: HTMLInputElement, wrong: HTMLElement, element: HTMLElement}} The parts.
 */
function buildField(field, value) {
  const id = `ps-check-${field.key}`;
  const input = /** @type {HTMLInputElement} */ (el('input', { class: 'input ps-check-input', id, type: 'number', inputmode: field.whole ? 'numeric' : 'decimal', min: String(field.min), max: String(field.max), step: field.step, value: shownValue(field, value), 'aria-describedby': `${id}-hint` }));
  const hint = el('p', { class: 'hint', id: `${id}-hint` }, t(`ps.checks_${field.key}_default`, { value: nfExact.format(Number(shownValue(field, LIMITS[field.limit]))) }));
  const wrong = el('p', { class: 'field-error', hidden: true });
  input.addEventListener('input', () => {
    const bad = readValue(field, input.value) === null;
    input.toggleAttribute('aria-invalid', bad);
    wrong.hidden = !bad;
    wrong.textContent = bad ? t('ps.checks_wrong', { min: nfExact.format(field.min), max: nfExact.format(field.max) }) : '';
  });
  return { field, input, wrong, element: el('div', { class: 'field ps-check-field' }, el('label', { for: id }, t(`ps.checks_${field.key}`)), input, hint, wrong) };
}

/**
 * The editor of the thresholds of a project: the fields of its type and Back to the defaults.
 * @param {{task: string, geometry_limits?: Record<string, number>}} project The project as saved.
 * @returns {{node: HTMLElement, get: () => {geometry_limits: Record<string, number|null>}}} The editor; `get` gives
 *   what the API takes (a field that is wrong is sent as null, which the server refuses).
 */
export function checksEditor(project) {
  const limits = projectLimits(project);
  const rows = FIELDS.filter((f) => f.tasks.includes(project.task)).map((f) => buildField(f, limits[f.limit]));
  const reset = el('button', { type: 'button', class: 'btn', onclick: () => {
    for (const row of rows) {
      row.input.value = shownValue(row.field, LIMITS[row.field.limit]);
      row.input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  } }, t('ps.checks_reset'));
  const node = el('div', { class: 'ps-checks' }, el('p', { class: 'muted' }, t('ps.checks_intro')), el('div', { class: 'ps-check-grid' }, ...rows.map((r) => r.element)), el('div', { class: 'ps-check-actions' }, reset));
  const get = () => {
    const kept = { ...(project.geometry_limits ?? {}) };   // a threshold of the other type keeps what was saved
    for (const row of rows) kept[row.field.key] = readValue(row.field, row.input.value);
    return { geometry_limits: kept };
  };
  return { node, get };
}

/**
 * The Geometry issues section, for a detection or segmentation project.
 * @param {any} page The page object (`ctx`, `refreshProject`, `projectId`).
 * @param {string} id The id of the section.
 * @returns {ReturnType<typeof editorSection>} The section.
 */
export function checksSection(page, id) {
  return editorSection(page, id, t('ps.checks_title'), () => checksEditor(page.ctx.project));
}
