// @ts-check
/* The Training step, the detail of one run (#4105): a panel of the page beside the list on a wide screen and under it
 * on a narrow one, as the run card of the CL (run-list.js, run-detail.js), with its own address (`#training/run/3`).
 * It holds the run's labels and actions, its figures and examples, progress, the trainings of a grid and their
 * ranking, the curves, the results by part, what the training used and its configuration. The panel keeps its state
 * in one object (`d`) that each function receives; the step gives it what it cannot do alone. */
import { lineChart } from './line_chart.js';
import { showRunLog } from './run_log.js';
import { modelFullName } from '../models/model_picker.js';
import { metricName, startName } from '../common/names.js';
import { runLabels } from './run_labels.js';
import { enterRun, leaveRun, runAddress } from './run_address.js';
import { runSummary } from './run_summary.js';
import { openEvaluate } from '../models/model_evaluate_dialog.js';
import { partResults, replicasTable, toYaml } from './run_detail_tables.js';
import { appliedParams, choiceName, datasetText, deviceOf, downloadsText, durationOf, effectiveBatch, foldsDoneText, foldsNote, paramName, paramText, paramValueText, percentOf, phaseText, plain, reproducibilityRows, resumedNote, savable, tilingText } from './run_format.js';
import { jobMessage } from '../../integrations/tools.js';
import { api, jobFailure } from '../../shell/api.js';
import { confirmDialog, menuButton } from '../../shell/dialogs.js';
import { onLanguage } from '../../shell/language.js';
import { el, fill, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { copyText } from '../../shell/features.js';
import { LOCALE, fmtDateTime, fmtMetric, nf1, num, t, tn } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { scrollToNode } from '../../shell/motion.js';
import { toast, toastError } from '../../shell/toast.js';

/**
 * Saves the name, note and tags of the run and keeps the saved values.
 * @param {any} d The state of the run detail.
 * @param {object} fields The fields to save.
 * @returns {Promise<void>} Resolves when saved.
 */
async function saveLabels(d, fields) {
  const saved = await api('PATCH', `/projects/${d.projectId}/runs/${d.number}`, { json: fields });
  d.data = { ...d.data, name: saved.name, note: saved.note, tags: saved.tags };
  toast(t('rl.saved'), 'success', 2500);
  return d.data;
}

/**
 * A searched setting of a random search: its list, or its range and scale
 * @param {any} v The searched setting.
 * @returns {string} The text.
 */
function searchedText(v) {
  return Array.isArray(v) ? `[${v.map(paramText).join(', ')}]` : `${paramText(v.min)}–${paramText(v.max)}${v.scale === 'log' ? ' (log)' : ''}`;
}

/**
 * The settings the "What the training used" section already shows with the values really used
 * @param {any} r The run.
 * @param {string} key The setting.
 * @returns {boolean} True when it is shown there.
 */
function usedShown(r, key) {
  const su = r.setup || {};
  return (key === 'amp' && su.amp != null) || (key === 'resize' && !!r.resize) || (key === 'ema' && !!su.ema) || (key === 'grad_clip' && !!su.grad_clip)
    || (key === 'batch_size' && su.batch_size != null)   // the batch is said once, with the one asked when they differ (#2273)
    || ((key === 'seed' || key === 'deterministic') && (su.reproducibility || {})[key] != null);   // in "Reproducibility"
}

/**
 * Every hyperparameter the training started with, the catalog defaults included (the config keeps only what was set).
 * @param {any} r The run.
 * @returns {HTMLElement|null} The folded list, or null for a run made before it was recorded.
 */
function appliedBlock(r) {
  const applied = appliedParams(r.applied_params);
  if (!applied.length) return null;
  return el('details', { class: 'tr-yaml tr-applied' },
    el('summary', null, t('tr.applied')),
    el('dl', { class: 'tr-dl' }, ...applied.map(([k, v]) => el('div', { class: 'tr-kv' }, el('dt', null, paramName(k)), el('dd', null, paramValueText(k, v))))));
}

/**
 * The section with the configuration the run was asked for, or the error that stopped its reading.
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement} The section.
 */
function configBlock(d, r) {
  if (r.config_error) return el('section', { class: 'tr-section', 'aria-labelledby': 'trd-config' }, el('h3', { id: 'trd-config', class: 'section-title' }, t('tr.config')), d.configError(r));
  const c = r.config || {};
  const m = d.modelOf(c.model || r.model);
  const params = appliedParams(c.params).filter(([k]) => !usedShown(r, k));   // what "What the training used" says is not said twice (#2087)
  const grid = Object.entries(c.grid || {}).map(([k, v]) => [k, `[${v.map(paramText).join(', ')}]`]);
  grid.push(...Object.entries((c.search || {}).space || {}).map(([k, v]) => [k, searchedText(v)]));   // a random search (#968)
  const row = (k, v) => (v ? el('div', { class: 'tr-kv' }, el('dt', null, k), el('dd', null, v)) : null);
  const yaml = toYaml(c);
  return el('section', { class: 'tr-section', 'aria-labelledby': 'trd-config' },
    el('h3', { id: 'trd-config', class: 'section-title' }, t('tr.config')),
    el('dl', { class: 'tr-dl' },
      row(t('tr.model'), Array.isArray(c.models) && c.models.length > 1 ? c.models.map((id) => modelText(d, id)).join(', ') : m ? modelFullName(m) : c.model),
      row(t('tr.dataset'), [datasetText(r), c.dataset_fingerprint ? String(c.dataset_fingerprint).slice(0, 12) : ''].filter(Boolean).join(' · ')),   // the version once, with its fingerprint (#2087)
      row(t('tr.start'), startName(c.start || r.start)),
      row(t('tr.mode'), c.search ? t('tr.search_row', { mode: t('tr.mode_random'), trials: c.search.trials, seed: c.search.seed }) : c.mode === 'replicas' ? tn('tr.replicas_row', ((c.grid || {}).seed || []).length, { mode: t('tr.mode_replicas') }) : t(c.mode === 'grid' ? 'tr.mode_grid' : 'tr.mode_single')),
      row(t('tr.select_metric'), metricName(r.metric || c.metric || (m && m.default_metric) || '')),
      row(t('tr.duration'), durationOf(r)),
      row(t('tr.started'), r.started ? fmtDateTime(r.started) : '')),
    params.length || grid.length
      ? el('ul', { class: 'tr-chips', 'aria-label': t('tr.params') },
        ...params.map(([k, v]) => el('li', null, el('span', { class: 'muted' }, `${paramName(k)} `), paramValueText(k, v))),
        ...grid.map(([k, v]) => el('li', { class: 'grid' }, el('span', { class: 'muted' }, `${paramName(k)} `), v)))
      : null,
    appliedBlock(r),
    el('details', { class: 'tr-yaml' },
      el('summary', null, t('tr.yaml')),
      el('div', { class: 'tr-yaml-bar' },
        el('button', { type: 'button', class: 'btn small', 'data-act': 'copy', onclick: async () => { toast(t((await copyText(yaml)) ? 'tr.yaml_copied' : 'tr.yaml_failed'), 'info', 2500); } }, icon('copy', 14), t('tr.copy_yaml'))),
      el('pre', { class: 'tr-pre', tabindex: '0', role: 'region', 'aria-label': t('tr.yaml') }, yaml)));
}

/**
 * What the training really used, which may differ from what was asked (a halved batch, no mixed precision on the
 * CPU): recorded by the worker as `setup` (#529)
 * @param {any} r The run.
 * @returns {HTMLElement|null} The section, or null when nothing was recorded.
 */
function setupBlock(r) {
  const su = r.setup || {};
  const device = deviceLine(r);
  if (!Object.keys(su).length && !r.resize && !r.tiling && !r.downloads && !device) return null;
  const asked = ((r.config || {}).params || {}).batch_size;
  const batch = su.batch_size == null ? ''
    : asked != null && Number(asked) !== Number(su.batch_size) ? t('tr.setup_batch_asked', { used: num(su.batch_size), asked: num(asked) }) : num(su.batch_size);
  const row = (k, v) => (v ? el('div', { class: 'tr-kv' }, el('dt', null, k), el('dd', null, v)) : null);
  return el('section', { class: 'tr-section', 'aria-labelledby': 'trd-setup' },
    el('h3', { id: 'trd-setup', class: 'section-title' }, t('tr.setup')),
    el('dl', { class: 'tr-dl' },
      row(t('tr.device'), device),
      row(paramName('amp'), su.amp == null ? '' : t(su.amp ? 'tr.setup_amp_on' : 'tr.setup_amp_off')),
      row(paramName('batch_size'), batch),
      row(t('tr.setup_effective'), effectiveBatch(su)),
      row(paramName('ema'), su.ema ? t('tr.setup_ema_on') : ''),
      row(paramName('grad_clip'), su.grad_clip ? plain(su.grad_clip) : ''),
      row(t('tr.setup_sampling'), su.sampling && su.sampling !== 'uniform' ? choiceName(su.sampling) : ''),
      row(paramName('resize'), r.resize ? choiceName(r.resize) : ''),
      row(t('tr.setup_tiles'), tilingText(r.tiling)),
      row(t('tr.downloads'), downloadsText(r.downloads))));
}

/**
 * The device of a run on one line (#4104): the one the training used ("GPU 0 · NVIDIA RTX 3060"), or, for a run
 * that recorded no setup, the one the worker found.
 * @param {any} r The run.
 * @returns {string} The line; '' when it is not known.
 */
export function deviceLine(r) {
  const used = (r.setup || {}).device;
  if (!used) return deviceOf(r);
  const name = (r.device || {}).cuda && (r.device || {}).device_name;
  const text = used.startsWith('cuda') ? t('tr.device_gpu', { n: used.split(':')[1] || '0' })
    : used === 'mps' ? t('tr.device_mps') : used === 'cpu' ? t('tr.device_cpu') : used;
  return used.startsWith('cuda') && name ? `${text} · ${name}` : text;
}

/**
 * What repeats the run (#4104), closed: the seed, the deterministic mode, the software and the versions of the
 * packages it ran with.
 * @param {any} view The training shown (the run, or one training of a grid), whose setup is read.
 * @param {any} r The run, whose packages are read.
 * @returns {HTMLElement|null} The section, or null when nothing was recorded.
 */
function reproBlock(view, r) {
  const repro = reproducibilityRows((view.setup || {}).reproducibility, view.activelabel_version);
  const pkgs = Object.entries(r.packages || {}).map(([k, v]) => `${k} ${v}`).join(', ');
  if (!repro.length && !pkgs) return null;
  const row = (k, v) => el('div', { class: 'tr-kv' }, el('dt', null, k), el('dd', null, v));
  return el('details', { class: 'tr-section tr-repro', 'data-testid': 'tr-repro' },
    el('summary', { class: 'section-title' }, t('tr.repro_title')),
    el('dl', { class: 'tr-dl' }, ...repro.map(([k, v]) => row(k, v)),
      pkgs ? el('div', { class: 'tr-kv wide' }, el('dt', null, t('tr.packages')), el('dd', { class: 'tr-pkgs' }, pkgs)) : null));
}

/** The button that opens the log of the run (it is read while the run goes). */
function logButton(d, r) {
  return el('button', { type: 'button', class: 'btn small', 'data-act': 'log', onclick: (e) => showRunLog(d.projectId, r.number, () => isActiveJob(d.data), e.currentTarget) }, t('tr.log'));
}

/**
 * "Repeat ▾" (#4105): "Repeat run" and "Repeat with 5 seeds" in one menu, in every state of the run (#4624); a plain
 * "Repeat run" when it is the only one (a menu of one item is not offered).
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The menu or the button; null for a run whose configuration cannot be read.
 */
function repeatControl(d, r) {
  if (r.config_error) return null;
  const items = d.repeatItems(r);
  if (items.length < 2) return d.repeatButton(r);
  return menuButton('copy', t('tr.repeat_menu'), () => d.repeatItems(r), 'tr-repeat-menu', { text: `${t('tr.repeat_menu')} ▾` });
}

/**
 * Opens the evaluation dialog of Models with the model the run became (#4105): its test part, another version or
 * another part of it, or a task (#4204).
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @param {HTMLElement} trigger The button (it gets the focus back).
 * @returns {Promise<void>} Resolves once the dialog is open, or the model could not be read.
 */
async function evaluateModel(d, r, trigger) {
  let model;
  try { model = await api('GET', `/projects/${d.projectId}/models/${r.model_number}`); } catch (err) { toastError(err); return; }
  await openEvaluate({
    projectId: d.projectId, model, imported: false, trigger,
    onStart: async (body) => {
      try {
        await api('POST', `/projects/${d.projectId}/models/${r.model_number}/evaluation`, { json: body });
        toast(t('md.eval_started'), 'info', 4000);
      } catch (err) { toastError(err); }
    },
  });
}

/**
 * The model the run became and "Evaluate…", or "Save as model" while it is not one (the evaluation comes after).
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement[]} The controls (none for a run that cannot be saved).
 */
function modelControls(d, r) {
  if (!savable(r)) return [];
  if (!r.model_number) {
    return [el('button', { type: 'button', class: 'btn small primary', 'data-act': 'save', disabled: r.has_weights === false || d.ctx.weightless.has(r.number), onclick: () => d.saveModel(r, d.refresh) }, t('md.save'))];
  }
  return [
    el('a', { class: 'btn small tr-saved', href: '#models', 'data-act': 'model' }, icon('box', 14), t('md.saved_as', { n: r.model_number })),
    el('button', { type: 'button', class: 'btn small', 'data-act': 'evaluate', title: t('md.eval_tooltip'), onclick: (e) => evaluateModel(d, r, e.currentTarget) }, icon('check', 14), t('tr.evaluate')),
  ];
}

/**
 * The actions of the run in the header of its detail, as in the row's menu, for whoever works from the table
 * (#1106, #1772): the model it became and "Evaluate…" (or "Save as model"), "Resume", "Repeat ▾" and the log; while
 * it trains, "Pause" and "Cancel run" (#4105); once paused, canceled or failed, "Delete run" (#4624).
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The buttons.
 */
function actionsBlock(d, r) {
  if (isActiveJob(r)) return el('div', { class: 'tr-actions tr-detail-actions' }, d.pauseButton(r, d.refresh), d.cancelButton(r, d.refresh), repeatControl(d, r), logButton(d, r));
  if (!savable(r) && r.config_error) return el('div', { class: 'tr-actions tr-detail-actions' }, logButton(d, r));
  return el('div', { class: 'tr-actions tr-detail-actions' }, ...modelControls(d, r), r.config_error ? null : d.resumeButton(r, d.refresh), repeatControl(d, r), logButton(d, r), d.removeButton(r));
}

/**
 * The progress of a run that is active; for a failed run, the error.
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement} The block.
 */
function progressBlock(d, r) {
  if (!isActiveJob(r)) return el('div', null, r.status === 'failed' && d.runError(r) ? el('p', { class: 'tr-fail' }, icon('error', 16), el('span', null, d.runError(r))) : null, d.warningsBlock(r));
  const pct = percentOf(r);
  return el('div', { class: 'tr-live' },
    el('p', { class: 'tr-live-line' }, el('strong', null, phaseText(r)), r.message ? el('span', { class: 'muted' }, ` · ${jobMessage(r)}`) : null),
    pct != null ? el('progress', { class: 'tr-progress', max: '100', value: String(pct), 'aria-label': t('tr.progress_of', { n: r.number }) }) : null);
}

/** The name of a model by its id (the id itself when it left the catalog). */
function modelText(d, id) {
  const m = d.modelOf(id);
  return m ? modelFullName(m) : String(id);
}

/** A value of a grid column as the table shows it: a start and a model by their names, a parameter by its choice. */
function valueText(d, k, v) {
  return k === 'start' ? startName(v) : k === 'model' ? modelText(d, v) : paramValueText(k, v);
}

/** The heading of a grid column. */
const columnName = (k) => (k === 'start' ? t('tr.start') : k === 'model' ? t('tr.model') : paramName(k));

/** The label of one training of a grid: its values, and its fold. */
function childLabel(d, c) {
  const values = Object.entries(c.values || {}).map(([k, v]) => (k === 'model' ? valueText(d, k, v) : `${columnName(k)} ${valueText(d, k, v)}`)).join(', ');
  return [values, c.fold != null ? t('ds.fold', { n: Number(c.fold) + 1 }) : ''].filter(Boolean).join(' · ') || c.id;
}

/**
 * Shows one training of a run over folds, reading it; without an id, the run itself again.
 * @param {any} d The state of the run detail.
 * @param {string|null} id The training.
 * @returns {Promise<void>} Resolves when drawn.
 */
async function showChild(d, id) {
  if (!id) { d.childSel = null; d.childData = null; d.sig = ''; render(d); return; }
  try {
    d.childData = await api('GET', `/projects/${d.projectId}/runs/${d.number}/children/${id}`);
    d.childSel = id;
    d.sig = '';
    render(d);
  } catch (err) { toastError(err); }
}

/** The training whose curves and results are shown: the one chosen, else the one training now, else the best one.
 *  A run over the folds opens on the summary of its folds, not on its best fold (#1773). */
function shownChild(d, r) {
  if (d.childSel) return d.childSel;
  if (isActiveJob(r)) return r.current;
  return overFolds(r) ? null : r.best_child;
}

/** Whether a run trained every fold of a K-fold version (several trainings per combination). */
const overFolds = (r) => Number((r.results || {}).folds) > 1;

/** The button that shows the curves of one training, or the label that says they are shown (#336). */
function viewButton(d, r, id, label) {
  if (shownChild(d, r) === id) return el('span', { class: 'tr-badge tr-showing', 'data-act': 'showing' }, icon('chart', 14), t('tr.showing'));
  const home = isActiveJob(r) ? r.current : overFolds(r) ? null : r.best_child;
  return el('button', {
    type: 'button', class: 'btn small', 'data-act': 'show-curves', 'aria-label': t('tr.show_curves_of', { name: label }),
    onclick: () => showChild(d, id === home ? null : id) }, t('tr.show_curves'));
}

/** A mean with its sample deviation, or '—'. */
const spreadText = (mean, sd) => (mean == null ? '—' : sd == null ? fmtMetric(mean) : `${fmtMetric(mean)} ± ${fmtMetric(sd)}`);

/**
 * The folds of a K-fold run with one combination (#1773): validation and test of each fold side by side, and their
 * mean and sample deviation in the last row.
 *
 * @param {object} d The dialog's state.
 * @param {object} r The run.
 * @param {object} row The one row of its ranking.
 * @param {string} metric The metric of the values.
 * @returns {HTMLElement} The table.
 */
function foldsTable(d, r, row, metric) {
  const kids = r.children || [];
  const scores = row.scores || {};
  const tests = row.test_scores || {};
  const hasTest = Object.keys(tests).length > 0;
  const value = (map, id) => (id in map ? fmtMetric(map[id]) : '—');
  const rows = (row.children || []).map((id) => {
    const c = kids.find((x) => x.id === id) || { id };
    return el('tr', { class: id === r.best_child ? 'best' : null },
      el('th', { scope: 'row' }, c.fold != null ? t('ds.fold', { n: Number(c.fold) + 1 }) : id),
      explained(el('td', { class: 'num' }, id in scores ? value(scores, id) : el('span', { class: 'muted' }, phaseText(c))), c.error),
      hasTest ? el('td', { class: 'num' }, value(tests, id)) : null,
      el('td', null, c.status && c.status !== 'queued' ? viewButton(d, r, id, childLabel(d, c)) : null));
  });
  const count = foldsDoneText(Object.keys(scores).length, (row.children || []).length);   // folds that failed (#1947)
  const total = el('tr', { class: 'tr-folds-mean' },
    el('th', { scope: 'row' }, t(row.std == null ? 'tr.folds_mean_only' : 'tr.folds_mean'),
      count ? el('span', { class: 'muted', 'data-testid': 'tr-folds-done' }, ` (${count})`) : null),
    el('td', { class: 'num' }, el('strong', null, spreadText(row.mean, row.std))),
    hasTest ? el('td', { class: 'num' }, el('strong', null, spreadText(row.test_mean, row.test_std))) : null,
    el('td'));
  return el('table', { class: 'tr-table tr-rank', 'aria-labelledby': 'trd-children' },
    el('thead', null, el('tr', null,
      el('th', { scope: 'col' }, t('tr.fold_col')),
      el('th', { scope: 'col' }, `${metricName(metric)} · ${t('tr.val').toLowerCase()}`),
      hasTest ? el('th', { scope: 'col' }, `${metricName(metric)} · ${t('tr.test').toLowerCase()}`) : null,
      el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, t('tr.curves'))))),
    el('tbody', null, ...rows, total));
}

