// @ts-check
/* Step 5, Training: the runs of the project (list, progress, charts, detail), the new-run dialog (family,
 * architecture and size of the model, hyperparameters, grid search), comparing the chosen runs and saving a run as a model. */
import { compareBar, compareTable, isBestFold, mapSource } from '../models/compare.js';
import { configFields } from '../models/compare_config.js';
import { allTags, filterRuns, runStats, runsTable, updateRunCells } from './runs_table.js';
import { compareCurves } from './run_curves.js';
import { modelName } from '../models/model_picker.js';
import { metricName } from '../common/names.js';
import { staleCount } from '../datasets/split_math.js';
import { openNewRun } from './new_run.js';
import { openRunDetail } from './run_detail.js';
import { REPLICAS } from './new_run_replicas.js';
import { fmtDuration } from '../../shell/duration.js';
import { fmtScore, fmtVal, foldsNote, percentOf, phaseText } from './run_format.js';
import { api } from '../../shell/api.js';
import { menuButton, once } from '../../shell/dialogs.js';
import { add, el, fill, icon, redraw } from '../../shell/dom.js';
import { LOCALE, decimalSign, listSeparator, runName, num, t, tn, tr } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toastError } from '../../shell/toast.js';
import { emptyState } from '../../shell/widgets.js';
import { cancelButton, cancelRun, removeRun, repeatButton, repeatRun, replicasButton, resumeRun, saveModel } from './training_actions.js';
import { createTrainingState } from './training_state.js';

/** @typedef {import('./training_state.js').TrainingState} TrainingState */
/** @typedef {import('./training_state.js').TrainingPage} TrainingPage */
/** The number of the run whose "Save as model" is the training screen's one primary action (#336): the newest
 *  finished run that is not saved yet and still has its weights (`weightless` holds the runs whose weights are known
 *  to be gone). Null when there is none: then "New run" is the primary. */
export function leadRun(runs, weightless = new Set()) {
  const ready = runs.filter((r) => r.status === 'done' && !r.model_number && r.has_weights !== false && !weightless.has(r.number));
  return ready.length ? Math.max(...ready.map((r) => r.number)) : null;
}

/**
 * The Training step: the runs of the project (cards or table, progress, comparison), the new-run and detail dialogs,
 * and saving a run as a model.
 * @param {object} page What the project page gives each step (`ctx`, `projectId`, `renderStepper`, ...).
 * @returns {object} The panel: its `node` and the functions the page calls (`mount`, `show`, `refresh`, `startWith`, `count`).
 */
export function trainingPanel(page) {
  const state = createTrainingState(page, () => draw(state));
  state.poller = poll(() => read(state), { every: 2000, tries: Infinity });
  state.load = (isQuiet = false) => { state.quiet = isQuiet; return state.poller.start(); };
  // ---------------------------------------------------------------- new run dialog
  /* The new-run dialog. `version`: the dataset version proposed first; `preset`: the configuration of a run to
     repeat (#327), with its `number` and `device`, whose values fill the form */
  state.newRunEnv = { ensureCatalog: () => ensureCatalog(state), ctx: state.ctx, get catalog() { return state.catalog; }, projectId: state.projectId, load: state.load, node: state.node };
  assemblePanel(state);
  return state.panel;
}

/**
 * Builds the panel's nodes and gives the page its functions (`mount`, `show`, `refresh`, `count`, `startWith`).
 *
 * @param {TrainingState} state The panel's state.
 */
