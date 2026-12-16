// @ts-check
/* Step 4, Data split: a new version made from a previous one (#975). The images of that version keep their part (or
 * fold) and only the new ones are split; the test part can stay locked. These helpers build the choice in the
 * new-version dialog and say, in the preview and on the version card, what came from that version. */
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/**
 * Builds the "start from" choice of the dialog: a version select (the latest one, or the version the dialog was
 * opened from) and the switch that locks the test part. Sets `nv.baseSel`, `nv.lockBox`, `nv.lockRow` and
 * `nv.baseRow` (null when the project has no version yet).
 * @param {any} nv The state of the new-version dialog (`fm.versions`, `from`).
 * @returns {void}
 */
export function baseFields(nv) {
  const versions = nv.fm.versions || [];
  nv.baseSel = el('select', { id: 'ds-base', 'aria-describedby': 'ds-base-help' },
    el('option', { value: '' }, t('ds.base_none')),
    ...versions.map((v) => el('option', { value: String(v.version) }, t('ds.base_option', { n: num(v.version) }))));
  const start = nv.from ? nv.from.version : (versions[0] || {}).version;
  nv.baseSel.value = start != null && versions.some((v) => v.version === start) ? String(start) : '';
  nv.lockBox = el('input', { type: 'checkbox', id: 'ds-lock-test', role: 'switch', checked: true });
  nv.lockRow = el('div', { class: 'field ds-switch' },
    el('label', { for: 'ds-lock-test', class: 'ds-check' }, nv.lockBox, el('span', null, t('ds.lock_test'))),
    el('p', { class: 'muted ds-help' }, t('ds.lock_test_help')));
  nv.baseRow = versions.length
    ? el('fieldset', { class: 'field ds-base' }, el('legend', null, t('ds.base')),
      el('div', { class: 'field ds-num' }, el('label', { for: 'ds-base' }, t('ds.base_label')), nv.baseSel),
      el('p', { class: 'muted ds-help', id: 'ds-base-help' }, t('ds.base_help')), nv.lockRow)
    : null;
  syncBase(nv);
}

/**
 * The version the new one starts from, or null.
 * @param {any} nv The state of the new-version dialog.
 * @returns {any|null} That version (`version`, `options`...), or null when none is chosen.
 */
export function baseVersion(nv) {
  const n = Number(nv.baseSel.value);
  return n > 0 ? (nv.fm.versions || []).find((v) => v.version === n) || null : null;
}

/**
 * Shows the test-lock switch only when a version is chosen.
 * @param {any} nv The state of the new-version dialog.
 * @returns {void}
 */
export function syncBase(nv) {
  nv.lockRow.hidden = !baseVersion(nv);
}

/**
 * Adds the chosen version to the body sent to the server.
 * @param {any} nv The state of the new-version dialog.
 * @param {Record<string, any>} body The body of the preview or of the new version (changed in place).
 * @returns {void}
 */
export function baseBody(nv, body) {
  const base = baseVersion(nv);
  if (!base) return;
  body.base_version = base.version;
  body.lock_test = nv.lockBox.checked;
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
