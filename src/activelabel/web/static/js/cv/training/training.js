// @ts-check
/* Step 5, Training: the runs of the project (list, progress, charts, detail), the new run (a view with its own
 * address, #4098: family, architecture and size of the model, hyperparameters, grid search), comparing the chosen runs and saving a run as a model. */
import { compareBar, compareTable, isBestFold, mapSource } from '../models/compare.js';
import { configFields } from '../models/compare_config.js';
import { fitRunColumns, moveSelection, runsTable, updateRunCells } from './runs_table.js';
import { defaultView, drawCount, drawStats, drawTagFilter, readRuns } from './runs_list.js';
import { filterParams, listQuery } from './runs_query.js';
import { countRuns } from '../project/step_counts.js';
import { compareCurves } from './run_curves.js';
import { modelFullName } from '../models/model_picker.js';
import { metricName } from '../common/names.js';
import { LOWER_IS_BETTER } from '../common/model_quality.js';
import { staleCount } from '../datasets/split_math.js';
import { followNewAddress, showNewRun } from './new_run_view.js';
import { leaveRunDetail, openRunDetail, openedRun } from './run_detail.js';
import { compareFromHash, compareHasMissing, isBadRunAddress, keepCompareAddress, runAddress, runFromHash } from './run_address.js';
import { REPLICAS } from './new_run_replicas.js';
import { fmtDuration } from '../../shell/duration.js';
import { failedChildren, fmtScore, foldsNote, percentOf, phaseText, savable } from './run_format.js';
import { jobMessage } from '../../integrations/tools.js';
import { api } from '../../shell/api.js';
import { menuButton, once } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { onLanguage } from '../../shell/language.js';
import { LOCALE, decimalSign, listSeparator, runName, num, t, tn } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { emptyState, nextStep } from '../../shell/widgets.js';
import { cancelButton, cancelRun, drawStoppedButton, pauseButton, pausable, pauseRun, removeButton, removeRun, repeatButton, repeatRun, resumeButton, resumeRun, resumeText, saveModel } from './training_actions.js';
import { createTrainingState } from './training_state.js';

/** @typedef {import('./training_state.js').TrainingState} TrainingState */
/** @typedef {import('./training_state.js').TrainingPage} TrainingPage */
/**
 * The number of the run whose "Save as model" is the training screen's one primary action (#336, #3051), the rule
 * of `listing.lead_run`: of the finished runs not saved yet that still have their weights (`weightless` holds the
 * runs whose weights are known to be gone), the one with the best value of its metric (an error metric ranks the
 * lowest first), the newest on a tie. A run whose metric is zero or missing did not learn and never leads; runs
 * selected by different metrics do not rank, and the newest leads. Null when there is none: then "New run" is the
 * primary.
 *
 * @param {any[]} runs The runs of the page.
 * @param {Set<number>} [weightless] The numbers of the runs whose weights are gone.
 * @returns {number|null} The run's number, or null.
 */
export function leadRun(runs, weightless = new Set()) {
  const ready = runs.filter((r) => r.status === 'done' && !r.model_number && r.has_weights !== false && !weightless.has(r.number)
    && r.best && Number.isFinite(r.best.value) && r.best.value !== 0);
  const metrics = new Set(ready.map((r) => r.metric || ''));
  const sign = metrics.size === 1 ? (LOWER_IS_BETTER.includes([...metrics][0]) ? -1 : 1) : 0;
  const score = (r) => sign * r.best.value;
  const lead = ready.reduce((a, r) => (!a || score(r) > score(a) || (score(r) === score(a) && r.number > a.number) ? r : a), null);
  return lead ? lead.number : null;
}

/**
 * The run whose "Save as model" is the primary action: the server's choice over every run, unless its weights are
 * known to be gone (then the newest such run of the page).
 *
 * @param {TrainingState} state The panel's state.
 * @returns {number|null} The run's number, or null.
 */
const leadOf = (state) => (state.info.lead != null && !state.ctx.weightless.has(state.info.lead) ? state.info.lead : leadRun(state.runs, state.ctx.weightless));