function assemblePanel(state) {
  state.openNew = (trigger, version = null, preset = null) => openNewRun(state.newRunEnv, trigger, version, preset);
  // ---------------------------------------------------------------- run detail
  /* `section`: the id of the heading to show first (the alerts badge of a card opens the details at the alerts) */
  state.openDetail = (number, section = '') => openRunDetail({
    ctx: state.ctx, projectId: state.projectId, modelOf: state.modelOf, load: state.load, configError: state.configError, warningsBlock: (r) => warningsBlock(state, r), alertsBlock: (r) => alertsBlock(state, r), runError: state.runError, repeatButton: (r) => repeatButton(state, r), replicasButton: (r) => replicasButton(state, r), cancelButton: (r, onDone) => cancelButton(state, r, onDone), saveModel: (r, onSaved) => saveModel(state, r, onSaved), badge: (r) => badge(state, r), keepFocus: (container, redraw) => keepFocus(state, container, redraw),
  }, number, section);
  // ---------------------------------------------------------------- assemble
  state.newBtn = el('button', { type: 'button', class: 'btn primary', id: 'tr-new', onclick: once(() => state.openNew(state.newBtn)) }, icon('plus', 16), t('tr.new'));
  add(state.node,
    el('div', { class: 'ds-head' },
      el('div', null, el('h2', { id: 'h-training', class: 'sr-only' }, t('step.training')), el('p', { class: 'muted' }, t('tr.intro'))),
      state.newBtn),
    state.announcer,
    state.statsBox,
    state.toolbar,
    state.cmpBarBox,
    state.tableBox,
    state.cmpBox);
  state.panel.mount = () => state.load();
  state.panel.show = () => state.load(true);
  /** Step 4 sends the person here with a dataset version to train on. */
  state.panel.startWith = (version) => state.openNew(state.newBtn, version);
  /** The project changed (its task type may have): the models on offer and their names are asked again. */
  state.panel.refresh = () => {
    state.catalog = null;
    state.tableSig = '';
    state.statsSig = '';
    if (state.panel.mounted) state.load(true);
  };
  /** Run counts for the step's status line, before the panel is opened. */
  state.panel.count = async () => {
    try {
      state.runs = (await api('GET', `/projects/${state.projectId}/runs`)).runs || [];
      state.ctx.runs = state.runs;
      state.ctx.runCount = state.runs.length;
      state.ctx.runActive = state.runs.filter(isActiveJob).length;
      state.renderStepper();
    } catch (err) { /* the status stays "no runs" */ }
  };
}

// ---- small helpers
/**
 * Reads the training catalog of the project's task once and returns it.
 *
 * @param {TrainingState} state The panel's state.
 */
async function ensureCatalog(state) {
  if (!state.catalog) state.catalog = await api('GET', `/training/catalog?type=${encodeURIComponent(state.ctx.project.task)}`);
  return state.catalog;
}
/**
 * The status badge of a run: a glyph and the phase.
 *
 * @param {TrainingState} state The panel's state.
 */
function badge(state, r) {
  const glyph = r.status === 'done' ? icon('check', 14) : r.status === 'failed' ? icon('error', 14) : r.status === 'cancelled' ? icon('close', 14) : el('span', { class: 'tr-dot', 'aria-hidden': 'true' });
  return el('span', { class: `tr-badge ${r.status}` }, glyph, phaseText(r));
}
/**
 * keeps the keyboard focus on the same button when a card or the detail is redrawn
 *
 * @param {TrainingState} state The panel's state.
 */
function keepFocus(state, container, redraw) {
  const a = /** @type {HTMLElement|null} */ (document.activeElement);
  const act = a && container.contains(a) && a.dataset ? a.dataset.act : null;
  redraw();
  if (act) {
    const again = container.querySelector(`[data-act="${act}"]`);
    if (again) again.focus();
  }
}
/**
 * Tells screen readers a run's new status, but not its first one unless it is active.
 *
 * @param {TrainingState} state The panel's state.
 */
function announce(state, r) {
  const text = phaseText(r);
  if (state.lastText.get(r.number) === text) return;
  const first = !state.lastText.has(r.number);
  state.lastText.set(r.number, text);
  if (!first || isActiveJob(r)) state.announcer.textContent = `${t('tr.run_n', { n: r.number })}: ${text}`;
}
/**
 * The list of a run's warnings, or null when it has none.
 *
 * @param {TrainingState} state The panel's state.
 */
function warningsBlock(state, r) {
  const list = (r.warnings || []).map(state.warningText).filter(Boolean);
  return list.length
    ? el('ul', { class: 'tr-warnings', 'aria-label': t('tr.warnings') }, ...list.map((w) => el('li', null, icon('warning', 14), el('span', null, w))))
    : null;
}
/**
 * The button that opens a run's details at its quality alerts, or null when it has none.
 *
 * @param {TrainingState} state The panel's state.
 */
