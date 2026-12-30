// @ts-check
/* The dataset versions of the Data split step as the table of the collections (#1433): one row of 44 px per version
 * with its number, date, the split asked, images, checks, the button that trains with it and a menu; the details
 * (the parts made, balance, warnings, leaks, export) unfold under the row, so each number is said once (#2636). */
import { checkWarnings, normSizes, partItems, curationRan, totalOf, trainButton, versionDetail, warnSummary } from './version_card.js';
import { dataTable, dateCell } from '../../shell/data_table.js';
import { menuButton } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { num, t } from '../../shell/i18n.js';

/** The version cell: the button that unfolds the details and "v3". */
function versionCell(v, env) {
  const open = env.open.has(v.version);
  return el('span', { class: 'ds-version' },
    el('button', { type: 'button', class: 'icon-btn small ds-toggle', 'data-n': String(v.version), 'aria-expanded': open ? 'true' : 'false', 'aria-controls': open ? `ds-v${v.version}` : null,   // only while the row it unfolds exists
      'aria-label': `${open ? t('ds.hide_details') : t('ds.show_details')}: v${v.version}`, title: open ? t('ds.hide_details') : t('ds.show_details'),
      onclick: () => env.toggle(v.version) }, icon('chevron', 16)),
    `v${v.version}`);
}

/** The split asked for, short ("70/20/10%", "5 folds + test 10%"), and "from v1" for a version made from another one (#1771). */
function splitCell(v) {
  const o = v.options || {};
  const s = o.split || {};
  const asked = o.kfold
    ? (Number(s.test) > 0 ? t('ds.kfold_test', { k: o.kfold, test: s.test }) : t('ds.kfold_only', { k: o.kfold }))
    : `${[s.train, s.val, s.test].filter((x) => x != null).join('/')}%`;
  return el('span', { class: 'ds-split-cell' }, asked, o.base_version ? el('span', { class: 'muted' }, t('ds.from_base', { n: num(o.base_version) })) : '');
}

/** What the checks found: an incomplete version, the number of warnings with the leak alerts (the groups as the tooltip), an ellipsis while the leaks are checked again, or a dash. */
function checksCell(v, analysed) {
  if (v.incomplete) return explained(el('span', { class: 'ds-badge bad' }, icon('error', 14), t('ds.incomplete')), t('ds.incomplete_help'));
  const warnings = checkWarnings(v, analysed);
  if (warnings.length) return explained(el('span', { class: 'ds-badge warn' }, icon('warning', 14), num(warnings.length)), warnSummary(warnings));
  /* no "checks ok" while the leaks are checked again in the background (#3124) */
  return v.leaks_checking ? explained(el('span', { class: 'muted' }, '…'), t('leaks.checking')) : explained(el('span', { class: 'muted' }, '—'), t('ds.checks_ok'));
}

/**
 * What the table reads of the Data split step.
 * @typedef {import('./version_card.js').VersionCardStep & {remove: (v: {version: number}) => Promise<void>, editNote: (v: {version: number}) => Promise<void>}} VersionsTableStep
 */

/**
 * The menu of a row: a new version from this one, the note (#1771), and Delete after a separator.
 * @param {VersionsTableStep} step The step.
 * @param {{version: number}} v The version.
 * @returns {HTMLElement} The menu button.
 */
function rowMenu(step, v) {
  return menuButton('more', t('ds.actions', { n: v.version }), () => [
    { label: t('ds.new_from'), onclick: () => step.openNew(null, v) },
    { label: t('ds.note_edit'), onclick: () => step.editNote(v) },
    { separator: true },
    { label: t('ds.delete'), onclick: () => step.remove(v) },
  ], 'ds-menu');
}

/**
 * The table of the versions.
 * @param {VersionsTableStep} step The step.
 * @param {object[]} versions The versions, as GET /datasets gives them.
 * @param {object} env What the step keeps between drawings.
 * @param {Set<number>} env.open The versions unfolded.
 * @param {{key: string, dir: 'ascending'|'descending'}} env.sort The sorted column.
 * @param {number|null} env.lead The version whose "Train" is the primary button of the screen (#336), if any.
 * @param {(version: number) => void} env.toggle Unfolds or folds a version.
 * @param {(sort: {key: string, dir: 'ascending'|'descending'}) => void} env.onSort Called when a head is clicked.
 * @param {boolean} [env.presorted] The versions come in the order of `sort` (the server orders the whole list).
 * @returns {HTMLElement} The table in its scrolling box.
 */
export function versionsTable(step, versions, env) {
  /** @type {import('../../shell/data_table.js').Column[]} */
  const columns = [
    { key: 'version', label: t('ds.col_version'), value: (v) => v.version, cell: (v) => versionCell(v, env) },
    { key: 'created', label: t('ds.col_created'), value: (v) => String(v.created || ''), cell: (v) => dateCell(v.created) },
    { key: 'split', label: t('ds.col_split_asked'), cell: splitCell },
    { key: 'images', label: t('ds.col_images'), numeric: true, value: (v) => totalOf(partItems(normSizes(v), v.options)), cell: (v) => num(totalOf(partItems(normSizes(v), v.options))) },
    { key: 'checks', label: explained(el('span', null, t('ds.col_checks')), t('ds.col_checks_help')), cell: (v) => checksCell(v, curationRan(step)) },
    { key: 'note', label: t('ds.col_note'), cell: (v) => (v.note ? el('span', { class: 'ds-note-cell', title: v.note, translate: 'no' }, v.note) : '—') },
    { key: 'train', label: el('span', { class: 'sr-only' }, t('ds.train_with')), cell: (v) => trainButton(step, v, v.version === env.lead) },
    { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('ds.col_actions')), cell: (v) => rowMenu(step, v) },
  ];
  return dataTable({
    columns, rows: versions, sort: env.sort, onSort: env.onSort, presorted: env.presorted, rowKey: (v) => String(v.version), caption: t('ds.caption'), className: 'versions-table',
    rowDetail: (v) => (env.open.has(v.version) ? versionDetail(step, v) : null),
  });
}