/**
 * The Training step: the runs of the project (cards or table, progress, comparison), the new-run and detail dialogs,
 * and saving a run as a model.
 * @param {object} page What the project page gives each step (`ctx`, `projectId`, `renderStepper`, ...).
 * @returns {object} The panel: its `node` and the functions the page calls (`mount`, `show`, `refresh`, `startWith`, `count`).
 */
export function trainingPanel(page) {
  const state = createTrainingState(page, () => draw(state));
  state.poller = poll(() => read(state), { every: 2000, tries: Infinity });
  state.load = (isQuiet = false) => { state.quiet = isQuiet; state.full = true; return state.poller.start(); };
  /* back on this tab: runs deleted or added elsewhere while the panel idled (nothing polls without an active run) */
  const onVisible = () => {
    if (!state.node.isConnected) { document.removeEventListener('visibilitychange', onVisible); return; }
    if (!document.hidden && state.panel.mounted && !state.node.hidden && !state.poller.running) state.load(true);
  };
  document.addEventListener('visibilitychange', onVisible);
  const onHash = () => {   // Back and Forward open and close the detail of a run (#2304) and the new run (#4098)
    if (!state.node.isConnected) { window.removeEventListener('hashchange', onHash); return; }
    followRunAddress(state);
  };
  window.addEventListener('hashchange', onHash);
  // ---------------------------------------------------------------- new run
  /* The new run, a view of the page (#4098). `version`: the dataset version proposed first; `preset`: the configuration of a run to
     repeat (#327), with its `number` and `device`, whose values fill the form */
  state.newRunEnv = { ensureCatalog: () => ensureCatalog(state), ctx: state.ctx, get catalog() { return state.catalog; }, projectId: state.projectId, load: state.load, node: state.node };
  assemblePanel(state);
  /* the numbers of the cards and of the table carry the separators of the language and cannot be swapped in place */
  onLanguage(state.node, () => { state.statsSig = ''; state.tableSig = ''; state.cmpSig = ''; if (state.info.total) draw(state); });
  return state.panel;
}

/**
 * Builds the panel's nodes and gives the page its functions (`mount`, `show`, `refresh`, `count`, `startWith`).
 *
 * @param {TrainingState} state The panel's state.
 */
function assemblePanel(state) {
  state.openNew = (trigger, version = null, preset = null) => showNewRun(state, trigger, version, preset);
  // ---------------------------------------------------------------- run detail
  /* `section`: the id of the heading to show first (the alerts badge of a card opens the details at the alerts) */
  /* the detail is a panel beside the list (#4105): `how.focus` false keeps the focus on the list (its arrows) */
  state.openDetail = (number, section = '', how = {}) => openRunDetail({
    host: state.detailBox, step: (n, e) => stepRun(state, n, e), ctx: state.ctx, projectId: state.projectId, modelOf: state.modelOf, load: state.load, configError: state.configError, warningsBlock: (r) => warningsBlock(state, r), alertsBlock: (r) => alertsBlock(state, r), runError: state.runError, repeatButton: (r) => repeatButton(state, r), repeatItems: (r) => repeatItems(state, r), cancelButton: (r, onDone) => cancelButton(state, r, onDone), pauseButton: (r, onDone) => pauseButton(state, r, onDone), resumeButton: (r, onDone) => resumeButton(state, r, onDone), removeButton: (r) => removeButton(state, r), saveModel: (r, onSaved) => saveModel(state, r, onSaved), badge: (r) => badge(state, r), keepFocus: (container, redraw) => keepFocus(state, container, redraw),
  }, number, section, how).then((opened) => { markOpenRow(state); return opened; });
  // ---------------------------------------------------------------- assemble
  state.newBtn = el('button', { type: 'button', class: 'btn primary', id: 'tr-new', onclick: once(() => state.openNew(state.newBtn)) }, icon('plus', 16), t('tr.new'));
  add(state.node,
    el('div', { class: 'ds-head' },
      el('div', null, el('span', { id: 'h-training', class: 'sr-only' }, t('step.training')), el('p', { class: 'muted' }, t('tr.intro'))),
      state.newBtn),
    state.announcer,
    state.statsBox,
    state.toolbar,
    state.cmpBarBox,
    /* the list and the detail of the run chosen: side by side on a wide screen, the detail under the list otherwise (#4105) */
    el('div', { class: 'tr-runs-body' }, el('div', { class: 'tr-runs-list' }, state.tableBox, state.pagerBox, state.stoppedBox, state.nextBox), state.detailBox),
    state.cmpBox);
  state.panel.mount = () => { state.opening = true; return state.load().then(() => followRunAddress(state)); };
  state.panel.show = () => (state.opening ? undefined : state.load(true));   // the page shows the step again at once: the first read is on its way (#2112)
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
  state.panel.count = () => countRuns(state, { canShare: !state.loaded, query: listQuery(state.runFilter, state.runSort, 0) });
}