/**
 * The list of the trainings of a run over folds, with their results; null for a single training.
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The block.
 */
function trainingsBlock(d, r) {
  const kids = r.children || [];
  if (!kids.length) return null;
  const res = r.results || {};
  /* replicas (#965) are one combination: each seed is listed with its value, their summary is in its own section */
  const replicas = (r.config || {}).mode === 'replicas';
  const ranked = replicas ? null : res.ranking;
  const metric = r.selection || (r.config && r.config.metric) || res.metric || '';   // #2598
  const names = Object.keys(kids[0].values || {});
  const perCombo = replicas ? kids.filter((c) => (c.values || {}).seed === (kids[0].values || {}).seed).length : kids.filter((c) => c.combo === kids[0].combo).length;
  const sized = names.includes('model') && !!ranked;   // models compared: their size in millions of parameters
  const rankedBy = (ranked && res.selection) || metric;   // several regression targets: their normalized error (#885)
  const viewBtn = (id, label) => viewButton(d, r, id, label);
  const hasTest = !!ranked && ranked.some((row) => row.test_mean != null);
  const head = el('tr', null,
    el('th', { scope: 'col' }, '#'),
    ...names.map((k) => el('th', { scope: 'col' }, columnName(k))),
    sized ? el('th', { scope: 'col' }, t('tr.params_m')) : null,
    perCombo > 1 ? el('th', { scope: 'col' }, t('tr.per_fold')) : null,
    el('th', { scope: 'col' }, ranked && perCombo > 1 ? t('tr.mean_std', { m: metricName(rankedBy) }) : metricName(rankedBy)),
    hasTest ? el('th', { scope: 'col' }, t('tr.test_mean_std', { m: metricName(metric) })) : null,
    el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, t('tr.curves'))));
  let rows;
  if (ranked) {
    rows = ranked.map((row) => {
      const ids = row.children || [];
      const scores = row.scores || {};
      const pick = ids.filter((id) => id in scores).sort((a, b) => scores[b] - scores[a])[0] || null;
      const entry = kids.find((c) => c.id === (pick || ids[0])) || { values: row.values };
      const failed = ids.map((id) => kids.find((c) => c.id === id)).filter((c) => c && c.status === 'failed');
      const mean = row.mean == null ? '—' : perCombo > 1 ? spreadText(row.mean, row.std) : fmtMetric(row.mean);
      return el('tr', { class: row.combo === res.best_combo ? 'best' : null },
        el('th', { scope: 'row' }, row.mean == null ? '—' : String(row.rank)),
        ...names.map((k) => el('td', null, valueText(d, k, (row.values || {})[k] ?? (k === 'model' ? row.model : undefined)))),
        sized ? el('td', { class: 'num muted' }, row.params_m == null ? '—' : nf1.format(row.params_m)) : null,
        perCombo > 1 ? el('td', { class: 'muted' }, ids.map((id) => (id in scores ? fmtMetric(scores[id]) : '—')).join(' · ')) : null,
        explained(el('td', { class: 'num' },
          el('strong', null, mean), failed.length ? el('span', { class: 'tr-fail-note' }, ` ${tn('tr.failed_n', failed.length)}`) : null), failed.length ? failed.map((c) => c.error).join('\n') : null),
        hasTest ? el('td', { class: 'num' }, spreadText(row.test_mean, perCombo > 1 ? row.test_std : null)) : null,
        el('td', null, pick ? viewBtn(pick, childLabel(d, entry)) : null));
    });
  } else {
    rows = kids.map((c, i) => el('tr', { class: c.id === r.current ? 'current' : null },
      el('th', { scope: 'row' }, String(i + 1)),
      ...names.map((k) => el('td', null, valueText(d, k, (c.values || {})[k]))),
      perCombo > 1 ? el('td', null, t('ds.fold', { n: Number(c.fold) + 1 })) : null,
      explained(el('td', { class: 'num' }, c.best && c.best.value != null ? fmtMetric(c.best.value) : el('span', { class: 'muted' }, phaseText(c))), c.error),
      el('td', null, c.status !== 'queued' ? viewBtn(c.id, childLabel(d, c)) : null)));
  }
  /* a grid cut short (canceled, or stopped by a failure that would repeat in every training): the ranking is partial */
  const stopped = r.stopped_at ? kids.find((c) => c.id === r.stopped_at) : null;
  const notStarted = kids.filter((c) => c.status === 'skipped').length;
  const folds = ranked && ranked.length === 1 && perCombo > 1 && !replicas;   // a plain K-fold run: its folds, not a ranking of one row
  return el('section', { class: 'tr-section', 'aria-labelledby': 'trd-children' },
    el('h3', { id: 'trd-children', class: 'section-title' }, folds ? t('tr.folds_title') : ranked ? t('tr.ranking') : t('tr.trainings_title'),
      res.partial ? el('span', { class: 'tr-badge partial', 'data-testid': 'tr-partial' }, icon('warning', 14), t('tr.partial')) : null),
    el('p', { class: 'muted tr-note' }, folds ? t('tr.folds_help', { k: perCombo }) : ranked ? t(perCombo > 1 ? 'tr.ranking_help_folds' : 'tr.ranking_help', { k: perCombo }) : tn('tr.trainings', kids.length)),
    perCombo > 1 ? el('p', { class: 'muted tr-note', 'data-testid': 'tr-folds-note' }, icon('info', 14), ` ${foldsNote(Object.keys(res.test || {}).length > 0, res.fold_epoch === 'last')}`) : null,
    res.partial ? el('p', { class: 'tr-note', 'data-testid': 'tr-partial-help' }, t('tr.partial_help')) : null,
    stopped ? el('p', { class: 'tr-form-error', role: 'status', 'data-testid': 'tr-stopped' }, icon('error', 16),
      el('span', null, tn('tr.stopped_at', notStarted, { name: childLabel(d, stopped), n: notStarted }), stopped.error ? ` ${jobFailure(stopped)}` : '')) : null,
    /* the heading names the table: no caption repeating it (#1773) */
    el('div', { class: 'tr-table-wrap' }, folds ? foldsTable(d, r, ranked[0], metric) : el('table', { class: 'tr-table tr-rank', 'aria-labelledby': 'trd-children' },
      el('thead', null, head), el('tbody', null, ...rows))));
}

