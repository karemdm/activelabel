// @ts-check
/* Step 5, Training: the state the panel keeps (`TrainingState`, one object that each function of the panel receives)
 * and the small functions it holds: how a run's model, metric, duration, failure, warnings and alerts are said. */
import { compareFromHash } from './run_address.js';
import { curveSlots } from './run_curves.js';
import { modelFullName } from '../models/model_picker.js';
import { metricName } from '../common/names.js';
import { errorParams, jobFailure } from '../../shell/api.js';
import { el, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { I18N, tn, tr, t } from '../../shell/i18n.js';
import { NO_RUNS } from './runs_list.js';
import { DEFAULT_SORT } from './runs_query.js';
import { watchRunColumns } from './runs_table.js';
import { durationMs, isComposite } from './run_format.js';
import { isStoppedJob } from '../../shell/job_status.js';

/** How long the filter field waits after the last key before the runs are read again (ms). */
const TYPING_PAUSE = 300;
/** The statuses the runs can be filtered by, with the key of their name. */
const STATUS_CHOICES = [['', 'rt.status_any'], ['active', 'rt.status_active'], ['done', 'rt.status_done'], ['failed', 'rt.status_failed'], ['cancelled', 'rt.status_cancelled']];

/**
 * What the training panel needs from the project page.
 *
 * @typedef {object} TrainingPage
 * @property {{project: {task: string}, weightless: Set<number>, runs: object[], runCount: number, runActive: number, panels: {models: {count: () => void}}}} ctx
 *   The project page's shared state.
 * @property {number|string} projectId The project.
 * @property {() => void} renderStepper Draws the steps again (their counts changed).
 * @property {(tab: string, scroll?: boolean) => void} showTab Opens another step.
 */

/**
 * What one training panel keeps.
 *
 * @typedef {object} TrainingState
 * @property {TrainingPage} page What the project page gives the step.
 * @property {TrainingPage['ctx']} ctx The project page's shared state.
 * @property {number|string} projectId The project.
 * @property {() => void} renderStepper Draws the steps again.
 * @property {HTMLElement} node The panel's section.
 * @property {{node: HTMLElement, mounted: boolean, mount?: () => unknown, show?: () => unknown, startWith?: (version: number) => unknown, refresh?: () => void, count?: () => Promise<void>}} panel
 *   What the page gets back.
 * @property {HTMLElement} [tableBox] Holds the runs table.
 * @property {HTMLElement} [statsBox] Holds the summary figures.
 * @property {HTMLElement} [cmpBarBox] Holds the comparison bar.
 * @property {HTMLElement} [cmpBox] Holds the comparison.
 * @property {HTMLElement} [announcer] The live region that announces status changes.
 * @property {object[]} [runs] The runs of the page as last read.
 * @property {object[]} [live] The active runs as last read.
 * @property {import('./runs_list.js').RunsSummary} [info] What the server says of every run.
 * @property {number} [pageNo] The page of the table (0-based).
 * @property {boolean} [full] The next read reads the whole page and the summary.
 * @property {number} [lightReads] Reads of only the active runs since the last whole one.
 * @property {Set<number>} [deleting] The runs being deleted.
 * @property {HTMLElement} [pagerBox] Holds the pager.
 * @property {HTMLElement} [detailBox] Holds the detail of the run chosen, beside the list (#4105).
 * @property {HTMLElement} [stoppedBox] Holds the button that deletes the canceled and failed runs (#4106).
 * @property {HTMLElement} [nextBox] Holds the line that says the next step once a run is saved as a model.
 * @property {HTMLElement} [countText] How many runs the filter keeps.
 * @property {HTMLSelectElement} [statusSelect] The status filter.
 * @property {ReturnType<typeof setTimeout>|null} [typingTimer] Waits for the end of the typing in the filter field.
 * @property {() => void} [redraw] Draws the panel again.
 * @property {boolean} [opening] Whether the first read after mounting is not over.
 * @property {{promise: Promise<object>, until: number}|null} [firstRead] The first page the step's status line asked for, for the table's first read to share (#2112).
 * @property {() => void} [reload] Reads the first page again (the filter changed).
 * @property {{models: object[]}|null} [catalog] The training catalog, null until read.
 * @property {boolean} [quiet] Set by `load(true)`: the read does not toast its error.
 * @property {boolean} [loaded] Whether the runs were read once.
 * @property {Map<number, string>} [lastText] Run number to the last announced status text.
 * @property {(id: string) => object|undefined} [modelOf] The catalog entry of a model.
 * @property {(r: object) => HTMLElement|null} [configError] The note of a run whose configuration is damaged.
 * @property {(r: object) => string} [runError] A run's failure in the interface language.
 * @property {(w: {code?: string, message: string, params?: object}) => string} [warningText] A warning in the interface language.
 * @property {(a: {code: string, params?: object}) => string} [alertText] A quality alert in the interface language.
 * @property {(r: object) => object[]} [alertsOf] The alerts of a finished run.
 * @property {(r: object) => boolean} [resumable] Whether a failed or canceled run can go on from its checkpoint.
 * @property {{key: string, dir: 'ascending'|'descending'}} [runSort] How the table is sorted.
 * @property {{text: string, tags: Set<string>, status: string}} [runFilter] The text, status and tags the table is filtered by.
 * @property {HTMLInputElement} [searchInput] The filter field.
 * @property {HTMLElement} [tagBox] Holds the tag filter.
 * @property {HTMLAnchorElement} [csvLink] The link that downloads the runs as CSV.
 * @property {HTMLElement} [toolbar] The filter bar.
 * @property {string} [tagSig] The tags drawn last.
 * @property {string} [tableSig] What the table showed last.
 * @property {ReturnType<typeof setTimeout>|null} [redrawTimer] The timer of a redraw put off while the table was in use.
 * @property {string} [statsSig] What the summary showed last.
 * @property {string} [cmpSig] What the comparison showed last.
 * @property {(r: object) => number|null} [durationMs] How long a run trained, in ms.
 * @property {(r: object) => string} [modelText] The model of a run, in words.
 * @property {(r: object) => string} [runMetric] The metric a run was selected by.
 * @property {(list?: object[]) => Set<string>} [metricsOf] The metrics of the runs.
 * @property {() => Map<number, string>} [slotsNow] The color slots of the chosen runs.
 * @property {Set<number>} [chosen] Run numbers chosen for the comparison.
 * @property {string} [askedHash] The address as the page opened, until the comparison it names has been checked (#3260).
 * @property {Map<number, {sig: string, data: object}>} [details] Run number to the results read for the comparison.
 * @property {Map<number, number>} [staleOf] Dataset version to its count of changed images.
 * @property {(r: object) => boolean} [comparableRun] Whether a run can be compared.
 * @property {{start: (ms?: number) => Promise<unknown>, running: boolean}} [poller] Reads the runs while one is active.
 * @property {(isQuiet?: boolean) => Promise<unknown>} [load] Reads the runs (and keeps reading while one is active).
 * @property {object} [newRunEnv] What the new run needs.
 * @property {import('./new_run_state.js').NewRunState|null} [newRun] The new run shown in place of the list (#4098), null when none is.
 * @property {boolean} [newOpening] Whether a new run is being read.
 * @property {boolean} [newLinked] Whether the address of the new run was there when it opened.
 * @property {HTMLElement|null} [newTrigger] The button that opened the new run.
 * @property {(trigger: HTMLElement, version?: number|null, preset?: object|null) => Promise<void>} [openNew] Opens the new run in place of the list (#4098).
 * @property {(number: number, section?: string, how?: {focus?: boolean}) => Promise<boolean>} [openDetail] Opens the detail of a run in its panel (#4105); false when the one open kept its unsaved labels.
 * @property {HTMLButtonElement} [newBtn] The "New run" button.
 */


/**
 * A quality alert of a finished run (#148) in the interface language: `tr.alert.<code>`, or its own text for the type
 * of annotation when it has one (`tr.alert.class_zero_classification`, #2304). Each text ends with what to do next.
 * The metric a weak class is measured by (`params.metric`) is named; an alert saved before it says "score".
 *
 * @param {{code: string, params?: object}} a The alert: its code and parameters.
 * @param {string} [task] The type of annotation of the project.
 * @returns {string} The text.
 */
export function alertText(a, task = '') {
  const key = `tr.alert.${a.code}_${task}` in I18N ? `tr.alert.${a.code}_${task}` : `tr.alert.${a.code}`;
  return tr(key, a.code, { ...errorParams(a.params), metric: a.params && a.params.metric ? metricName(a.params.metric) : t('tr.alert.score') });
}

/**
 * The alerts of a run as the panel lists them: the classes never found (`class_zero`) said in one alert, at the place of
 * the first, rather than one near-identical line per class (`tr.alert.class_zero_many`).
 *
 * @param {{code: string, params?: object}[]} list The alerts the server saved.
 * @returns {{code: string, params?: object}[]} The alerts to show.
 */
export function groupAlerts(list) {
  const zero = list.filter((a) => a.code === 'class_zero');
  if (zero.length < 2) return list;
  const names = zero.map((a) => String((a.params || {}).class));
  const merged = { code: 'class_zero_many', params: { classes: names.join(', '), n: names.length } };
  return list.flatMap((a) => (a.code !== 'class_zero' ? [a] : a === zero[0] ? [merged] : []));
}

/**
 * Makes the state of a training panel: its nodes, what it knows of the runs and the small functions that say a run.
 *
 * @param {TrainingPage} page What the project page gives the step.
 * @param {() => void} redraw Draws the panel again.
 * @returns {TrainingState} The state; `poller`, `load`, `newRunEnv`, `openNew` and `openDetail` are set by the panel.
 */
export function createTrainingState(page, redraw) {
  const node = el('section', { class: 'panel', id: 'panel-training', 'aria-labelledby': 'h-training' });
  /** @type {TrainingState} */
  const state = { page, ctx: page.ctx, projectId: page.projectId, renderStepper: page.renderStepper, node, panel: { node, mounted: false } };
  state.tableBox = el('div', { class: 'rt-box' });
  watchRunColumns(state.tableBox);
  state.statsBox = el('div', { class: 'rt-stats', hidden: true });
  state.cmpBarBox = el('div', { class: 'cmp-bar-box' });
  state.cmpBox = el('div', { class: 'cmp-box' });
  state.announcer = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  state.runs = [];
  state.live = [];
  state.info = NO_RUNS;
  state.pageNo = 0;
  state.full = true;
  state.lightReads = 0;
  state.deleting = new Set();
  state.pagerBox = el('div', { class: 'rt-pager' });
  state.detailBox = el('div', { class: 'tr-detail-box' });
  state.nextBox = el('div', { class: 'rt-next' });
  state.stoppedBox = el('div', { class: 'rt-stopped' });
  state.redraw = redraw;
  state.reload = () => { state.pageNo = 0; state.tagSig = ''; state.load(true); };
  state.catalog = null;
  state.quiet = false; // set by `load(true)`: the read does not toast its error
  state.loaded = false;
  state.lastText = new Map(); // run number -> last announced status text
  state.modelOf = (id) => ((state.catalog && state.catalog.models) || []).find((m) => m.id === id);
  /* a run whose configuration file is damaged comes without model, dataset or start, with `config_error` instead */
  state.configError = (r) => (r.config_error ? explained(el('p', { class: 'tr-fail' }, icon('error', 16), el('span', null, t('tr.config_error'))), r.config_error) : null); // the technical detail (a file path) stays in the tooltip
  /* a run's failure and warnings in the interface language, by their codes; the server's own words for a run made
     before the codes (#560) */
  state.runError = (r) => jobFailure(r);
  state.warningText = (w) => {
    if (!w.code) return w.message;
    if (`tr.warn.${w.code}_other` in I18N) return tn(`tr.warn.${w.code}`, (w.params || {}).n, errorParams(w.params));
    return tr(`tr.warn.${w.code}`, w.message, errorParams(w.params));
  };
  /* quality alerts of a finished run (#148): never block saving */
  state.alertText = (a) => alertText(a, state.ctx.project.task);
  state.alertsOf = (r) => (r.status === 'done' ? groupAlerts(r.alerts || []) : []);
  /* a failed or canceled single run with a checkpoint goes on from it (same number); grids and all-folds runs later */
  /* the same rule as `check_resume` (`training/runs/spec.py`), which the server applies again on the resume */
  state.resumable = (r) => isStoppedJob(r) && !isComposite(r)
    && ((!!r.checkpoint_epoch && r.has_checkpoint !== false) || (r.status === 'cancelled' && !!r.paused));   // paused before its first epoch: starts again (#3435)
  // ---------------------------------------------------------------- the runs as a table (#866)
  /** @type {{key: string, dir: 'ascending'|'descending'}} */
  state.runSort = { ...DEFAULT_SORT };
  state.runFilter = { text: '', tags: new Set(), status: '' };
  state.searchInput = el('input', { type: 'search', id: 'tr-filter', class: 'rt-search', autocomplete: 'off', placeholder: t('rt.filter'), 'aria-label': t('rt.filter') });
  state.typingTimer = null;
  state.searchInput.addEventListener('input', () => {
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => { state.runFilter.text = state.searchInput.value; state.reload(); }, TYPING_PAUSE);
  });
  state.statusSelect = el('select', { id: 'tr-status-filter', class: 'rt-status-filter', 'aria-label': t('rt.status_filter') },
    ...STATUS_CHOICES.map(([value, key]) => el('option', { value }, t(key))));
  state.statusSelect.addEventListener('change', () => { state.runFilter.status = state.statusSelect.value; state.reload(); });
  state.tagBox = el('div', { class: 'rt-tag-filter', role: 'group', 'aria-label': t('rt.tags') });
  state.countText = el('span', { class: 'rt-count muted', role: 'status' });
  state.csvLink = el('a', { class: 'btn small', id: 'tr-runs-csv', download: '' }, icon('download', 16), t('rt.csv'));
  state.toolbar = el('div', { class: 'rt-toolbar', hidden: true }, state.searchInput, state.statusSelect, state.tagBox, state.countText, el('span', { class: 'rt-gap' }), state.csvLink);
  state.tagSig = '';
  state.tableSig = '';
  state.durationMs = durationMs;
  state.modelText = (r) => {
    if (r.models && r.models.length > 1) return tn('tr.models_count', r.models.length);
    const m = state.modelOf(r.model);
    return m ? modelFullName(m) : r.model || '';
  };
  /* the metric a run was selected by: the one it was set up with, else the default of its model */
  state.runMetric = (r) => r.metric || (state.modelOf(r.model) || {}).default_metric || '';
  state.metricsOf = (list = state.runs) => new Set(list.map(state.runMetric).filter(Boolean));
  state.slotsNow = () => curveSlots(state.chosen, (n) => state.runs.some((r) => r.number === n && state.comparableRun(r)));
  state.statsSig = '';
  // ---------------------------------------------------------------- comparing the chosen runs (#214)
  state.askedHash = window.location.hash; // the address as the page opened, to warn once about runs it names that are not there (#3260)
  state.chosen = new Set(compareFromHash(window.location.hash)); // run numbers chosen for the comparison; the address keeps them (#2365)
  state.details = new Map(); // run number -> {sig, data}: the results read for the comparison
  state.comparableRun = (r) => r.status === 'done' && !r.config_error;
  state.cmpSig = '';
  return state;
}