// ---- small helpers
/**
 * Opens the detail of the run the address names, or closes the one open when the address names none (a form with
 * unsaved changes asks first).
 *
 * @param {TrainingState} state The panel's state.
 */
function followRunAddress(state) {
  followNewAddress(state);
  if (isBadRunAddress(window.location.hash)) {   // no such run: the warning of a missing run, and back to the list (#3260)
    toast(t('error.run_not_found'), 'error');
    window.history.replaceState(null, '', '#training');
  }
  const number = runFromHash(window.location.hash);
  const open = openedRun();
  if (number && open !== number) {   // a link, F5, Back or Forward to a run: its detail, in place of the one open
    state.openDetail(number).then((opened) => { if (!opened && open != null) window.history.pushState(null, '', runAddress(open)); });
  } else if (!number && open != null) {
    /* Back with unsaved name, tags or note asks first; "Keep editing" puts the run's address back (#2350) */
    leaveRunDetail(true).then((closed) => {
      if (!closed) window.history.pushState(null, '', runAddress(open));
      markOpenRow(state);
    });
  }
  /* Back or Forward to a comparison: its runs (#2365) */
  const compared = compareFromHash(window.location.hash);
  if (compared.length && compared.join() !== [...state.chosen].sort((a, b) => a - b).join()) {
    state.chosen = new Set(compared);
    draw(state);
  }
}
/**
 * Reads the training catalog of the project's task once and returns it.
 *
 * @param {TrainingState} state The panel's state.
 * @returns {Promise<any>} The catalog.
 */
async function ensureCatalog(state) {
  if (!state.catalog) state.catalog = await api('GET', `/training/catalog?type=${encodeURIComponent(state.ctx.project.task)}`);
  return state.catalog;
}
/**
 * The status badge of a run: a glyph and the phase.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {HTMLElement} The badge.
 */
function badge(state, r) {
  const partial = r.status === 'done' && failedChildren(r) > 0;   // some folds or trainings failed (#1947)
  const glyph = partial ? icon('warning', 14) : r.status === 'done' ? icon('check', 14) : r.status === 'failed' ? icon('error', 14) : r.status === 'cancelled' ? icon(r.paused ? 'pause' : 'close', 14) : el('span', { class: 'tr-dot', 'aria-hidden': 'true' });
  return el('span', { class: `tr-badge ${partial ? 'alert' : r.status === 'failed' && r.error_code === 'server_restarted' ? 'interrupted' : r.status}` }, glyph, phaseText(r));
}
/**
 * Keeps the keyboard focus on the same button when a card or the detail is redrawn.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} container The card or the detail (an element).
 * @param {() => void} redraw Draws the container again.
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
 * Tells screen readers a run's new status, but not its first one unless it is active; of the queued runs only the
 * next one is told, not each of the hundreds behind it.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 */
