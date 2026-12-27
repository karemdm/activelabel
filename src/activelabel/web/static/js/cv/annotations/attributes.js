// @ts-check
/* Label attributes (#702): the editor of the project dialog (name, type, options, default, classes, CVAT's
   "mutable") and the small helpers the image window uses to show a label's values with the defaults filled in.
   A label keeps only the values that differ from the default (see attributes.py). */
import { el, fill } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

export const TYPES = ['text', 'number', 'bool', 'choice'];

/** The options of a choice typed in one field, separated by commas: trimmed, empty and repeated ones dropped.
 *  @param {string} text The text typed, such as "red, green".
 *  @returns {string[]} The options, in the order written. */
export function parseOptions(text) {
  const seen = new Map();
  for (const part of String(text || '').split(',')) {
    const option = part.trim();
    if (option && !seen.has(option.toLowerCase())) seen.set(option.toLowerCase(), option);
  }
  return [...seen.values()];
}

/** Whether an attribute applies to labels of a class (no classes: every class), ignoring case.
 *  @param {{classes?: string[]}} spec The attribute.
 *  @param {string} className The class of the label.
 *  @returns {boolean} True when the attribute is for this class. */
export function appliesTo(spec, className) {
  const classes = spec.classes || [];
  return !classes.length || classes.some((c) => c.toLowerCase() === String(className).toLowerCase());
}

/** The values a label of a class has, in the order of the attributes: its own or the default.
 *  @param {{name: string, default?: *, classes?: string[]}[]|null|undefined} specs The attributes of the project.
 *  @param {{label?: string, attributes?: Object<string, *>}} label The label (its class and the values it keeps).
 *  @returns {{name: string, value: *, isDefault: boolean}[]} */
export function labelValues(specs, label) {
  const own = label.attributes || {};
  return (specs || []).filter((s) => appliesTo(s, label.label)).map((s) => {
    const has = Object.prototype.hasOwnProperty.call(own, s.name);
    return { name: s.name, value: has ? own[s.name] : s.default, isDefault: !has };
  });
}

/** A value as the interface writes it (yes/no for a bool).
 *  @param {*} value The value of an attribute.
 *  @returns {string} The text to show (`—` when there is none). */