/**
 * The note that says which training the page shows; null for a single training.
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The note.
 */
function viewingNote(d, r) {
  const kids = r.children || [];
  if (!kids.length) return null;
  const id = shownChild(d, r);
  if (!id && overFolds(r)) return el('p', { class: 'tr-viewing muted', 'data-testid': 'tr-folds-pick' }, icon('chart', 16), el('span', null, t('tr.folds_pick', { button: t('tr.show_curves') })));
  const c = kids.find((x) => x.id === id);
  if (!c) return null;
  const key = d.childSel ? 'tr.viewing' : isActiveJob(r) ? 'tr.viewing_current' : 'tr.viewing_best';
  return el('p', { class: 'tr-viewing' }, icon('chart', 16), el('span', null, t(key, { name: childLabel(d, c) })),
    d.childSel ? el('button', { type: 'button', class: 'btn small', onclick: () => showChild(d, null) }, t(isActiveJob(r) ? 'tr.view_current' : overFolds(r) ? 'tr.view_folds' : 'tr.view_best')) : null);
}

/**
 * The curves of the run per epoch; null while it has no metrics.
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The block.
 */
function chartsBlock(d, r) {
  const rows = r.metrics || [];
  if (!rows.length) return null;
  const c = r.config || {};
  const m = d.modelOf(c.model || r.model);
  const metric = r.selection || c.metric || (r.results && r.results.metric) || (m && m.default_metric) || '';   // #2598
  const keyOf = rows.some((x) => `val_${metric}` in x) ? `val_${metric}` : Object.keys(rows[rows.length - 1]).find((k) => k.startsWith('val_') && k !== 'val_loss');
  const bestRow = [...rows].reverse().find((x) => x.best);
  const best = (r.results && r.results.best_epoch) || (r.best && r.best.epoch) || (bestRow && bestRow.epoch) || null;
  const pts = (k) => rows.filter((x) => x[k] != null).map((x) => [x.epoch, x[k]]);
  const loss = lineChart({ title: t('tr.chart_loss'), series: [{ name: t('tr.train'), points: pts('train_loss') }, { name: t('tr.val'), points: pts('val_loss') }], best, tableKey: 'loss' });
  const score = keyOf ? lineChart({ title: `${metricName(keyOf.slice(4))} (${t('tr.val').toLowerCase()})`, series: [{ name: metricName(keyOf.slice(4)), points: pts(keyOf) }], best, tableKey: 'score' }) : null;
  /* the learning rate at the end of each epoch, as the schedule and the warmup set it (#529): a run of one epoch with a cosine
     schedule ends near zero, so the title says when it is read (#2521) */
  /* learning rates are small numbers: plain decimals (0,0005) read the same in every language; scientific notation lost its minus sign (#2273) */
  const small = new Intl.NumberFormat(LOCALE, { maximumSignificantDigits: 2, maximumFractionDigits: 8 });
  const lr = pts('lr').length ? lineChart({ title: t('tr.chart_lr'), series: [{ name: paramName('lr'), points: pts('lr') }], label: (v) => small.format(v), tableKey: 'lr' }) : null;
  const csv = `/api/projects/${d.projectId}/runs/${d.number}/metrics.csv?lang=${LOCALE.slice(0, 2)}${d.childSel ? `&child=${encodeURIComponent(d.childSel)}` : ''}`;
  return el('section', { class: 'tr-section', 'aria-labelledby': 'trd-curves' },
    el('div', { class: 'rl-head' }, el('h3', { id: 'trd-curves', class: 'section-title' }, t('tr.curves')),
      el('a', { class: 'btn small', id: 'trd-metrics-csv', href: csv, download: '' }, icon('download', 16), t('rt.csv'))),
    curveBeforeNorm(r, rows, keyOf),
    el('div', { class: 'tr-charts' }, loss, score, lr));
}