function alertsBadge(state, r) {
  const list = state.alertsOf(r);
  return list.length
    ? el('p', { class: 'tr-alerts' }, el('button', {
      type: 'button', class: 'tr-badge alert', 'data-act': 'alerts', title: list.map(state.alertText).join(' · '), onclick: () => state.openDetail(r.number, 'trd-alerts'),
    }, icon('warning', 14), tn('tr.alerts_badge', list.length)))
    : null;
}
/**
 * The section with a run's quality alerts, or null when it has none.
 *
 * @param {TrainingState} state The panel's state.
 */
function alertsBlock(state, r) {
  const list = state.alertsOf(r);
  return list.length
    ? el('section', { class: 'tr-section', 'aria-labelledby': 'trd-alerts' },
      el('h3', { id: 'trd-alerts', class: 'section-title' }, t('tr.alerts')),
      el('p', { class: 'muted' }, t('tr.alerts_hint')),
      el('ul', { class: 'tr-warnings' }, ...list.map((a) => el('li', null, icon('warning', 14), el('span', null, state.alertText(a))))))
    : null;
}
// ---- list
/**
 * Whether a finished run that was not saved has lost its weights (the save button is then off).
 *
 * @param {TrainingState} state The panel's state.
 */
const noWeights = (state, r) => r.status === 'done' && !r.model_number && (r.has_weights === false || state.ctx.weightless.has(r.number));
/**
 * The notes under a run's row: what it says while it runs, why it failed, its warnings and alerts (null when it has none).
 *
 * @param {TrainingState} state The panel's state.
 */
function runNotes(state, r) {
  const parts = [
    r.status === 'running' && r.message ? el('p', { class: 'muted tr-msg' }, r.message) : null,
    state.configError(r),
    r.status === 'failed' && state.runError(r) ? el('p', { class: 'tr-fail' }, icon('error', 16), el('span', null, state.runError(r))) : null,
    warningsBlock(state, r),
    alertsBadge(state, r),
    noWeights(state, r) ? el('p', { class: 'muted tr-msg tr-noweights' }, icon('info', 14), t('md.no_weights')) : null,
  ].filter(Boolean);
  return parts.length ? el('div', { class: 'rt-notes' }, ...parts) : null;
}
/**
 * The model column: the button that saves a finished run (the screen's one primary when `lead`) or the link to its model.
 *
 * @param {TrainingState} state The panel's state.
 */
function savedCell(state, r, lead) {
  if (r.status !== 'done') return null;
  if (r.model_number) return el('a', { class: 'btn small tr-saved', href: '#models', 'data-act': 'model' }, icon('star', 14), t('md.saved_as', { n: r.model_number }));
  return el('button', { type: 'button', class: `btn small${lead ? ' primary' : ''}`, 'data-act': 'save', disabled: noWeights(state, r), onclick: () => saveModel(state, r) }, t('md.save'));
}
/**
 * The menu of a run's row: Details, Save as model (the button of the model column is hidden on a phone), Cancel, Resume, Repeat (and with seeds) and Delete.
 *
 * @param {TrainingState} state The panel's state.
 */
