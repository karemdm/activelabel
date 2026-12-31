// @ts-check
/* The Training step, the review of the new run (#957, folded under its steps since #4098): each training the run will queue with the values
 * its config.yaml will hold (the model's own defaults included), what to know before it starts, and the
 * config.yaml itself to download. The server's plan (`review` of POST /training/plan) gives everything. */
import { el, icon } from '../../shell/dom.js';
import { listSeparator, num, t, tr } from '../../shell/i18n.js';
import { modelFullName } from '../models/model_picker.js';
import { choiceName, paramName, paramValueText } from './run_format.js';

/** The settings shown for every training, in the order of the server's review (the ones the trainings differ in come first, see variedParams). */
export const REVIEW_PARAMS = ['lr', 'batch_size', 'optimizer', 'image_size', 'augmentation', 'epochs'];

/**
 * The text of one warning of the review: `{code, params}` from the server.
 * @param {{code: string, params?: object}} w The warning, as the server sends it.
 * @returns {string} The text of the warning.
 */
export function reviewWarning(w) {
  const p = w.params || {};
  if (w.code === 'double_compensation') return t('tr.double_compensation_some', p);
  if (w.code === 'licence') return t('tr.review_licence', { name: p.name, models: (p.models || []).join(listSeparator()) });
  if (w.code === 'few_val_images') return t('tr.alert.few_val_images', p);
  return tr(`tr.review_${w.code}`, w.code, p);
}

/**
 * How the review names the model of a training: as every other screen does (architecture and variant of the catalog),
 * not with the label the server sends.
 * @param {Array<{id: string}>} models The catalog of the dialog.
 * @returns {(child: {model: string, label: string}) => string} The name of the model of a training of the review.
 */
export const reviewModelName = (models) => (child) => {
  const spec = (models || []).find((m) => m.id === child.model);
  return spec ? modelFullName(spec) : child.label;
};

/**
 * What the run costs before and while it trains: the environment a first run installs, the time the plan estimates
 * and the weights it downloads.
 * @param {{exists?: boolean}|null|undefined} env The training environment (null until it answers).
 * @param {number|null|undefined} downloadMb Size of the weights the run downloads (0: none, null: not known).
 * @param {string} [time] The estimated time ('' without an estimate).
 * @returns {Array<[string, string]>} `[name, value]` pairs for the facts of the review; the environment only when it
 *   is missing, and an unknown download size only then (nothing is claimed before the environment answers).
 */
export function setupFacts(env, downloadMb, time = '') {
  const missing = !!env && env.exists === false;
  const facts = missing ? [[t('tr.review_env'), t('tr.review_env_missing')]] : [];
  if (time) facts.push([t('tr.review_time'), time]);
  if (downloadMb == null && missing) facts.push([t('tr.downloads'), t('tr.review_weights_unknown')]);
  else if (downloadMb != null && downloadMb > 0) facts.push([t('tr.downloads'), t('tr.review_weights_size', { mb: num(Math.round(downloadMb * 10) / 10) })]);
  return /** @type {Array<[string, string]>} */ (facts);
}

/**
 * The settings the trainings of a run differ in beyond REVIEW_PARAMS (the seed of replicas, a grid or random search over
 * another hyperparameter): without their column the rows of the table would look the same.
 *
 * @param {Array<{values?: object}>} children The trainings of the review.
 * @returns {string[]} The names of those settings, in the order they first appear.
 */
export const variedParams = (children) => [...new Set(children.flatMap((c) => Object.keys(c.values || {})))].filter((name) => !REVIEW_PARAMS.includes(name));

/** One cell of a training: its value, "(default)" when the model's own default is used. */
function cell(child, name) {
  if (!(name in child.params) && child.values && name in child.values) return el('td', null, paramValueText(name, child.values[name]));
  if (!(name in child.params)) return el('td', null, '–');
  const custom = name === 'augmentation' && child.augmentations.length ? `: ${child.augmentations.map(choiceName).join(listSeparator())}` : '';
  const text = `${paramValueText(name, child.params[name])}${custom}`;
  return el('td', null, child.defaults.includes(name) ? [text, ' ', el('span', { class: 'muted' }, t('tr.review_default'))] : text);
}

/**
 * One row of the trainings table.
 *
 * @param {*} child One training of the review.
 * @param {boolean} named Whether the table has the column of the training ids (a run of one training has none).
 * @param {(child: *) => string} nameOf The name of the model of a training.
 * @param {string[]} columns The settings shown, one column each.
 * @returns {HTMLElement} The row.
 */
function childRow(child, named, nameOf, columns) {
  const fold = child.fold == null ? '' : ` · ${t('ds.fold', { n: Number(child.fold) + 1 })}`;
  const model = `${nameOf(child)}${fold}`;
  return el('tr', null,
    named ? el('th', { scope: 'row' }, child.id) : null,
    named ? el('td', { class: 'tr-review-model' }, model) : el('th', { scope: 'row', class: 'tr-review-model' }, model),
    ...columns.map((name) => cell(child, name)));
}

/**
 * Save the config.yaml text as a file.
 * @param {string} text The text of the config.yaml.
 */
export function downloadYaml(text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/x-yaml;charset=utf-8' }));
  const a = el('a', { href: url, download: 'config.yaml', hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * The nodes of the review: the trainings table, the warnings and the download button.
 * @param {*} review The review of the server's plan.
 * @param {(child: *) => string} [nameOf] The name of the model of a training (the server's label by default).
 * @param {Array<[string, string]>} [facts] What the form chose that changes the result: `[name, value]` pairs.
 * @param {string[]} [notes] The warnings the form showed (a version whose labels changed since, #2304): the review
 *   repeats them before the server's own.
 * @returns {HTMLElement[]} The nodes.
 */
export function reviewNodes(review, nameOf = (child) => child.label, facts = [], notes = []) {
  const warnings = [...notes, ...(review.warnings || []).map(reviewWarning)];
  const children = review.children || [];
  const named = children.length > 1;
  const columns = [...variedParams(children), ...REVIEW_PARAMS];
  const defaults = children.some((c) => REVIEW_PARAMS.some((name) => name in c.params && c.defaults.includes(name)));
  return [
    el('h3', { class: 'section-title', id: 'tr-review-title' }, t('tr.review_title')),
    el('p', { class: 'muted' }, [t('tr.review_intro'), defaults ? t('tr.review_default_note') : ''].filter(Boolean).join(' ')),
    facts.length ? el('dl', { class: 'tr-review-facts' }, ...facts.flatMap(([name, value]) => [el('dt', null, name), el('dd', null, value)])) : null,
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table tr-review-table', 'aria-labelledby': 'tr-review-title' },
      el('thead', null, el('tr', null,
        named ? el('th', { scope: 'col' }, t('tr.review_training')) : null,
        el('th', { scope: 'col', class: 'tr-review-model' }, t('tr.model')),
        ...columns.map((name) => el('th', { scope: 'col' }, paramName(name))))),
      el('tbody', null, ...children.map((c) => childRow(c, named, nameOf, columns))))),
    warnings.length
      ? el('ul', { class: 'tr-warnings', 'data-testid': 'tr-review-warnings' }, ...warnings.map((text) => el('li', null, icon('warning', 14), el('span', null, text))))
      : el('p', { class: 'hint ok' }, t('tr.review_no_warnings')),
    el('p', null, el('button', { type: 'button', class: 'btn small', 'data-act': 'yaml', onclick: () => downloadYaml(review.config_yaml || '') }, icon('download', 16), t('tr.review_yaml'))),
  ];
}