/**
 * The note of a regression run made before the normalized error (#3389): its results and the list are in the normalized
 * error, but its history only has the error in the unit of the targets, so the curve says so.
 * @param {any} r The run.
 * @param {any[]} rows The metrics of each epoch.
 * @param {string|undefined} keyOf The key of the curve drawn.
 * @returns {HTMLElement|null} The note, or null when the curve is of the value the results are in.
 */
function curveBeforeNorm(r, rows, keyOf) {
  const selection = (r.results && r.results.selection) || '';
  if (!keyOf || !/_norm$/.test(selection) || rows.some((x) => `val_${selection}` in x)) return null;
  return el('p', { class: 'muted tr-note', id: 'trd-curve-before-norm' }, t('tr.curve_before_norm', { curve: metricName(keyOf.slice(4)), metric: metricName(selection) }));
}

/**
 * The results of the run on its validation and test images; null without results.
 * @param {any} d The state of the run detail.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The block.
 */
function resultsBlock(d, r) {
  const res = r.results;
  if (!res) return null;
  const parts = ['val', 'test'].filter((k) => res[k] && typeof res[k] === 'object');
  if (!parts.length) return null;
  if (!parts.includes(d.part)) d.part = parts[0];
  const pick = parts.length > 1
    ? el('div', { class: 'seg tr-seg', role: 'radiogroup', 'aria-label': t('tr.results') },
      ...parts.map((k) => {
        const input = el('input', { type: 'radio', name: 'trd-part', id: `trd-part-${k}`, value: k, class: 'sr-only', checked: d.part === k, onchange: () => { d.part = k; d.sig = ''; render(d); } });
        return el('label', { for: input.id, class: 'seg-opt' }, input, k === 'val' ? t('tr.val') : t('tr.test'));
      }))
    : null;
  return el('section', { class: 'tr-section', 'aria-labelledby': 'trd-results' },
    el('h3', { id: 'trd-results', class: 'section-title' }, t('tr.results')),
    res.best_epoch != null ? el('p', { class: 'muted' }, t('tr.best_summary', { best: res.best_epoch, n: res.epochs_run != null ? res.epochs_run : res.best_epoch }), res.stopped_early ? ` ${t('tr.stopped_early')}` : '') : null,
    d.part === 'val' ? curveNote(res) : null,
    pick, partResults(res[d.part], res.selection));
}