function runMenu(state, r) {
  return menuButton('more', t('rt.menu_of', { n: runName(r.number) }), () => {
    const trigger = /** @type {HTMLElement} */ (document.activeElement);
    const again = (change = {}) => repeatRun(state, r, trigger, change);
    return [
      { label: t('tr.details'), onclick: () => state.openDetail(r.number) },
      ...(r.status === 'done' && !r.model_number ? [noWeights(state, r) ? { label: t('md.save'), disabled: true, reason: t('md.no_weights') } : { label: t('md.save'), onclick: () => saveModel(state, r) }] : []),
      ...(isActiveJob(r) ? [{ label: t('tr.cancel'), onclick: () => cancelRun(state, r) }] : []),
      ...(state.resumable(r) ? [{ label: t('tr.resume'), reason: t('tr.resume_from', { epoch: num(r.checkpoint_epoch) }), onclick: () => resumeRun(state, r) }] : []),
      ...(r.config_error ? [] : [{ label: t('tr.reproduce'), onclick: () => again() }]),
      ...(r.status === 'done' && !r.config_error && r.mode === 'single' ? [{ label: t('tr.replicas_repeat', { count: num(REPLICAS.preset) }), onclick: () => again({ mode: 'replicas', replicas: REPLICAS.preset }) }] : []),
      ...(isActiveJob(r) ? [] : [{ separator: true }, { label: t('tr.delete'), onclick: () => removeRun(state, r) }]),
    ];
  }, 'rt-menu');
}
/**
 * one chip per tag of the runs; the chosen ones keep only the runs that have them all
 *
 * @param {TrainingState} state The panel's state.
 */
function drawTagFilter(state) {
  const tags = allTags(state.runs);
  for (const tag of [...state.runFilter.tags]) if (!tags.includes(tag)) state.runFilter.tags.delete(tag);
  const sig = JSON.stringify([tags, [...state.runFilter.tags]]);
  if (sig === state.tagSig) return;
  state.tagSig = sig;
  const focused = document.activeElement && state.tagBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.tag : null;
  fill(state.tagBox, ...tags.map((tag) => el('button', {
    type: 'button', class: `chip-btn${state.runFilter.tags.has(tag) ? ' active' : ''}`, 'aria-pressed': state.runFilter.tags.has(tag) ? 'true' : 'false', 'data-tag': tag,
    onclick: () => { if (state.runFilter.tags.has(tag)) state.runFilter.tags.delete(tag); else state.runFilter.tags.add(tag); draw(state); },
  }, tag)));
  if (focused) { const again = /** @type {HTMLElement[]} */ ([...state.tagBox.children]).find((b) => b.dataset.tag === focused); if (again) again.focus(); }
}
/**
 * A metric's name inside a sentence ("Melhor acurácia"): a word starts in lower case, a name such as mAP50-95 or
 * F1 stays as it is (#1772).
 *
 * @param {string} name The metric's name.
 * @returns {string} The name as written inside a sentence.
 */
const inSentence = (name) => (/^\p{Lu}\p{Ll}/u.test(name) ? name.charAt(0).toLocaleLowerCase(LOCALE) + name.slice(1) : name);
/**
 * the best result (one metric for all runs), how many runs and how long they trained (#866)
 *
 * @param {TrainingState} state The panel's state.
 */
function drawStats(state) {
  const metrics = state.metricsOf();
  const st = runStats(state.runs, state.durationMs, metrics.size === 1);
  const sig = JSON.stringify([st.best && st.best.number, st.best && st.best.best, st.total, st.running, st.queued, st.failed, Math.round(st.totalMs / 60000), [...metrics], state.catalog ? 1 : 0]);
  state.statsBox.hidden = !state.runs.length;
  if (sig === state.statsSig) return;
  state.statsSig = sig;
  const stat = (key, value, detail) => el('div', { class: 'rt-stat', 'data-stat': key },
    el('span', { class: 'rt-stat-k' }, t(`rs.${key}`, { metric: metrics.size === 1 ? inSentence(metricName([...metrics][0])) : '' })),
    el('strong', { class: 'rt-stat-v' }, value), detail ? el('span', { class: 'rt-stat-d muted' }, detail) : null);
  const b = st.best;
  fill(state.statsBox,
    b ? stat('best', fmtScore(b.best.value), [b.name ? `${runName(b.number)} ${b.name}` : runName(b.number), state.modelText(b)].filter(Boolean).join(' · ')) : null,
    stat('runs', String(st.total), [st.running ? t('rs.running', { n: st.running }) : '', st.queued ? t('rs.queued', { n: st.queued }) : '', st.failed ? t('rs.failed', { n: st.failed }) : ''].filter(Boolean).join(' · ')),
    st.timed ? stat('time', fmtDuration(st.totalMs), st.timed > 1 ? t('rs.mean', { time: fmtDuration(st.totalMs / st.timed) }) : '') : null);
}
/** The fields of a run that change on every read while it trains, shown only by its live cells (#1772). */
const LIVE_FIELDS = new Set(['step', 'steps', 'epoch', 'setup', 'has_checkpoint', 'checkpoint_epoch', 'has_weights']);
/**
 * What a run's row shows besides its live cells.
 *
 * @param {object} r The run.
 * @returns {object} The run, without the fields that change on every read while it trains.
 */
