// @ts-check
/* Import of regression values: one table with every target of the file, its values and its range (to check the
 * scale before importing) and, for a target the project does not have, the target of the project that gets its
 * values (or none: it is added as a new target) (#1771, #2356). */
import { el } from '../../shell/dom.js';
import { dataTable } from '../../shell/data_table.js';
import { num, t } from '../../shell/i18n.js';

/** @typedef {{values: number, min: number, max: number}} TargetRange */

/** The table of the targets of the files, and the choice of a project target for each unknown one.
 *  @param {Record<string, TargetRange>} found `{target of the file: {values, min, max}}` from the report (`targets_found`).
 *  @param {Record<string, number>} unknown `{target of the file: values}` of the ones the project does not have (`targets_unknown`).
 *  @param {string[]} targets The targets of the project.
 *  @param {(chosen: Record<string, string>) => void} [onChange] Called with the chosen `{target of the file: target of the project}` each time a choice changes.
 *  @returns {{node: HTMLElement | null, value: () => Record<string, string>}} The block (null when the files have no
 *    target) and a reader of `{target of the file: target of the project}` for the chosen ones. */
export function targetMapBlock(found, unknown, targets, onChange = () => {}) {
  const names = Object.keys(found || {});
  if (!names.length) return { node: null, value: () => ({}) };
  /** @type {Record<string, HTMLSelectElement>} */
  const selects = {};
  const value = () => Object.fromEntries(Object.entries(selects).filter(([, s]) => s.value).map(([name, s]) => [name, s.value]));
  const goesTo = (/** @type {{name: string}} */ row) => {
    if (!(row.name in (unknown || {}))) return t('ann.target_in_project');
    if (!targets.length) return t('ann.target_is_new');   // a project without targets takes them all as they are
    selects[row.name] = /** @type {HTMLSelectElement} */ (el('select', { 'data-target': row.name, 'aria-label': `${row.name}: ${t('ann.target_col_goes')}`, onchange: () => onChange(value()) },
      el('option', { value: '' }, t('ann.target_map_new')),
      ...targets.map((target) => el('option', { value: target }, target))));
    return selects[row.name];
  };
  const rows = names.map((name) => ({ name, ...found[name] }));
  const table = dataTable({
    caption: t('ann.targets_found'),
    columns: [
      { key: 'name', label: t('ann.target_col_target'), cell: (r) => el('strong', { translate: 'no' }, r.name) },
      { key: 'values', label: t('ann.target_col_values'), numeric: true, cell: (r) => num(r.values) },
      { key: 'min', label: t('ann.target_col_min'), numeric: true, cell: (r) => num(r.min) },
      { key: 'max', label: t('ann.target_col_max'), numeric: true, cell: (r) => num(r.max) },
      { key: 'goes', label: t('ann.target_col_goes'), cell: goesTo },
    ],
    rows,
    rowKey: (r) => r.name,
  });
  const node = el('div', { class: 'target-map', 'data-role': 'target-map' },
    el('h4', null, t('ann.targets_found')),
    Object.keys(unknown || {}).length ? el('p', { class: 'hint' }, t('ann.targets_found_help')) : null,
    table);
  return { node, value };
}