/**
 * The note that says why the mAP of the Results is not the one of the curve at the best epoch (#3266): the Results are
 * scored by the evaluation every family shares (COCO), the curve by the validation of the training.
 *
 * @param {any} res The results of the run.
 * @returns {HTMLElement|null} The note, or null when the results carry no second set of numbers.
 */
function curveNote(res) {
  const own = res.map_source === 'coco' && res.val && res.val.ultralytics;
  if (!own || typeof own.map50_95 !== 'number') return null;
  return el('p', { class: 'muted', 'data-testid': 'trd-curve-note' }, t('tr.curve_note', { map50: fmtMetric(own.map50), map5095: fmtMetric(own.map50_95) }));
}

/**
 * Draws the whole detail of the run from the data read.
 * @param {any} d The state of the run detail.
 */
function render(d) {
  const r = d.data;
  const view = d.childSel && d.childData ? { ...d.childData, number: r.number } : r;
  /* a run over the folds opens on its folds: the curves and results of one fold show once it is chosen (#1773) */
  const own = d.childSel || isActiveJob(r) || !overFolds(r);
  const s = JSON.stringify(r) + d.part + (d.childSel ? JSON.stringify(d.childData) : '') + (d.version ? d.version.version : '');
  if (s === d.sig) return;
  d.sig = s;
  if (d.labels) d.labels.update(r);
  else d.labels = runLabels({ run: r, save: (fields) => saveLabels(d, fields) });
  const c = r.config || {};
  const m = d.modelOf(c.model || r.model);
  const metric = r.selection || c.metric || (r.results && r.results.metric) || (m && m.default_metric) || '';
  const top = d.body.scrollTop;
  d.keepFocus(d.body, () => fill(d.body,
    el('div', { class: 'tr-detail-head' },
      /* the title takes the focus when the panel opens; ↑ ↓ Home End on it go to the run before or after (#4105) */
      el('h2', { id: 'trd-title', class: 'tr-detail-title', tabindex: '-1', title: t('tr.detail_keys'), onkeydown: (e) => d.step(d.number, e) }, t('tr.detail_title', { n: r.number })),
      d.badge(r),
      actionsBlock(d, r),   // the actions of the run sit in its header, not under its labels (#2273)
      el('button', { type: 'button', class: 'icon-btn', 'data-act': 'close', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => leaveRunDetail(false) }, icon('close', 18))),
    d.labels.node, progressBlock(d, r), resumedBlock(r), d.alertsBlock(r), own ? runSummary(view, metric, d.version, d.ctx.project) : null,
    trainingsBlock(d, r), replicasTable((r.results || {}).replicas), viewingNote(d, r), own ? chartsBlock(d, view) : null, own ? resultsBlock(d, view) : null, setupBlock(view), configBlock(d, r), reproBlock(view, r)));
  d.body.scrollTop = top;
  const text = phaseText(r);
  if (text !== d.lastLive) { d.lastLive = text; d.live.textContent = text; }
}