const rowShape = (r) => (isActiveJob(r) ? Object.fromEntries(Object.entries(r).filter(([k]) => !LIVE_FIELDS.has(k))) : r);
/**
 * Whether the person is using the table or a dialog over it (a menu of a row or a dialog is open): drawing the table
 * again would close the menu or move the rows under the pointer (#1772).
 *
 * @param {TrainingState} state The panel's state.
 * @returns {boolean} True while a menu of the table or a dialog is open.
 */
const tableInUse = (state) => !!state.tableBox.querySelector('[role="menu"]') || !!document.querySelector('dialog[open]');
/**
 * Draws the table again a moment later, once (it was in use).
 *
 * @param {TrainingState} state The panel's state.
 */
function redrawLater(state) {
  if (state.redrawTimer) return;
  state.redrawTimer = setTimeout(() => { state.redrawTimer = null; if (state.node.isConnected) draw(state); }, 500);
}
/**
 * Draws the runs table and keeps the keyboard focus where it was: whole when what it shows changed (later, while a
 * menu or dialog is open), else only the live cells of the runs (#1772).
 *
 * @param {TrainingState} state The panel's state.
 * @param {object[]} shown The runs the filter keeps.
 */
function drawTable(state, shown) {
  const metrics = state.metricsOf(shown);
  const slots = state.slotsNow();
  const lead = leadRun(state.runs, state.ctx.weightless);
  const sig = JSON.stringify([shown.map(rowShape), state.runSort, [...state.chosen], state.catalog ? 1 : 0, [...state.ctx.weightless], lead]);
  const parts = tableParts(state, shown, metrics, slots, lead);
  if (sig === state.tableSig || (shown.length && state.tableBox.querySelector('table') && tableInUse(state))) {
    updateRunCells(state.tableBox, parts);
    if (sig !== state.tableSig) redrawLater(state);
    return;
  }
  state.tableSig = sig;
  const focused = document.activeElement && state.tableBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
  const key = focused ? (focused.closest('tr') || {}).dataset : null;
  const again = focused ? { sort: focused.dataset.sort, act: focused.dataset.act, row: key && key.key, id: focused.id } : null;
  if (!shown.length) {
    fill(state.tableBox, emptyState('search', { text: t('rt.none'), compact: true }));
    return;
  }
  fill(state.tableBox, runsTable(parts));
  if (again) {
    const target = (again.id && document.getElementById(again.id))
      || (again.sort && state.tableBox.querySelector(`[data-sort="${again.sort}"]`))
      || (again.row && again.act && state.tableBox.querySelector(`tr[data-key="${again.row}"] [data-act="${again.act}"]`));
    if (target) target.focus();
  }
}
/**
 * What the runs table is given: the runs, their sort and choice, and how to draw each cell.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object[]} shown The runs the filter keeps.
 * @param {Set<string>} metrics The metrics of the runs shown.
 * @param {Map<number, string>} slots The colour slots of the chosen runs.
 * @param {number|null} lead The run whose "Save as model" is the primary action.
 * @returns {object} The options of `runsTable`.
 */
