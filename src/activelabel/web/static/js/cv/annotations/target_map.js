// @ts-check
/* Import of regression values: the columns of the file that are not targets of the project, each with the
 * target that gets its values (or none: the column is added as a new target). */
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/** The choice of a project target for each unknown target of the checked files.
 *  @param {Record<string, number>} unknown `{target of the file: values}` from the report (`targets_unknown`).
 *  @param {string[]} targets The targets of the project.
 *  @param {(chosen: Record<string, string>) => void} [onChange] Called with the chosen `{target of the file: target of the project}` each time a choice changes.
 *  @returns {{node: HTMLElement | null, value: () => Record<string, string>}} The block (null when there is
 *    nothing to map) and a reader of `{target of the file: target of the project}` for the chosen ones. */
export function targetMapBlock(unknown, targets, onChange = () => {}) {
  const names = Object.keys(unknown || {});
  if (!names.length || !targets.length) return { node: null, value: () => ({}) };
  /** @type {HTMLSelectElement[]} */
  const selects = names.map((name, i) => el('select', { id: `ann-target-map-${i}`, 'data-target': name, onchange: () => onChange(value()) },
    el('option', { value: '' }, t('ann.target_map_new')),
    ...targets.map((target) => el('option', { value: target }, target))));
  const node = el('div', { class: 'target-map', 'data-role': 'target-map' },
    el('h4', null, t('ann.target_map_title')),
    el('p', { class: 'hint' }, t('ann.target_map_help')),
    el('ul', { class: 'plain' }, ...names.map((name, i) => el('li', { class: 'field' },
      el('label', { for: selects[i].id },
        el('strong', { translate: 'no' }, name), ' ', el('span', { class: 'muted' }, tn('ann.target_map_count', unknown[name]))),
      selects[i]))));
  const value = () => Object.fromEntries(
    selects.filter((s) => s.value).map((s) => [s.getAttribute('data-target') || '', s.value]));
  return { node, value };
}
