// @ts-check
/* The saved models of the Models step as the table of the collections (#1433): one row of 44 px per model with its
 * name, kind, architecture, result, size, date, whether it is the current one and a menu; the facts, the note, the
 * actions and the evaluation unfold under the row. */
import { compareCheck } from './compare.js';
import { metricName } from '../common/names.js';
import { isImported } from './model_package.js';
import { isOwn } from './own_model.js';
import { dataTable, dateCell, sortRows } from '../../shell/data_table.js';
import { menuButton } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { fmtBytes, t } from '../../shell/i18n.js';
import { partReading, readingNode, readingOf } from '../training/metric_ci.js';

/**
 * Whether a model is a public one (downloaded, not trained here).
 * @param {any} m The model.
 * @returns {boolean} True when it is public.
 */
const isPublic = (m) => m.source === 'public';
/** The value of a model's own metric on the validation images (null when it has none). */
const valueOf = (m) => {
  const v = ((m.results || {}).val || {})[m.metric];
  return typeof v === 'number' ? v : null;
};
/**
 * The value of a model's own metric on the test images (null when it has none).
 * @param {any} m The model.
 * @returns {number|null} The value.
 */
const testOf = (m) => {
  const own = ((m.results || {}).test || {})[m.metric];
  if (typeof own === 'number') return own;
  const measured = m.evaluation?.test;   // an evaluation on a test part fills the column when training gave no test score (#2925)
  const v = measured && (m.dataset == null || measured.version === m.dataset) ? (measured.metrics || {})[m.metric] : null;
  return typeof v === 'number' ? v : null;
};

/**
 * How a model's own metric reads on the validation images, with its interval and n (#4102).
 * @param {any} m The model.
 * @returns {import('../training/metric_ci.js').Reading|null} The reading.
 */
export const valReading = (m) => partReading((m.results || {}).val, m.metric);

/**
 * How a model's own metric reads on the test images: its training's, else an evaluation on a test part (#2925).
 * @param {any} m The model.
 * @returns {import('../training/metric_ci.js').Reading|null} The reading.
 */
export function testReading(m) {
  const own = partReading((m.results || {}).test, m.metric);
  if (own) return own;
  const measured = m.evaluation?.test;
  return measured && (m.dataset == null || measured.version === m.dataset) ? readingOf((measured.metrics || {})[m.metric], measured.images, { metric: m.metric }) : null;
}

/**
 * The kind of a model as a chip (#867): trained here, imported from another project (#1764), public or own.
 * @param {object} m The model.
 * @returns {HTMLElement} The chip.
 */
export function kindChip(m) {
  const kind = isOwn(m) ? 'own' : isPublic(m) ? 'public' : isImported(m) ? 'imported' : 'trained';
  return el('span', { class: `md-kind kind-${kind}`, 'data-kind': kind }, t(`md.${kind}_badge`));
}

/**
 * The head of the Result column (#1766): it names the metric when every model shown has the same one.
 * @param {object[]} models The models shown.
 * @returns {string} The head.
 */
export function resultHead(models) {
  const metrics = new Set(models.map((m) => m.metric).filter(Boolean));
  /* a non-breaking hyphen: a narrow head wraps before "(mAP50-95)", never inside it */
  return metrics.size === 1 ? t('md.col_result_metric', { metric: metricName([...metrics][0]).replace(/-/g, '\u2011') }) : t('md.col_result');
}

/**
 * The Result cell: the value, followed by its metric when the models shown were chosen by different ones (#1766).
 * @param {object} m The model.
 * @param {boolean} mixed Whether the models shown have different metrics.
 * @returns {Node|string} The cell.
 */
function resultCell(m, mixed) {
  if (valueOf(m) == null) return '—';
  const name = metricName(m.metric);
  return explained(el('span', null, readingNode(valReading(m)),
    mixed ? el('span', { class: 'muted md-metric-name' }, ` ${name}`) : null), isImported(m) ? `${name} · ${t('md.measured_origin')}` : name);
}

/** The name cell: the unfold button and "m3", and under them the state of the heat maps (it stacks instead of widening the column). */
function nameCell(m, env) {
  const open = env.open.has(m.number);
  return el('div', { class: 'md-name-cell' }, el('span', { class: 'md-name' },
    el('button', { type: 'button', class: 'icon-btn small md-toggle', 'data-n': String(m.number), 'aria-expanded': open ? 'true' : 'false', 'aria-controls': open ? `model-${m.number}` : null,   // only while the row it unfolds exists
      'aria-label': `${open ? t('ds.hide_details') : t('ds.show_details')}: m${m.number}`, title: open ? t('ds.hide_details') : t('ds.show_details'),
      onclick: () => env.toggle(m.number) }, icon('chevron', 16)),
    el('strong', null, `m${m.number}`)),
    mapsBadge(m, env));
}

/** The state of the model's heat maps, on its row (#2362): running, queued, failed or ready. */
function mapsBadge(m, env) {
  const s = env.maps ? env.maps(m) : null;
  return s ? el('span', { class: `tr-badge small ${s.kind} md-maps`, 'data-testid': 'md-maps', title: t('gc.title', { n: m.number }) }, s.text) : null;
}

/** The current model's badge, or the button that makes a model the current one. */
function currentCell(m, env) {
  if (m.current) return el('span', { class: 'tr-badge done md-current' }, icon('star', 14), t('md.current'));
  return el('button', { type: 'button', class: 'btn small', 'data-act': 'current', onclick: () => env.makeCurrent(m) }, t('md.make_current'));
}

