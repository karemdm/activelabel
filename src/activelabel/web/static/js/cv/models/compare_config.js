// @ts-check
/* What differs between the compared runs or models besides their results (#958): the configuration fields that
 * are not the same in every column (model, variant, start, selection metric, hyperparameters with augmentation
 * and tiles, the custom augmentation techniques), and whether they were trained and validated on the same data
 * (dataset version, fold, and images or labels changed after the version was made, from the version's own
 * `stale` counts). */
import { metricName, startName } from '../common/names.js';
import { paramName, paramText, paramValueText } from '../training/run_format.js';
import { el } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';

/** The value of a field a column does not have (a run or model made before the field existed). */
export const MISSING = '—';

/**
 * The comparable configuration fields of one run or model.
 *
 * A hyperparameter set nowhere takes the default of its catalogue model, so two runs that differ only by one
 * having written the default explicitly are the same; a hyperparameter a grid varies shows its list of values.
 * A configuration without `params` and `grid` (a model card) has no hyperparameter fields.
 *
 * @param {object|null|undefined} config The configuration (`model`, `models`, `start`, `metric`, `params`, `grid`,
 *   `augmentations`; any of them may be missing in an older run or a model card).
 * @param {function(string): (object|null|undefined)} modelOf The catalogue model of an id (null when unknown).
 * @returns {Map<string, {label: string, value: string}>} Field key -> its label and its value as text.
 */
export function configFields(config, modelOf) {
  const c = config || {};
  const ids = Array.isArray(c.models) && c.models.length ? c.models : c.model ? [c.model] : [];
  const models = ids.map((id) => modelOf(id) || { id });
  const out = new Map();
  const put = (key, label, value) => { if (value != null && value !== '') out.set(key, { label, value: String(value) }); };
  put('model', t('tr.model'), models.map((m) => m.arch || m.label || m.id).join(', '));
  put('variant', t('tr.variant'), models.some((m) => m.variant) ? models.map((m) => m.variant || MISSING).join(', ') : '');
  put('start', t('tr.start'), c.start ? startName(c.start) : '');
  const metric = c.metric || (models[0] && models[0].default_metric) || '';
  put('metric', t('tr.select_metric'), metric ? metricName(metric) : '');
  const params = c.params || {};
  const grid = c.grid || {};
  // the defaults stand for the hyperparameters a run left unset; a model card keeps no hyperparameters at all
  const defaults = c.params || c.grid ? Object.fromEntries(((models[0] && models[0].params) || []).map((p) => [p.name, p.default])) : {};
  const names = [...new Set([...Object.keys(defaults), ...Object.keys(params), ...Object.keys(grid)])];
  names.forEach((k) => {
    const value = Array.isArray(grid[k]) ? `[${grid[k].map(paramText).join(', ')}]` : k in params ? paramText(params[k]) : k in defaults && defaults[k] != null ? paramText(defaults[k]) : '';
    put(`p.${k}`, paramName(k), value);
  });
  if (Array.isArray(c.augmentations)) put('augmentations', t('cmp.augmentations'), c.augmentations.map(augText).join(', ') || t('cmp.none'));
  return out;
}

/**
 * A custom augmentation technique with its settings: "Rotation (degrees 15)"
 * @param {any} entry The technique (`name`, `params`).
 * @returns {string} The text.
 */
function augText(entry) {
  const settings = Object.entries(entry.params || {}).map(([k, v]) => `${paramName(k)} ${paramValueText(k, v)}`).join(', ');
  const name = tr(`tr.aug.${entry.name}`, String(entry.name));
  return settings ? `${name} (${settings})` : name;
}

/**
 * The configuration rows of a comparison: every field some column has, with its value in each column.
 *
 * @param {object[]} cols The compared runs or models.
 * @param {function(object): Map<string, {label: string, value: string}>} fieldsOf The fields of a column (see
 *   configFields).
 * @returns {{key: string, label: string, values: string[], same: boolean}[]} One row per field, in the order the
 *   fields first appear; `same` when every column has the same value (a column without the field differs).
 */
export function configDiff(cols, fieldsOf) {
  const all = cols.map(fieldsOf);
  const rows = new Map();
  all.forEach((fields) => fields.forEach((f, key) => { if (!rows.has(key)) rows.set(key, { key, label: f.label }); }));
  return [...rows.values()].map((row) => {
    const values = all.map((fields) => (fields.get(row.key) || { value: MISSING }).value);
    return { ...row, values, same: new Set(values).size === 1 };
  });
}