function tableParts(state, shown, metrics, slots, lead) {
  return {
    runs: shown, sort: state.runSort, onSort: (s) => { state.runSort = s; draw(state); },
    chosen: state.chosen, comparable: state.comparableRun, onChoose: (n, on) => choose(state, [n], on), onOpen: (n) => state.openDetail(n),
    status: (r) => {
      const pct = percentOf(r);
      return el('span', { class: 'rt-status' }, badge(state, r),
        pct != null ? el('progress', { class: 'tr-progress rt-progress', max: '100', value: String(pct), 'aria-label': t('common.progress') }) : null);
    },
    modelText: state.modelText, metricLabel: metrics.size === 1 ? metricName([...metrics][0]) : '', fmtVal: fmtScore, durationMs: state.durationMs, fmtDuration,
    colorOf: (n) => (slots.size >= 2 ? slots.get(n) || null : null),
    foldNote: (r) => (isBestFold(r) ? `${t('tr.mean_of_folds')}. ${foldsNote(false, r.best.fold_epoch === 'last')}` : null),
    saved: (r) => savedCell(state, r, lead === r.number), menu: (r) => runMenu(state, r), notes: (r) => runNotes(state, r),
  };
}
/**
 * Draws the whole panel: the filter, the summary, the table and the comparison.
 *
 * @param {TrainingState} state The panel's state.
 */
function draw(state) {
  state.newBtn.hidden = !state.runs.length;
  state.toolbar.hidden = !state.runs.length;
  if (!state.runs.length) {
    state.tableSig = '';
    fill(state.tableBox, emptyState('chart', t('tr.empty'),
      el('button', { type: 'button', class: 'btn primary', onclick: once(() => state.openNew(state.newBtn)) }, icon('plus', 16), t('tr.new'))));
    fill(state.cmpBarBox);
    fill(state.cmpBox);
    state.statsBox.hidden = true;
    return;
  }
  state.newBtn.classList.toggle('primary', leadRun(state.runs, state.ctx.weightless) == null);
  state.csvLink.href = `/api/projects/${state.projectId}/runs.csv?lang=${LOCALE.slice(0, 2)}`;
  drawTagFilter(state);
  drawStats(state);
  drawTable(state, filterRuns(state.runs, state.runFilter));
  drawCompare(state).catch(toastError);
}
/**
 * Chooses or unchooses runs for the comparison and draws again.
 *
 * @param {TrainingState} state The panel's state.
 */
function choose(state, numbers, on) {
  numbers.forEach((n) => (on ? state.chosen.add(n) : state.chosen.delete(n)));
  draw(state);
}
/* the results of the chosen runs are read from each run's detail, once per state of the run */
/**
 * the details of the chosen runs, and how many images of each dataset version changed after it was made (#958)
 *
 * @param {TrainingState} state The panel's state.
 */
async function chosenDetails(state, cols) {
  const versions = api('GET', `/projects/${state.projectId}/datasets`)
    .then((d) => { state.staleOf = new Map((d.versions || []).map((v) => [v.version, staleCount(v)])); })
    .catch(() => { state.staleOf = new Map(); });   // the comparison still opens, without the changed versions
  await Promise.all([versions, ...cols.map(async (r) => {
    const sig = JSON.stringify([r.status, r.best, r.finished]);
    if (state.details.has(r.number) && state.details.get(r.number).sig === sig) return;
    const data = await api('GET', `/projects/${state.projectId}/runs/${r.number}`);
    state.details.set(r.number, { sig, data });
  })]);
}
/**
 * Draws the comparison bar and, with two runs or more chosen, the comparison of their results.
 *
 * @param {TrainingState} state The panel's state.
 */