function announce(state, r) {
  if (r.status === 'queued' && (r.queue_position || 1) > 1) return;   // only the next one in the queue is told (#1958)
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
 * @param {any} r The run.
 * @returns {HTMLElement|null} The list, or null.
 */
function warningsBlock(state, r) {
  const list = (r.warnings || []).map(state.warningText).filter(Boolean);
  return list.length
    ? el('ul', { class: 'tr-warnings', 'aria-label': t('tr.warnings') }, ...list.map((w) => el('li', null, icon('warning', 14), el('span', null, w))))
    : null;
}
/**
 * The warning icon beside the model of a run: the texts of its warnings are the tooltip, the full list is in the run's details (#3340).
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The icon, or null when the run has no warning.
 */
function warningMark(state, r) {
  const list = (r.warnings || []).map(state.warningText).filter(Boolean);
  return list.length
    ? el('span', { class: 'rt-warn', role: 'img', tabindex: '0', title: list.join(' · '), 'aria-label': `${t('tr.warnings')}: ${list.join(' · ')}` }, icon('warning', 14))
    : null;
}
/**
 * The button of the alerts column: the warning icon with the count of a run's quality alerts (the texts are its tooltip), which opens the details at them; null when it has none.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The button, or null.
 */
function alertsBadge(state, r) {
  const list = state.alertsOf(r);
  return list.length
    ? el('button', {
      type: 'button', class: 'tr-badge alert rt-alerts', 'data-act': 'alerts', title: `${tn('tr.alerts_badge', list.length)}: ${list.map(state.alertText).join(' · ')}`,
      'aria-label': tn('tr.alerts_badge', list.length), onclick: () => state.openDetail(r.number, 'trd-alerts'),
    }, icon('warning', 14), String(list.length))
    : null;
}
/**
 * The section with a run's quality alerts, or null when it has none.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The section, or null.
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
 * @param {any} r The run.
 * @returns {boolean} True when the weights are gone.
 */
const noWeights = (state, r) => savable(r) && !r.model_number && (r.has_weights === false || state.ctx.weightless.has(r.number));
/**
 * The notes under a run's row: what it says while it runs, why it failed, its warnings (null when it has none).
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {HTMLElement|null} The notes, or null.
 */
function runNotes(state, r) {
  const parts = [
    r.status === 'running' && r.message ? el('p', { class: 'muted tr-msg' }, jobMessage(r)) : null,
    state.configError(r),
    r.status === 'failed' && state.runError(r) ? el('p', { class: 'tr-fail' }, icon('error', 16), el('span', null, state.runError(r))) : null,
    noWeights(state, r) ? el('p', { class: 'muted tr-msg tr-noweights' }, icon('info', 14), t('md.no_weights')) : null,
  ].filter(Boolean);
  return parts.length ? el('div', { class: 'rt-notes' }, ...parts) : null;
}
/**
 * The model column: the button that saves a finished run (the screen's one primary when `lead`) or the link to its model.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @param {boolean} lead Whether this is the run whose save is the screen's primary action.
 * @returns {HTMLElement|null} The button or the link, or null when the run cannot be saved.
 */
function savedCell(state, r, lead) {
  if (!savable(r)) return null;
  if (r.model_number) return el('a', { class: 'btn small tr-saved', href: '#models', 'data-act': 'model' }, icon('box', 14), t('md.saved_as', { n: r.model_number }));
  return el('button', { type: 'button', class: `btn small${lead ? ' primary' : ''}`, 'data-act': 'save', disabled: noWeights(state, r), onclick: () => saveModel(state, r) }, t('md.save'));
}
/** Whether the model column, with its Save as model button, is on screen (it folds away on a phone). @returns {boolean} True from 768 px. */
const SAVE_COLUMN_SHOWN = () => !window.matchMedia?.('(max-width: 767px)').matches;
/**
 * The menu of a run's row: Save as model (only where the model column is hidden, on a phone; the name of the run opens its details), Cancel, Resume, Repeat (and with seeds) and Delete.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {HTMLElement} The menu button.
 */
function runMenu(state, r) {
  return menuButton('more', t('rt.menu_of', { n: runName(r.number) }), () => {
    return [
      ...(savable(r) && !r.model_number && !SAVE_COLUMN_SHOWN() ? [noWeights(state, r) ? { label: t('md.save'), disabled: true, reason: t('md.no_weights') } : { label: t('md.save'), onclick: () => saveModel(state, r) }] : []),
      ...(pausable(r) ? [{ label: t('tr.pause'), reason: t('tr.pause_hint'), onclick: () => pauseRun(state, r) }] : []),
      ...(isActiveJob(r) ? [{ label: t('tr.cancel'), onclick: () => cancelRun(state, r) }] : []),
      ...(state.resumable(r) ? [{ label: t('tr.resume'), reason: resumeText(r), onclick: () => resumeRun(state, r) }] : []),
      ...repeatItems(state, r),
      ...(isActiveJob(r) ? [] : [{ separator: true }, { label: t('tr.delete'), onclick: () => removeRun(state, r) }]),
    ];
  }, 'rt-menu');
}
/**
 * "Repeat run" and "Repeat with 5 seeds" of a run, for its row's menu and the "Repeat ▾" of its detail (#4105); the
 * focus goes back to the control that opened the menu. Both are there in every state, so the detail has the same
 * "Repeat ▾" whether the run trains, stopped or finished (#4624): the seeds need a finished single run, and say so.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object} r The run.
 * @returns {object[]} The items (none for a run whose configuration cannot be read).
 */
function repeatItems(state, r) {
  if (r.config_error) return [];
  const trigger = /** @type {HTMLElement} */ (document.activeElement);
  const again = (change = {}) => repeatRun(state, r, trigger, change);
  return [
    { label: t('tr.reproduce'), title: t('tr.repeat_help'), onclick: () => again() },
    r.status === 'done' && r.mode === 'single'
      ? { label: tn('tr.replicas_repeat', REPLICAS.preset), title: t('tr.replicas_repeat_help'), onclick: () => again({ mode: 'replicas', replicas: REPLICAS.preset }) }
      : { label: tn('tr.replicas_repeat', REPLICAS.preset), disabled: true, reason: t('tr.replicas_repeat_off') },
  ];
}
/**
 * Marks the row of the run whose detail is shown.
 *
 * @param {TrainingState} state The panel's state.
 */
function markOpenRow(state) {
  const open = openedRun();
  state.tableBox.querySelectorAll('tr[data-key]').forEach((row) => {
    const on = Number(row.getAttribute('data-key')) === open;
    row.classList.toggle('is-open', on);
    if (on) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current');
  });
}
/**
 * ↑ ↓ Home End on the title of the detail (#4105): the detail of the run before or after it in the list, as the
 * arrows on the names of the list do (the CL's run-list.js `onNameKey`).
 *
 * @param {TrainingState} state The panel's state.
 * @param {number} number The run shown.
 * @param {KeyboardEvent} e The key.
 */
function stepRun(state, number, e) {
  const at = state.runs.findIndex((r) => r.number === number);
  const target = moveSelection(state.runs.length, at, e.key);
  if (target === null) return;
  e.preventDefault();
  if (target !== at) state.openDetail(state.runs[target].number);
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
  const lead = leadOf(state);
  const sig = JSON.stringify([shown.map(rowShape), state.runSort, [...state.chosen], state.catalog ? 1 : 0, [...state.ctx.weightless], lead, state.info.best && state.info.best.number, state.runs.some((r) => r.model_number), [...state.deleting]]);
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
  fill(state.tableBox, runsTable(parts), starLegend(state, shown));
  fitRunColumns(state.tableBox);
  fill(state.nextBox, state.runs.some((r) => r.model_number) ? nextStep(t('step.models'), () => state.page.showTab('models', true)) : null);   // after Save as model, the toast is gone in seconds
  if (again) {
    const target = (again.id && document.getElementById(again.id))
      || (again.sort && state.tableBox.querySelector(`[data-sort="${again.sort}"]`))
      || (again.row && again.act && state.tableBox.querySelector(`tr[data-key="${again.row}"] [data-act="${again.act}"]`));
    if (target) target.focus();
  }
}
/**
 * The run that carries the star: the best one, but only when there is another run to be better than (#2521).
 *
 * @param {TrainingState} state The panel's state.
 * @returns {number|null} The run's number, or null.
 */
function starredRun(state) {
  return state.info.best && state.info.total >= 2 ? state.info.best.number : null;
}
/**
 * The line that says what the star of the table means (a tooltip alone does not show on a touch screen or to a keyboard).
 *
 * @param {TrainingState} state The panel's state.
 * @param {object[]} shown The runs the filter keeps.
 * @returns {HTMLElement|null} The line, or null when no run shown carries the star.
 */
function starLegend(state, shown) {
  const best = starredRun(state);
  if (best == null || !shown.some((r) => r.number === best)) return null;
  return el('p', { class: 'hint rt-star-legend' }, el('span', { class: 'dt-best', 'aria-hidden': 'true' }, '★'), ` ${t('rt.star_legend')}`);
}
/**
 * What the runs table is given: the runs, their sort and choice, and how to draw each cell.
 *
 * @param {TrainingState} state The panel's state.
 * @param {object[]} shown The runs the filter keeps.
 * @param {Set<string>} metrics The metrics of the runs shown.
 * @param {Map<number, string>} slots The color slots of the chosen runs.
 * @param {number|null} lead The run whose "Save as model" is the primary action.
 * @returns {object} The options of `runsTable`.
 */
function tableParts(state, shown, metrics, slots, lead) {
  return {
    runs: shown, sort: state.runSort, onSort: (s) => { state.runSort = s; state.pageNo = 0; state.load(true); },
    chosen: state.chosen, comparable: state.comparableRun, onChoose: (n, on) => choose(state, [n], on), onOpen: (n) => state.openDetail(n),
    onMove: (n) => { if (openedRun() != null) state.openDetail(n, '', { focus: false }); },   // the arrows on the list follow with the detail open (#4105)
    status: (r) => {
      if (state.deleting.has(r.number)) return el('span', { class: 'tr-badge running' }, el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), t('tr.deleting'));
      const pct = percentOf(r);
      return el('span', { class: 'rt-status' }, badge(state, r),
        pct != null ? el('progress', { class: 'tr-progress rt-progress', max: '100', value: String(pct), 'aria-label': t('tr.progress_of', { n: r.number }) }) : null);
    },
    bestNumber: starredRun(state),
    modelText: state.modelText, warning: (r) => warningMark(state, r), metricLabel: metrics.size === 1 ? metricName([...metrics][0]) : '', metricText: (r) => metricName(state.runMetric(r)), fmtVal: fmtScore, durationMs: state.durationMs, fmtDuration,
    colorOf: (n) => (slots.size >= 2 ? slots.get(n) || null : null),
    foldNote: (r) => (isBestFold(r) ? `${t('tr.mean_of_folds')}. ${foldsNote(r.best.test_value != null, r.best.fold_epoch === 'last')}` : null),
    saved: (r) => savedCell(state, r, lead === r.number), menu: (r) => (state.deleting.has(r.number) ? null : runMenu(state, r)), notes: (r) => runNotes(state, r), alerts: (r) => alertsBadge(state, r),
  };
}
/**
 * Draws the whole panel: the filter, the summary, the table and the comparison.
 *
 * @param {TrainingState} state The panel's state.
 */