/**
 * Whether the compared columns were trained and validated on the same data.
 *
 * @param {object[]} cols The compared runs or models.
 * @param {object} p How to read a column.
 * @param {function(object): (number|null|undefined)} p.versionOf The dataset version number (null: unknown, left out).
 * @param {function(object): (number|string|null|undefined)} p.foldOf The fold (`null` for a version without folds,
 *   `'all'` or the fold index).
 * @param {(function(number): number)|null} [p.staleOf] How many images of a version were added, removed, excluded,
 *   restored or relabelled after it was made (null: not known).
 * @returns {{versions: number[], folds: Array<number|string|null>, stale: {version: number, n: number}[]}} The
 *   versions when there is more than one, the folds when one version is used with more than one fold, and the
 *   versions changed after they were made; all empty when the data is the same.
 */
export function dataVerdict(cols, { versionOf, foldOf, staleOf = null }) {
  const versions = [...new Set(cols.map(versionOf).filter((v) => v != null))].sort((a, b) => a - b);
  const folds = versions.length === 1 ? [...new Set(cols.map((c) => foldOf(c) ?? null))] : [];
  const stale = staleOf ? versions.map((version) => ({ version, n: staleOf(version) || 0 })).filter((s) => s.n > 0) : [];
  return { versions: versions.length > 1 ? versions : [], folds: folds.length > 1 ? folds : [], stale };
}

/**
 * The name of a fold of a comparison.
 * @param {any} f The fold: null for none, `all`, or its index.
 * @returns {string} The text.
 */
const foldLabel = (f) => (f == null ? t('cmp.no_fold') : f === 'all' ? t('tr.fold_all') : t('ds.fold', { n: Number(f) + 1 }));

/**
 * The texts of a data verdict: the warnings, or the line that says the data is the same.
 *
 * @param {ReturnType<typeof dataVerdict>} verdict The verdict.
 * @param {number|null} version The single version of the columns (for the "same data" line), null when unknown.
 * @returns {{warnings: string[], same: string}} The warnings, and `same` (empty when there is a warning).
 */
export function verdictTexts(verdict, version) {
  const warnings = [];
  if (verdict.versions.length) warnings.push(t('cmp.mixed_splits', { versions: verdict.versions.map((v) => `v${v}`).join(', ') }));
  if (verdict.folds.length) warnings.push(t('cmp.mixed_folds', { folds: verdict.folds.map(foldLabel).join(', ') }));
  verdict.stale.forEach((s) => warnings.push(tn('cmp.stale_version', s.n, { n: num(s.n), version: `v${s.version}` })));
  const same = warnings.length || version == null ? '' : t('cmp.same_data', { version: `v${version}` });
  return { warnings, same };
}

/**
 * The configuration of the compared columns: only the fields that differ, and a switch that shows every field.
 *
 * @param {object} p The options.
 * @param {string} p.id The id of the block (unique on the page).
 * @param {object[]} p.cols The compared runs or models.
 * @param {function(object): Node[]} p.head The nodes of a column header.
 * @param {function(object): Map<string, {label: string, value: string}>} p.fieldsOf The fields of a column.
 * @returns {HTMLElement|null} The block, or null when no column has a configuration field.
 */
export function configTable({ id, cols, head, fieldsOf }) {
  const rows = configDiff(cols, fieldsOf);
  if (!rows.length) return null;
  const differ = rows.filter((r) => !r.same).length;
  const lines = rows.map((r) => el('tr', { class: r.same ? 'cmp-same' : 'cmp-differs', hidden: r.same },
    el('th', { scope: 'row' }, r.label), ...r.values.map((v) => el('td', null, v))));
  const box = el('input', { type: 'checkbox', id: `${id}-all`, 'data-act': 'config-all' });
  box.addEventListener('change', () => { lines.forEach((tr_, i) => { tr_.hidden = rows[i].same && !box.checked; }); });
  return el('div', { class: 'cmp-config', id },
    el('div', { class: 'cmp-config-bar' },
      el('h4', { class: 'cmp-config-title' }, t('cmp.config')),
      el('span', { class: 'muted', role: 'status' }, differ ? tn('cmp.config_differs', differ, { n: num(differ) }) : t('cmp.config_same')),
      rows.length > differ ? el('label', { class: 'cmp-check', for: `${id}-all` }, box, el('span', null, tn('cmp.config_all', rows.length - differ, { n: num(rows.length - differ) }))) : null),
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table md-table cmp-config-table' },
      el('caption', { class: 'sr-only' }, t('cmp.config')),
      el('thead', null, el('tr', null, el('th', { scope: 'col' }, t('cmp.field')), ...cols.map((c) => el('th', { scope: 'col' }, ...head(c))))),
      el('tbody', null, ...lines))));
}
