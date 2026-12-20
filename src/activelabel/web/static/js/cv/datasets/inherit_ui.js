// @ts-check
/* Step 4, Data split: a new version made from a previous one (#975). The images of that version keep their part (or
 * fold) and only the new ones are split; the test part can stay locked. These helpers build the choice in the
 * new-version dialog and say, in the preview and on the version card, what came from that version. */
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/**
 * Builds the "start from" choice of the dialog: a version select (none, or the version the dialog was opened from:
 * "New version" splits everything again, #1771) and the switch that locks the test part. Sets `state.baseSel`,
 * `state.lockBox`, `state.lockRow`, `state.baseHelp` and `state.baseRow` (null when the project has no version yet).
 * @param {import('./new_version.js').NewVersionState} state The state of the new-version dialog (`step.versions`, `from`).
 * @returns {void}
 */
export function baseFields(state) {
  const versions = state.step.versions || [];
  state.baseSel = el('select', { id: 'ds-base', 'aria-describedby': 'ds-base-help' },
    el('option', { value: '' }, t('ds.base_none')),
    ...versions.map((v) => el('option', { value: String(v.version) }, t('ds.base_option', { n: num(v.version) }))));
  const start = state.from ? state.from.version : null;
  state.baseSel.value = start != null && versions.some((v) => v.version === start) ? String(start) : '';
  state.lockBox = el('input', { type: 'checkbox', id: 'ds-lock-test', role: 'switch', checked: true });
  state.lockRow = el('div', { class: 'field ds-switch' },
    el('label', { for: 'ds-lock-test', class: 'ds-check' }, state.lockBox, el('span', null, t('ds.lock_test'))),
    el('p', { class: 'muted ds-help' }, t('ds.lock_test_help')));
  state.baseHelp = el('p', { class: 'muted ds-help', id: 'ds-base-help' }, t('ds.base_help'));
  state.baseRow = versions.length
    ? el('fieldset', { class: 'field ds-base' }, el('legend', null, t('ds.base')),
      el('div', { class: 'field ds-num' }, el('label', { for: 'ds-base' }, t('ds.base_label')), state.baseSel),
      state.baseHelp, state.lockRow)
    : null;
  syncBase(state);
}

/**
 * The version the new one starts from, or null.
 * @param {import('./new_version.js').NewVersionState} state The state of the new-version dialog.
 * @returns {any|null} That version (`version`, `options`...), or null when none is chosen.
 */
export function baseVersion(state) {
  const n = Number(state.baseSel.value);
  return n > 0 ? (state.step.versions || []).find((v) => v.version === n) || null : null;
}

/**
 * Shows the help and the test-lock switch only when a version is chosen.
 * @param {import('./new_version.js').NewVersionState} state The state of the new-version dialog.
 * @returns {void}
 */
export function syncBase(state) {
  const none = !baseVersion(state);
  state.lockRow.hidden = none;
  state.baseHelp.hidden = none;
}

/**
 * The mode a version made from the chosen one must use (that version's), or null without a version (#1771).
 * @param {import('./new_version.js').NewVersionState} state The state of the new-version dialog.
 * @returns {'split'|'kfold'|null} The mode, or null when any mode can be chosen.
 */
export function baseMode(state) {
  const base = baseVersion(state);
  if (!base) return null;
  return (base.options || {}).kfold ? 'kfold' : 'split';
}

/**
 * Adds the chosen version to the body sent to the server.
 * @param {import('./new_version.js').NewVersionState} state The state of the new-version dialog.
 * @param {Record<string, any>} body The body of the preview or of the new version (changed in place).
 * @returns {void}
 */
export function baseBody(state, body) {
  const base = baseVersion(state);
  if (!base) return;
  body.base_version = base.version;
  body.lock_test = state.lockBox.checked;
}

/**
 * The two rows of the preview table that say, per part, how many images came from the previous version and how
 * many are new.
 * @param {any} inherit The `inherit` report of the preview (`version`, `slots: {key: {kept, new}}`), or null.
 * @param {Array<{key: string}>} items The parts shown, in the order of the table.
 * @returns {Array<{label: string, cells: number[]}>} The rows, none without a report.
 */
export function inheritRows(inherit, items) {
  if (!inherit || !inherit.slots) return [];
  const slots = items.map((x) => inherit.slots[x.key] || {});
  return [
    { label: t('ds.inherit_kept', { n: num(inherit.version) }), cells: slots.map((s) => Number(s.kept) || 0) },
    { label: t('ds.inherit_new'), cells: slots.map((s) => Number(s.new) || 0) },
  ];
}

/**
 * What the version took from the previous one, said once: the same test part, or only where it came from.
 * @param {any} inherit The `inherit` report of a preview or of a saved version, or null.
 * @returns {string} The sentence, empty without a report.
 */
export function inheritText(inherit) {
  if (!inherit) return '';
  const n = num(inherit.version);
  return inherit.same_test ? `${t('ds.inherit_from', { n })} ${t('ds.inherit_same_test', { n })}` : t('ds.inherit_from', { n });
}

/**
 * The badge of a version card made from another version.
 * @param {any} inherit The `inherit` report saved with the version, or null.
 * @returns {string} The badge text, empty without a report.
 */
export function inheritBadge(inherit) {
  if (!inherit) return '';
  return t(inherit.same_test ? 'ds.b_inherit_test' : 'ds.b_inherit', { n: num(inherit.version) });
}