function draw(state) {
  state.newBtn.hidden = !state.info.total;
  state.toolbar.hidden = !state.info.total;
  if (!state.info.total) {
    state.tableSig = '';
    fill(state.pagerBox);
    fill(state.stoppedBox);
    fill(state.nextBox);
    fill(state.tableBox, emptyState('chart', { title: t('tr.empty_title'), text: t('tr.empty') },
      el('button', { type: 'button', class: 'btn primary', onclick: once(() => state.openNew(state.newBtn)) }, icon('plus', 16), t('tr.new'))));
    fill(state.cmpBarBox);
    fill(state.cmpBox);
    state.statsBox.hidden = true;
    return;
  }
  state.newBtn.classList.toggle('primary', leadOf(state) == null);
  state.csvLink.href = `/api/projects/${state.projectId}/runs.csv?lang=${LOCALE.slice(0, 2)}&${filterParams(state.runFilter, state.runSort)}`;   // the runs the table keeps
  drawTagFilter(state, () => state.reload());
  drawStats(state);
  drawCount(state, (p) => { state.pageNo = p; state.load(true); });
  drawTable(state, state.runs);
  drawStoppedButton(state);
  markOpenRow(state);
  drawCompare(state).catch(toastError);
}
/**
 * Chooses or unchooses runs for the comparison and draws again.
 *
 * @param {TrainingState} state The panel's state.
 * @param {number[]} numbers The numbers of the runs.
 * @param {boolean} on True to choose them, false to unchoose them.
 */
