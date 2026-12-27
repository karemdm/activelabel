// @ts-check
/* The attributes of the selected shape in the Shapes tab (#1667): the project's label attributes (#702, kept in
 * sync with CVAT) that apply to the class of the shape, each with the control of its type (a check box, a list, a
 * number, a text), showing the default when the shape has no value. A change is one change of the labels, saved
 * like the others (revision, Ctrl+Z / Ctrl+Shift+Z). A shape keeps only the values that differ from the default, as
 * the server does (labels/attributes.py). In the Continuous Learning the same place holds its fixed marks (hidden,
 * cut, difficult); here they are the project's own attributes, which go to CVAT. */
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { appliesTo, labelValues } from '../annotations/attributes.js';

/**
 * One attribute of the project, as GET /projects/{id} gives it.
 * @typedef {{name: string, type: string, options?: string[], default?: string|number|boolean, classes?: string[]}} AttributeSpec
 */

/**
 * The attributes a shape of a class has.
 * @param {AttributeSpec[]|undefined} specs The attributes of the project.
 * @param {string} className The class of the shape.
 * @returns {AttributeSpec[]} Those for that class, in the order of the project.
 */
export const specsFor = (specs, className) => (specs || []).filter((spec) => appliesTo(spec, className));

/**
 * A value read from a control, in the type of the attribute (null when it does not fit: an empty or bad number).
 * @param {AttributeSpec} spec The attribute.
 * @param {HTMLInputElement|HTMLSelectElement} control The control.
 * @returns {string|number|boolean|null} The value.
 */
export function controlValue(spec, control) {
  if (spec.type === 'bool') return /** @type {HTMLInputElement} */ (control).checked;
  if (spec.type === 'number') {
    const value = control.value.trim() === '' ? NaN : Number(control.value);
    return Number.isFinite(value) ? value : null;
  }
  return control.value;
}

/**
 * The labels with one attribute of one shape set: a value equal to the default is dropped, and a shape left with no
 * value has no `attributes`.
 * @param {Array<Record<string, any>>} labels The labels of the image.
 * @param {number} place The shape.
 * @param {AttributeSpec} spec The attribute.
 * @param {string|number|boolean} value The new value.
 * @returns {Array<Record<string, any>>} The new list (the same list when nothing changes).
 */
export function withAttribute(labels, place, spec, value) {
  const label = labels[place];
  const now = { ...(label.attributes || {}) };
  const before = JSON.stringify(now);
  if (value === (spec.default ?? defaultOf(spec))) delete now[spec.name];
  else now[spec.name] = value;
  if (JSON.stringify(now) === before) return labels;
  const changed = { ...label };
  if (Object.keys(now).length) changed.attributes = now;
  else delete changed.attributes;
  return labels.map((lb, i) => (i === place ? changed : lb));
}

/**
 * The default of an attribute the project gave none (as the server fills it).
 * @param {AttributeSpec} spec The attribute.
 * @returns {string|number|boolean} False, 0, the first option or ''.
 */
function defaultOf(spec) {
  if (spec.type === 'bool') return false;
  if (spec.type === 'number') return 0;
  if (spec.type === 'choice') return spec.options?.[0] ?? '';
  return '';
}

/**
 * The control of one attribute.
 * @param {AttributeSpec} spec The attribute.
 * @param {*} value Its value on the shape (or the default).
 * @param {boolean} editable Whether it can change.
 * @param {(value: string|number|boolean) => void} onChange Told the new value.
 * @returns {HTMLElement} The labeled control.
 */
function control(spec, value, editable, onChange) {
  const common = { 'data-attr': spec.name, disabled: !editable };
  /** @type {HTMLInputElement|HTMLSelectElement} */
  let input;
  if (spec.type === 'bool') input = /** @type {HTMLInputElement} */ (el('input', { ...common, type: 'checkbox', checked: value === true }));
  else if (spec.type === 'choice') {
    input = /** @type {HTMLSelectElement} */ (el('select', common, ...(spec.options || []).map((o) => el('option', { value: o, selected: o === value }, o))));
  } else input = /** @type {HTMLInputElement} */ (el('input', { ...common, type: spec.type === 'number' ? 'number' : 'text', step: spec.type === 'number' ? 'any' : null, value: String(value ?? '') }));
  input.addEventListener('change', () => {
    const next = controlValue(spec, input);
    if (next !== null) onChange(next);
  });
  input.addEventListener('keydown', (event) => { if (/** @type {KeyboardEvent} */ (event).key !== 'Escape') event.stopPropagation(); });   // typing is not a shortcut
  const name = el('span', { class: 'annot-attr-name', translate: 'no' }, spec.name);
  return el('label', { class: `annot-attr is-${spec.type}` }, name, input);
}

/**
 * The attributes of a shape, or null when its class has none.
 * @param {object} o The attributes of the project, the shape, whether it can change and what a change does.
 * @param {AttributeSpec[]|undefined} o.specs The attributes of the project.
 * @param {Record<string, any>} o.label The shape.
 * @param {boolean} o.editable Whether the values can change.
 * @param {(spec: AttributeSpec, value: string|number|boolean) => void} o.onChange Runs with the attribute and its new value.
 * @returns {HTMLElement|null} The group of controls; its `data-key` names the class and the attributes.
 */
export function attributeForm({ specs, label, editable, onChange }) {
  const mine = specsFor(specs, String(label.label ?? ''));
  if (!mine.length) return null;
  const values = new Map(labelValues(mine, label).map((v) => [v.name, v.value]));
  return el('fieldset', { class: 'annot-attrs', 'data-key': JSON.stringify([label.label, mine.map((spec) => spec.name)]) },   // the same key: the form on screen only takes the values (shape_list.js)
    el('legend', {}, t('annotator.attributes')),
    ...mine.map((spec) => control(spec, values.get(spec.name), editable, (value) => onChange(spec, value))));
}