/**
 * The menu of a row, as in the Data split and Training steps (#2636): Edit note, then Delete after a separator. A
 * model being exported cannot be deleted yet, and the entry says why (#1759).
 * @param {object} m The model.
 * @param {object} env What the step gives the table (see `modelsTable`).
 * @returns {HTMLElement} The menu button.
 */
function rowMenu(m, env) {
  return menuButton('more', t('md.actions', { n: m.number }), () => {
    const trigger = /** @type {HTMLElement} */ (document.activeElement);
    return [
      { label: t('md.edit_note'), onclick: () => env.editNote(m, trigger) },
      { separator: true },
      env.busy(m) ? { label: t('md.delete'), disabled: true, reason: t('md.delete_exporting') } : { label: t('md.delete'), onclick: () => env.remove(m) },
    ];
  }, 'md-menu');
}

/**
 * The columns of the table.
 * @param {Set<number>} chosen The models chosen for the comparison.
 * @param {object} env What the step gives the table (see `modelsTable`).
 * @param {object[]} [models] The models shown (they name the metric of the Result column).
 * @returns {import('../../shell/data_table.js').Column[]} The columns.
 */
function columnsOf(chosen, env, models = []) {
  const mixed = new Set(models.map((m) => m.metric).filter(Boolean)).size > 1;
  return [
    { key: 'cmp', label: el('span', { class: 'sr-only' }, t('cmp.bar')),
      cell: (m) => (isPublic(m) || isOwn(m) ? null : compareCheck({ id: `model-${m.number}-cmp`, label: `m${m.number}`, checked: chosen.has(m.number), onChange: (on) => env.choose(m.number, on) })) },
    { key: 'number', label: t('md.col_model'), value: (m) => m.number, cell: (m) => nameCell(m, env) },
    { key: 'kind', label: t('md.col_kind'), secondary: true, cell: kindChip },
    { key: 'arch', label: t('md.col_arch'), value: env.arch, cell: (m) => el('span', { class: 'md-arch-cell', title: env.arch(m) }, env.arch(m)) },
    { key: 'metric', label: resultHead(models), numeric: true, value: valueOf, last: (m) => !!valReading(m)?.short, cell: (m) => resultCell(m, mixed) },
    { key: 'test', label: explained(el('span', null, t('md.col_test')), t('md.col_test_help')), numeric: true, secondary: true, value: testOf, last: (m) => !!testReading(m)?.short, cell: (m) => (testOf(m) == null ? '—' : explained(el('span', null, readingNode(testReading(m))), isImported(m) ? t('md.measured_origin') : null)) },
    { key: 'size', label: t('md.col_size'), numeric: true, secondary: true, value: (m) => m.size || 0, cell: (m) => (m.size ? fmtBytes(m.size) : '—') },
    { key: 'created', label: t('md.col_created'), secondary: true, value: (m) => String(m.created || ''), cell: (m) => dateCell(m.created) },
    { key: 'current', label: t('md.col_current'), cell: (m) => currentCell(m, env) },
    { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('md.col_actions')), cell: (m) => rowMenu(m, env) },
  ];
}

/**
 * The models in the order of the table's sorted column (#1765: the step sorts every model, then shows a page).
 * @param {object[]} models The models.
 * @param {{sort: {key: string, dir: 'ascending'|'descending'}|null, arch: (m: object) => string}} env The sort and the architecture names.
 * @returns {object[]} A sorted copy (the same order without a sort).
 */
export function sortedModels(models, env) {
  if (!env.sort) return [...models];
  const column = columnsOf(new Set(), /** @type {any} */ (env)).find((c) => c.key === env.sort.key) || null;
  return sortRows(models, column, env.sort.dir);
}

/**
 * The table of the models.
 * @param {Set<number>} chosen The models chosen for the comparison.
 * @param {object[]} models The models to show (a page of `sortedModels`; the table sorts them by `env.sort` too).
 * @param {object} env What the step gives the table.
 * @param {Set<number>} env.open The models unfolded.
 * @param {{key: string, dir: 'ascending'|'descending'}|null} env.sort The sorted column.
 * @param {(m: object) => string} env.arch The architecture of a model, by its name.
 * @param {(m: object) => Node} env.detail What a model unfolds.
 * @param {(m: object) => boolean} env.busy Whether a model is being exported.
 * @param {(m: object) => ({kind: string, text: string}|null)} [env.maps] The state of the model's heat maps for its row.
 * @param {(number: number) => void} env.toggle Unfolds or folds a model.
 * @param {(sort: {key: string, dir: 'ascending'|'descending'}) => void} env.onSort Called when a head is clicked.
 * @param {(number: number, on: boolean) => void} env.choose Chooses a model for the comparison, or leaves it out.
 * @param {(m: object) => void} env.makeCurrent Makes a model the current one.
 * @param {(m: object) => void} env.remove Deletes a model (after asking).
 * @param {(m: object, trigger: HTMLElement) => void} env.editNote Opens the dialog of the model's note (the focus goes back to `trigger`).
 * @returns {HTMLElement} The table in its scrolling box.
 */
export function modelsTable(chosen, models, env) {
  const columns = columnsOf(chosen, env, models);
  return dataTable({
    columns, rows: models, sort: env.sort, onSort: env.onSort, rowKey: (m) => String(m.number), caption: t('md.caption'), className: 'models-table',
    rowClass: (m) => (m.current ? 'is-current' : ''),
    rowDetail: (m) => (env.open.has(m.number) ? env.detail(m) : null),
  });
}