/**
 * The dataset version the run trained on, read once (its split and the examples of each class, #4105).
 * @param {any} d The state of the run detail.
 * @returns {Promise<void>} Resolves when kept (a version that cannot be read is left out).
 */
async function readVersion(d) {
  const number = d.data && d.data.dataset;
  if (number == null || (d.version && d.version.version === number) || d.versionAsked === number) return;
  d.versionAsked = number;
  try {
    const versions = (await api('GET', `/projects/${d.projectId}/datasets`)).versions || [];
    d.version = versions.find((v) => v.version === number) || null;
  } catch (err) { d.version = null; }
}

/**
 * The note of a run that stopped and went on (#4161): where it went on from.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The note; null for a run that never went on.
 */
function resumedBlock(r) {
  const text = resumedNote(r);
  return text ? el('p', { class: 'muted tr-note tr-resumed-note' }, text) : null;
}

/** The runs being deleted from this page (#4161, as the CL's run-clear.js): their 404 closes the detail without a failure. */
const discarded = new Set();

/**
 * Says that a run is being deleted, so the detail that reads it once more closes without saying it failed.
 * @param {number} number The number of the run.
 */
export function discardRun(number) {
  discarded.add(number);
}

/**
 * Reads the run, and the training chosen, from the server and draws them.
 * @param {any} d The state of the run detail.
 * @returns {Promise<any>} Resolves when drawn.
 */