function choose(state, numbers, on) {
  numbers.forEach((n) => (on ? state.chosen.add(n) : state.chosen.delete(n)));
  keepCompareAddress(state.chosen);
  draw(state);
}
/* the results of the chosen runs are read from each run's detail, once per state of the run */
/**
 * The details of the chosen runs, and how many images of each dataset version changed after it was made (#958).
 *
 * @param {TrainingState} state The panel's state.
 * @param {any[]} cols The chosen runs.
 * @returns {Promise<void>} Resolves when the details are in the state.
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
  if (state.loaded) {   // before the runs are read, the runs of the address (#2365) are not gone
    if (state.askedHash) {   // a comparison address naming a run that is not there says so once, instead of dropping it silently (#3260)
      if (compareHasMissing(state.askedHash, pool.map((r) => r.number))) toast(t('error.run_not_found'), 'error');
      state.askedHash = '';
    }
    for (const n of [...state.chosen]) if (!pool.some((r) => r.number === n)) state.chosen.delete(n);
    keepCompareAddress(state.chosen);
  }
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
    head: (r) => { const m = state.modelOf(r.model); return [`#${r.number}`, el('span', { class: 'md-arch' }, m ? modelFullName(m) : r.model)]; },
    difference: { nameOf: (r) => `#${r.number}`, urlOf: (a, b) => `/projects/${state.projectId}/runs/${a.number}/paired/${b.number}` },   // #2814
  }), curvesOf(state, cols, slots));
}
/**
 * The configuration of a run as read for the comparison, empty when it was not read.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any} r The run.
 * @returns {any} The configuration.
 */