async function drawCompare(state) {
  const pool = state.runs.filter(state.comparableRun);
  for (const n of [...state.chosen]) if (!pool.some((r) => r.number === n)) state.chosen.delete(n);
  for (const n of [...state.details.keys()]) if (!pool.some((r) => r.number === n)) state.details.delete(n);
  const focusedAct = document.activeElement && state.cmpBarBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.act : null;
  fill(state.cmpBarBox, pool.length >= 2
    ? compareBar({ prefix: 'tr-cmp', chosen: state.chosen.size, total: pool.length, onAll: (on) => choose(state, pool.map((r) => r.number), on), onClear: () => choose(state, [...state.chosen], false) })
    : null);
  if (focusedAct) { const again = /** @type {HTMLElement|null} */ (state.cmpBarBox.querySelector(`[data-act="${focusedAct}"]`) || state.cmpBarBox.querySelector('[data-act]')); if (again) again.focus(); }
  const cols = pool.filter((r) => state.chosen.has(r.number)).sort((a, b) => a.number - b.number);
  const slots = state.slotsNow();
  const sig = JSON.stringify([cols, [...slots]]);
  if (sig === state.cmpSig) return;
  state.cmpSig = sig;
  if (cols.length < 2) { fill(state.cmpBox); return; }
  try { await chosenDetails(state, cols); } catch (err) { state.cmpSig = ''; toastError(err); return; }   // the next redraw tries again
  if (sig !== state.cmpSig) return;   // the choice changed while reading
  fill(state.cmpBox, compareTable({
    id: 'tr-compare', title: t('tr.compare'), help: t('tr.compare_help'), cols,
    resultsOf: (r) => (state.details.get(r.number) || {}).data && state.details.get(r.number).data.results,
    versionOf: (r) => configOf(state, r).dataset, foldOf: (r) => configOf(state, r).fold, staleOf: (v) => state.staleOf.get(v) || 0,
    fieldsOf: (r) => configFields(configOf(state, r), state.modelOf),
    sourceOf: (r) => mapSource(((state.details.get(r.number) || {}).data || {}).results, (state.modelOf(r.model) || {}).family),
    head: (r) => { const m = state.modelOf(r.model); return [`#${r.number}`, el('span', { class: 'md-arch' }, m ? modelName(m) : r.model)]; },
  }), curvesOf(state, cols, slots));
}
/**
 * The configuration of a run as read for the comparison, empty when it was not read.
 *
 * @param {TrainingState} state The panel's state.
 */
const configOf = (state, r) => ((state.details.get(r.number) || {}).data || {}).config || {};
/**
 * the curves of the first three chosen runs, each in its colour (#866): the selection metric, the other validation metrics every run has (one more at most) and the validation loss
 *
 * @param {TrainingState} state The panel's state.
 */
function curvesOf(state, cols, slots) {
  const entries = [...slots].map(([n, cls]) => {
    const r = cols.find((c) => c.number === n);
    const data = (state.details.get(n) || {}).data;
    return r && data ? { r, cls, end: runName(n), label: r.name ? `${runName(n)} ${r.name}` : runName(n), metrics: data.metrics || [], metric: (data.config && data.config.metric) || (state.modelOf(r.model) || {}).default_metric || '' } : null;
  }).filter(Boolean);
  if (entries.length < 2) return null;
  const keysOf = (e) => new Set(e.metrics.flatMap((row) => Object.keys(row)).filter((k) => k.startsWith('val_') && k !== 'val_loss'));
  const shared = [...keysOf(entries[0])].filter((k) => entries.every((e) => keysOf(e).has(k)));
  const first = `val_${entries[0].metric}`;
  const metricKeys = (shared.includes(first) ? [first, ...shared.filter((k) => k !== first)] : shared).slice(0, 2);
  const charts = [...metricKeys.map((k) => ({ key: k, title: `${metricName(k.slice(4))} (${t('tr.val').toLowerCase()})` })), { key: 'val_loss', title: t('tr.chart_loss') }];
  return compareCurves({ entries, charts, more: state.chosen.size - entries.length, csv: { sep: listSeparator(), decimal: decimalSign() } });
}
/**
 * Reads the runs once; returns whether to keep reading (a run is still active).
 *
 * @param {TrainingState} state The panel's state.
 */
async function read(state) {
  try {
    await ensureCatalog(state).catch(() => null);
    const d = await api('GET', `/projects/${state.projectId}/runs`);
    state.runs = d.runs || [];
    state.loaded = true;
  } catch (err) {
    if (!state.quiet && !state.loaded) toastError(err);
    return state.runs.some(isActiveJob);
  }
  state.ctx.runs = state.runs;
  state.ctx.runCount = state.runs.length;
  state.ctx.runActive = state.runs.filter(isActiveJob).length;
  state.runs.forEach((r) => announce(state, r));
  if (state.node.isConnected) draw(state);
  state.renderStepper();
  return state.runs.some(isActiveJob);
}