async function read(d) {
  try {
    d.data = await api('GET', `/projects/${d.projectId}/runs/${d.number}`);
    if (d.childSel) d.childData = await api('GET', `/projects/${d.projectId}/runs/${d.number}/children/${d.childSel}`);
    await readVersion(d);
  } catch (err) {
    if (err.status === 404 || !d.data) {
      if (current === d) leaveRunDetail(false, true);
      if (!(err.status === 404 && discarded.delete(d.number))) toastError(err);   // a run deleted here is gone, not failed
      return false;
    }
  }
  if (!d.node.isConnected) return false;
  render(d);
  return isActiveJob(d.data);
}

/** The detail shown, null when none is: one at a time. @type {any} */
let current = null;

/**
 * The run whose detail is shown.
 * @returns {number|null} Its number, or null when no detail is open.
 */
export const openedRun = () => (current ? current.number : null);

/**
 * Takes the detail away: its reading stops, the list gets the width back and reads the runs again.
 * @param {any} d The state of the run detail.
 */
function drop(d) {
  d.poller.stop();
  d.node.remove();
  if (d.host.parentElement) d.host.parentElement.classList.remove('has-detail');
  if (current === d) current = null;
}

/**
 * Asks before the name, tags or note with unsaved text are lost (#2350).
 * @param {any} d The state of the run detail.
 * @returns {Promise<boolean>} True when the detail may close.
 */