const configOf = (state, r) => ((state.details.get(r.number) || {}).data || {}).config || {};
/**
 * The curves of the first three chosen runs, each in its color (#866): the selection metric, the other validation metrics every run has (one more at most) and the validation loss.
 *
 * @param {TrainingState} state The panel's state.
 * @param {any[]} cols The chosen runs.
 * @param {Map<number, string>} slots The color class of each run drawn.
 * @returns {HTMLElement|null} The section, or null when fewer than two runs have curves.
 */
function curvesOf(state, cols, slots) {
  const entries = [...slots].map(([n, cls]) => {
    const r = cols.find((c) => c.number === n);
    const data = (state.details.get(n) || {}).data;
    return r && data ? { r, cls, end: runName(n), label: r.name ? `${runName(n)} ${r.name}` : runName(n), metrics: data.metrics || [], metric: data.selection || (data.config && data.config.metric) || (state.modelOf(r.model) || {}).default_metric || '' } : null;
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
 * @returns {Promise<boolean>} True while a run is active.
 */
async function read(state) {
  try {
    await ensureCatalog(state).catch(() => null);
    await readRuns(state);
    state.loaded = true;
  } catch (err) {
    if (!state.quiet && !state.loaded) toastError(err);
    state.opening = false;
    return state.info.active.length > 0;
  }
  if (defaultView(state)) state.ctx.runs = state.runs;
  state.ctx.runCount = state.info.total;
  state.ctx.runActive = state.info.active.length;
  state.runs.forEach((r) => { if (!state.deleting.has(r.number)) announce(state, r); });
  if (state.node.isConnected) draw(state);
  state.renderStepper();
  state.opening = false;
  return state.info.active.length > 0;
}