export function valueText(value) {
  if (value === true) return t('attr.yes');
  if (value === false) return t('attr.no');
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

/** A value as the summary API writes it (`true`/`false` for a bool, numbers as text), for people. */
export const valueLabel = (text) => valueText(text === 'true' ? true : text === 'false' ? false : text);

/** One row of the editor, as the person edits it. */
const rowOf = (spec) => ({
  name: spec.name || '',
  type: TYPES.includes(spec.type) ? spec.type : 'text',
  options: (spec.options || []).join(', '),
  default: spec.default ?? '',
  classes: [...(spec.classes || [])],
  mutable: spec.mutable !== false,
});

/** The attribute the API takes from one row (the server checks and completes it).
 *  @param {{name: string, type: string, options: string, default: *, classes: string[], mutable: boolean}} row The row of the editor.
 *  @returns {object} The attribute, as the API takes it. */
export function specOf(row) {
  const out = { name: row.name.trim(), type: row.type, classes: row.classes, mutable: row.mutable };
  if (row.type === 'choice') out.options = parseOptions(row.options);
  if (row.type === 'bool') out.default = row.default === true || row.default === 'true';
  else if (row.type === 'number') out.default = String(row.default).trim() === '' ? null : Number(row.default);
  else if (String(row.default).trim() !== '') out.default = String(row.default);
  return out;
}

/** The field of an attribute's default value, made for its type: a checkbox, a list of its options or a text.
 *  @param {*} row The row of the attribute (changed in place).
 *  @param {number} n Its position, for the labels.
 *  @returns {HTMLElement} The field. */
function defaultField(row, n) {
  const label = t('attr.default_of', { n: n + 1 });
  if (row.type === 'bool') {
    const box = el('input', { type: 'checkbox', 'aria-label': label });
    box.checked = row.default === true || row.default === 'true';
    box.addEventListener('change', () => { row.default = box.checked; });
    return el('label', { class: 'ds-check attr-default' }, box, el('span', null, t('attr.default_true')));
  }
  if (row.type === 'choice') {
    const options = parseOptions(row.options);
    const select = el('select', { 'aria-label': label }, el('option', { value: '' }, t('attr.first_option')),
      ...options.map((o) => el('option', { value: o }, o)));
    select.value = options.includes(row.default) ? row.default : '';
    select.addEventListener('change', () => { row.default = select.value; });
    return select;
  }
  const input = el('input', { type: row.type === 'number' ? 'number' : 'text', step: 'any', 'aria-label': label,
    placeholder: t('attr.default_ph'), value: String(row.default ?? '') });
  input.addEventListener('input', () => { row.default = input.value; });
  return input;
}

/** The classes an attribute is for (none chosen: all of them). The classes are read when the list is opened: the
 *  dialog's class chips may have changed since.
 *  @param {*} row The row of the attribute (changed in place).
 *  @param {number} n Its position, for the labels.
 *  @param {function(): string[]} getClasses The classes chosen in the dialog now.
 *  @returns {HTMLElement} A closed list with a checkbox per class. */
function classPicker(row, n, getClasses) {
  const summary = el('span', null, '');
  const say = () => { summary.textContent = row.classes.length ? row.classes.join(', ') : t('attr.all_classes'); };
  const boxes = el('div', { class: 'attr-class-list' });
  const fillBoxes = () => {
    const classes = getClasses();
    fill(boxes, ...(classes.length ? classes.map((c) => {
      const box = el('input', { type: 'checkbox', value: c });
      box.checked = row.classes.some((x) => x.toLowerCase() === c.toLowerCase());
      box.addEventListener('change', () => {
        row.classes = [...boxes.querySelectorAll('input:checked')].map((b) => b.value);
        say();
      });
      return el('label', { class: 'ds-check' }, box, el('span', { translate: 'no' }, c));
    }) : [el('p', { class: 'hint' }, t('attr.no_classes'))]));
  };
  const node = el('details', { class: 'attr-classes' },
    el('summary', { 'aria-label': t('attr.classes_of', { n: n + 1 }) }, summary),
    el('p', { class: 'hint' }, t('attr.classes_hint')), boxes);
  node.addEventListener('toggle', () => { if (node.open) fillBoxes(); });
  say();
  fillBoxes();
  return node;
}

/** The attribute editor of the project dialog.
 *  @param {object[]} initial The project's attributes (`project.json`).
 *  @param {function(): string[]} getClasses The classes chosen in the dialog now (an attribute may be for some).
 *  @returns {{node: HTMLElement, get: function(): {attributes: object[]}, draw: function(): void}} */
export function attributeEditor(initial, getClasses) {
  const rows = (initial || []).map(rowOf);
  const list = el('ul', { class: 'attr-rows', id: 'e-attr-rows' });
  const empty = el('p', { class: 'hint', id: 'e-attr-empty' }, t('attr.none'));

  const draw = () => {
    empty.hidden = rows.length > 0;
    fill(list, ...rows.map((row, n) => {
      const name = el('input', { type: 'text', value: row.name, maxlength: '64', 'aria-label': t('attr.name_of', { n: n + 1 }),
        placeholder: t('attr.name_ph'), spellcheck: 'false' });
      name.addEventListener('input', () => { row.name = name.value; });
      const type = el('select', { 'aria-label': t('attr.type_of', { n: n + 1 }) },
        ...TYPES.map((k) => el('option', { value: k }, t(`attr.type.${k}`))));
      type.value = row.type;
      type.addEventListener('change', () => { row.type = type.value; row.default = ''; draw(); });
      const options = el('input', { type: 'text', value: row.options, 'aria-label': t('attr.options_of', { n: n + 1 }),
        placeholder: t('attr.options_ph') });
      options.addEventListener('change', () => { row.options = options.value; draw(); });
      const mutable = el('input', { type: 'checkbox' });
      mutable.checked = row.mutable;
      mutable.addEventListener('change', () => { row.mutable = mutable.checked; });
      return el('li', { class: 'attr-row', 'data-row': String(n) },
        el('div', { class: 'attr-main' },
          name, type,
          row.type === 'choice' ? options : null,
          defaultField(row, n),
          el('button', { type: 'button', class: 'btn small', 'aria-label': t('attr.remove_of', { n: n + 1 }),
            onclick: () => { rows.splice(n, 1); draw(); } }, t('kp.remove_short'))),
        el('div', { class: 'attr-more' },
          classPicker(row, n, getClasses),
          el('label', { class: 'ds-check', title: t('attr.mutable_hint') }, mutable, el('span', null, t('attr.mutable')))));
    }));
  };

  const add = el('button', { type: 'button', class: 'btn small', id: 'e-attr-add', onclick: () => {
    rows.push(rowOf({ type: 'text' }));
    draw();
    list.querySelector('li:last-child input').focus();
  } }, t('attr.add'));
  const node = el('fieldset', { class: 'field attr-editor', id: 'e-attr' }, el('legend', null, t('attr.title')),
    el('p', { class: 'hint' }, t('attr.hint')), empty, list, el('div', { class: 'kp-actions' }, add));
  draw();
  return { node, draw, get: () => ({ attributes: rows.filter((r) => r.name.trim()).map(specOf) }) };
}