function mayLeave(d) {
  if (!(d.labels && d.labels.dirty())) return Promise.resolve(true);
  return confirmDialog({ title: t('discard.title'), text: t('discard.text'), confirmLabel: t('discard.confirm'), cancelLabel: t('discard.keep') }).then(Boolean);
}

/**
 * Closes the detail shown (its X, Back, another address): asks first while the labels hold unsaved text.
 * @param {boolean} fromAddress Whether the address already left the run (Back, a link): it is not moved again.
 * @param {boolean} [force] Close without asking (the run is gone).
 * @returns {Promise<boolean>} True when it closed (also when none was open).
 */
export async function leaveRunDetail(fromAddress, force = false) {
  const d = current;
  if (!d) return true;
  if (!force && !(await mayLeave(d))) return false;
  if (current !== d) return true;
  drop(d);
  if (!fromAddress) leaveRun(d.number, d.linked);
  d.load(true);
  const row = document.querySelector(`tr[data-key="${d.number}"] .rt-open`);
  if (row && !fromAddress) /** @type {HTMLElement} */ (row).focus();
  return true;
}

/** Closes the detail at once, its address left as it is (a new run opens over it, #2966). */
export function closeRunDetail() {
  if (current) drop(current);
}

/**
 * Moves the focus to the title of the detail; a title in the lower half of the window is scrolled to the top, so its
 * figures are seen (the CL's run-list.js `showCard`).
 * @param {any} d The state of the run detail.
 * @param {string} section The id of a heading to show instead.
 */
function focusDetail(d, section) {
  const heading = section ? d.node.querySelector(`#${section}`) : null;
  const target = /** @type {HTMLElement|null} */ (heading || d.node.querySelector('#trd-title'));
  if (!target) return;
  if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus(); return; }   // focusing the heading also scrolls to it
  target.focus({ preventScroll: true });
  if (target.getBoundingClientRect().top > window.innerHeight / 2) scrollToNode(target);
}

/**
 * Opens the detail of a run in its panel of the page and keeps it up to date while the run is going. With a detail
 * open, the other run takes its place and its address replaces the one in the history (a run chosen is not a step of
 * the history: Back closes the detail).
 * @param {object} env What the Training step gives the detail: `host` (the box beside the list), `ctx`, `projectId`,
 *   `modelOf`, `load`, `step` (the arrows on its title) and the blocks and actions it shares with the rows
 *   (`configError`, `warningsBlock`, `alertsBlock`, `runError`, `repeatButton`, `repeatItems`, `pauseButton`,
 *   `cancelButton`, `resumeButton`, `saveModel`, `badge`, `keepFocus`).
 * @param {number} number The run.
 * @param {string} [section] The id of the heading to show first (the alerts badge of a row opens the detail at the alerts).
 * @param {{focus?: boolean}} [how] `focus: false` leaves the focus where it is (the arrows on the list).
 * @returns {Promise<boolean>} True when the detail opened; false when the unsaved labels of the one open were kept.
 */
export async function openRunDetail(env, number, section = '', how = {}) {
  const before = current;
  if (before && before.number === number) { focusDetail(before, section); return true; }
  if (before && !(await mayLeave(before))) return false;
  const body = el('div', { class: 'tr-detail' });
  const live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  const node = el('section', { class: 'tr-run-detail', 'aria-labelledby': 'trd-title', 'data-run': String(number) }, body, live);
  /* data: the run as the server sends it; labels: the name, tags and note, kept across redraws so a poll does not
     erase an open form; childSel and childData: the training of a grid whose curves and results are shown (null: the run's own) */
  const d = { ...env, number, body, live, node, data: null, version: null, versionAsked: null, sig: '', part: null, lastLive: '', labels: null, childSel: null, childData: null, refresh: () => {}, linked: false, poller: null };
  if (before) {
    drop(before);
    d.linked = before.linked;
    window.history.replaceState(null, '', runAddress(number));
  } else d.linked = enterRun(number);   // the detail has its own address (#2304)
  current = d;
  d.poller = poll(() => read(d), { every: 2000, node });
  d.refresh = () => d.poller.start();
  /* the metric names join words ("Accuracy · val") and the numbers carry the separators of the language: drawn again */
  onLanguage(node, () => { d.sig = ''; if (d.data) render(d); });
  fill(env.host, node);
  if (env.host.parentElement) env.host.parentElement.classList.add('has-detail');   // the list and the detail share the row
  fill(body, el('p', { class: 'muted' }, t('common.loading')));
  await d.refresh();
  if (current === d && how.focus !== false) focusDetail(d, section);
  return true;
}
