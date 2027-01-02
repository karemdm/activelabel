// @ts-check
/* Step 6, Models: the saved models (from training runs, public ones and own ones sent as a file, #728), comparing the
 * chosen ones, downloading, choosing the current one and pre-annotating with one. */
import { openBatchPredict } from './batch_predict.js';
import { compareBar, compareTable, isBestFold, mapSource } from './compare.js';
import { configFields } from './compare_config.js';
import { evaluateControl, evaluationResult, evaluationStore, openApp, resumeControl } from './model_evaluation.js';
import { offersMaps, openGradcam, rowState } from './model_gradcam.js';
import { addModelMenu } from './model_add_menu.js';
import { exportBlocks, exportMenu, exporting, exportCheck } from './model_export.js';
import { modelFullName } from './model_picker.js';
import { openAddPublic, publicLicenceKey, publicStats } from './model_public.js';
import { busyNumbers, keepModels, listFooter, modelsSearch, openAtFirst, pageOf, SEARCH_FROM } from './models_list.js';
import { modelsTable, sortedModels } from './models_table.js';
import { metricName, startName } from '../common/names.js';
import { importPackageDialog, isImported, originText } from './model_package.js';
import { blockerText, cancelCheck, checkLine, checking, isOwn, ownSettingsDialog, ownUploadDialog, startCheck } from './own_model.js';
import { staleCount } from '../datasets/split_math.js';
import { foldsNote, replicaText } from '../training/run_format.js';
import { MAX_MODEL_NOTE } from '../common/limits.js';
import { countModels, firstRead } from '../project/step_counts.js';
import { forgetThresholds } from '../annotator/review_queue.js';
import { api, readOnce } from '../../shell/api.js';
import { confirmDialog, once, openModal, dialogCancelButton, returnFocus } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { fmtBytes, fmtDateTime, fmtMetric, num, t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { emptyState } from '../../shell/widgets.js';

/** The facts and the license of a public model, as the dialog that adds one says them. */
export { exportCheck, publicLicenceKey, publicStats };

/**
 * What the models panel needs from the project page.
 *
 * @typedef {object} ModelsPage
 * @property {{project: {task: string, classes: string[]}, weightless: Set<number>, models: object[], modelCount: number, currentModel: number|null, panels: {images: {showIds: (ids: string[], n: number, text?: string, evaluation?: boolean) => void}, training: {count: () => void, refresh: () => void}, annotations: {preannotateWith: (model: number) => void}}}} ctx
 *   The project page's shared state.
 * @property {number} projectId The project.
 * @property {() => void} renderStepper Draws the steps again (their counts changed).
 * @property {(tab: string, keep?: boolean) => void} showTab Shows another step.
 */

/**
 * What one models panel keeps.
 *
 * @typedef {object} ModelsState
 * @property {ModelsPage} page What the project page gives the step.
 * @property {ModelsPage['ctx']} ctx The project page's shared state.
 * @property {number} projectId The project.
 * @property {() => void} renderStepper Draws the steps again.
 * @property {ModelsPage['showTab']} showTab Shows another step.
 * @property {HTMLElement} node The panel's section.
 * @property {{node: HTMLElement, mounted: boolean, mount?: () => unknown, show?: () => unknown, refresh?: () => void, count?: () => Promise<void>}} panel What the page gets back.
 * @property {HTMLElement} box Holds the models.
 * @property {HTMLElement} announcer The live region.
 * @property {Record<string, string>} labels The catalogue's name of each model.
 * @property {string|null} [labelsTask] The project type the names were read for.
 * @property {Map<number, number>|null} staleOf Dataset version to its count of changed images, read when two models are compared.
 * @property {object[]} catalog The catalog.
 * @property {any[]} models The saved models as last read.
 * @property {boolean} quiet Whether a read does not toast its error.
 * @property {boolean} full Whether the next read reads every model (else only the busy ones, #1765).
 * @property {boolean} [loaded] Whether the panel read the models once.
 * @property {object|null} [maps] The state of the project's heat maps (one set), for the model rows (#2362).
 * @property {boolean} [opening] Whether the first read after mounting is not over.
 * @property {{promise: Promise<object>, until: number}|null} [firstRead] The read of the status line, for the first read of the panel to share (#2112).
 * @property {number} rev Counts the changes of the models read, for the signature of what the table shows.
 * @property {{query: string, page: number}} view The search typed and the page of the table (0-based).
 * @property {HTMLElement} toolbar The search bar (kept between redraws).
 * @property {string} sig What the table showed last.
 * @property {boolean|null} publicAvailable Whether the catalog has public models for this project type, null until known.
 * @property {Set<number>} chosen The models chosen for the comparison.
 * @property {Set<number>} open The models unfolded under their row.
 * @property {boolean} opened Whether the first unfolding was done.
 * @property {object|null} sort How the table is sorted.
 * @property {ReturnType<typeof evaluationStore>} [evals] The evaluation of each model.
 * @property {{worst: (ids: string[], n: number) => void, errors: (ids: string[], n: number, cls: string) => void, openApp: (result: object) => unknown, thumb: (id: string) => string}} [evalWays] What the evaluation results can do.
 * @property {{start: (ms?: number) => Promise<unknown>}} [poller] Reads the models while one is busy.
 * @property {{publicAvailable: () => boolean, onPublic: (trigger: HTMLElement) => unknown, onOwn: (trigger: HTMLElement) => unknown, onPackage: (trigger: HTMLElement) => unknown}} [addWays] The ways to add a model.
 * @property {HTMLElement} [mdActions] The buttons of the header.
 */

/**
 * The Models step: the saved models, comparing, downloading, choosing the current one and adding one.
 *
 * @param {ModelsPage} page What the project page gives the step.
 * @returns {object} The panel: its `node` and the functions the page calls (`mount`, `show`, `refresh`, `count`).
 */
export function modelsPanel(page) {
  const node = el('section', { class: 'panel', id: 'panel-models', 'aria-label': t('step.models') });  // the page's h1 is the title (#1766)
  /** @type {ModelsState} */
  const state = {
    page, ctx: page.ctx, projectId: page.projectId, renderStepper: page.renderStepper, showTab: page.showTab, node, panel: { node, mounted: false },
    box: el('div', { class: 'md-body' }), announcer: el('p', { class: 'sr-only', 'aria-live': 'polite' }), labels: {},
    staleOf: null, // dataset version -> images changed after it was made (#958), read when two models are compared
    catalog: [], models: [], quiet: false, // the reads after the first one do not toast their errors
    full: true, rev: 0, view: { query: '', page: 0 }, toolbar: null,
    sig: '', publicAvailable: null, // whether the catalog has public models for this project type (asked once; null = not known yet)
    chosen: new Set(), // the models chosen for the comparison (#214): only trained ones have metrics to compare
    open: new Set(), // the models unfolded under their row
    opened: false, sort: null,
  };
  /* the evaluation of each model (#611): its job, and what it found */
  state.evals = evaluationStore(state.projectId, () => {
    state.sig = '';
    draw(state);
    if (state.evals.busy()) { state.quiet = true; state.poller.start(1000); }
  });
  state.evalWays = {
    worst: (ids, n) => { state.ctx.panels.images.showIds(ids, n, '', true); state.showTab('images', true); },
    /* Show errors of a row of the table of classes (#4107): only the images of that class the model got wrong */
    errors: (ids, n, cls) => { state.ctx.panels.images.showIds(ids, n, t('md.eval_errors_chip', { class: cls, n, count: num(ids.length) }), true); state.showTab('images', true); },
    openApp: (result) => openApp(state.page, result),
    thumb: (id) => `/api/projects/${state.projectId}/images/${encodeURIComponent(id)}/thumb`,
  };
  state.poller = poll(() => read(state), { every: 2000, tries: Infinity });
  assemblePanel(state);
  return state.panel;
}

/**
 * Builds the panel's nodes and gives the page its functions (`mount`, `show`, `refresh`, `count`).
 *
 * @param {ModelsState} state The panel's state.
 */
function assemblePanel(state) {
  state.addWays = {
    publicAvailable: () => state.publicAvailable !== false,  // no public model for this type: the entry says so
    onPublic: (trigger) => openAddPublic({ projectId: state.projectId, trigger, onAdded: () => load(state, true) }),
    onOwn: (trigger) => addOwn(state, trigger),
    onPackage: (trigger) => importPackage(state, trigger),
  };
  /* the one way to get a model, at the right as the primary action of every step (#2636); Training is in the sidebar */
  state.mdActions = el('div', { class: 'md-head-actions' }, addModelMenu(state.addWays));
  add(state.node,
    el('div', { class: 'ds-head' },
      el('div', null, el('p', { class: 'muted' }, t('md.intro'))),
      state.mdActions),
    state.announcer,
    state.toolbar = modelsSearch((query) => { state.view = { query, page: 0 }; shown(state); }),
    state.box);
  /* the metric names and the numbers of the table carry the language and cannot be swapped in place: drawn again */
  onLanguage(state.node, () => { state.sig = ''; if (state.models.length) draw(state); });
  state.panel.mount = () => { state.opening = true; return load(state); };
  state.panel.show = () => (state.opening ? undefined : load(state, true));   // the page shows the step again at once: the first read is on its way (#2112)
  /** The project changed (its task type may have): model names come from the new catalog. */
  state.panel.refresh = () => {
    state.staleOf = null;   // the names stay until the new catalog is read: a read on its way draws with them, not with bare ids
    state.publicAvailable = null;
    if (state.panel.mounted) load(state, true);
  };
  state.panel.count = () => countModels(state, !state.loaded);   // the first read of the panel shares it (#2112)
}

/**
 * The catalog's name of a model, in the one style of every screen (#668); a public or own model keeps its own.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @returns {string} Its name.
 */
function archName(state, m) {
  return (isOwn(m) ? m.label : state.labels[m.model]) || m.label || m.model;
}
/**
 * Whether a model is a public pretrained one (only a card, no weights of its own).
 * @param {any} m The model.
 * @returns {boolean} Whether it is public.
 */
function isPublic(m) {
  return m.source === 'public';
}
/**
 * Asks once whether the catalog has public models for this project type.
 * @param {ModelsState} state The panel's state.
 */
async function ensurePublic(state) {
  if (state.publicAvailable !== null) return;
  try {
    state.publicAvailable = ((await api('GET', `/projects/${state.projectId}/models/public-catalog?count=true`)).count || 0) > 0;
  } catch (err) { state.publicAvailable = true; }  // the button stays and says why when it is used
}
/**
 * Reads the catalog once, without the hyperparameters (#1765), for the name, family and kind of each model.
 * @param {ModelsState} state The panel's state.
 */
async function ensureLabels(state) {
  const task = state.ctx.project.task;
  if (state.labelsTask === task && Object.keys(state.labels).length) return;
  try {
    const cat = await api('GET', `/training/catalog?type=${encodeURIComponent(task)}&brief=true`);
    state.catalog = cat.models || [];
    state.labels = Object.fromEntries(state.catalog.map((x) => [x.id, modelFullName(x)]));   // replaced whole, never emptied while a read draws
    state.labelsTask = task;
  } catch (err) { /* the catalog ids are shown instead */ }
}
/**
 * Changes a model (its note, or making it the current one), says so, and reads the models again.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @param {object} body The fields to change.
 * @param {string} [message] What to say once changed.
 */
async function change(state, m, body, message) {
  try {
    await api('PATCH', `/projects/${state.projectId}/models/${m.number}`, { json: body });
    if (message) { toast(message, 'success', 3000); state.announcer.textContent = message; }
  } catch (err) { toastError(err); }
  await load(state, true);
}
/**
 * Opens the dialog that edits the note of a model.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @param {HTMLElement} [trigger] The button that opened it: it gets the focus back (#1766).
 */
function editNote(state, m, trigger) {
  const input = el('textarea', { id: 'md-edit-note', rows: '3', maxlength: String(MAX_MODEL_NOTE) }, m.note || '');
  const save = el('button', { type: 'submit', class: 'btn primary' }, t('common.save'));
  const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'md-note-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-note-t' }, t('md.note_title', { n: m.number })),
      el('div', { class: 'field' }, el('label', { for: 'md-edit-note' }, t('md.note')), input),
      el('div', { class: 'form-actions' }, dialogCancelButton(), save)));
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    dlg.close();
    await change(state, m, { note: input.value }, t('md.note_saved'));
  });
  dlg.addEventListener('close', () => { dlg.remove(); if (trigger && trigger.isConnected) trigger.focus(); });
  document.body.appendChild(dlg);
  openModal(dlg, { dirty: true });
  input.focus();
}
/**
 * What deleting a model removes, by where it came from: a public model, a file sent, a package imported (no training
 * run of this project) or a training run of this project.
 * @param {any} m The model.
 * @returns {string} The sentence.
 */
export function deleteWhat(m) {
  if (isPublic(m)) return t('md.delete_text_public');
  if (isOwn(m)) return t('md.delete_text_own');
  if (isImported(m)) return t('md.delete_text_imported');
  return t(m.run_deleted ? 'md.delete_text_norun' : 'md.delete_text');
}
/**
 * Asks, then deletes a model.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 */
async function removeModel(state, m) {
  const pending = m.pending_images ? tn('md.delete_text_pending', m.pending_images) : null;   // its suggestions stay to review (#1808)
  const text = [deleteWhat(m), t('md.delete_text_eval'), m.current ? t('md.delete_text_current') : null, pending].filter(Boolean).join(' ');
  try {
    const ok = await confirmDialog({
      title: t('md.delete_title', { n: m.number }), text, confirmLabel: t('md.delete'),
      work: () => api('DELETE', `/projects/${state.projectId}/models/${m.number}`, { json: { confirm: true } }),
    });
    if (!ok) return;
    forgetThresholds(state.projectId, `m${m.number}`);   // the threshold typed for its suggestions (#4441)
    if (m.run != null) state.ctx.weightless.add(m.run);
    toast(t('md.deleted', { n: m.number }), 'success', 3000);
  } catch (err) { toastError(err); }
  await load(state, true);
  state.ctx.panels.training.count();
  state.ctx.panels.training.refresh();
}
/**
 * The classes renamed since the model was trained (#521).
 * @param {any} m The model.
 * @returns {string[][]} Each `[name it was trained with, name now]`.
 */
function renamedClasses(m) {
  return (m.trained_classes || []).map((c, i) => [c, (m.classes || [])[i]]).filter(([from, to]) => to && from !== to);
}
/**
 * Whether a model can be used here: not blocked by what it still needs.
 * @param {any} m The model.
 * @returns {boolean} Whether pre-annotating, evaluating and predicting are offered.
 */
function canAct(m) {
  return !m.blocker;
}
/**
 * What a model unfolds under its row (#1433): where it comes from, its results, the note, the actions and the evaluation.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @returns {HTMLElement} The detail.
 */
function modelDetail(state, m) {
  const res = m.results || {};
  const val = (res.val || {})[m.metric];
  const test = (res.test || {})[m.metric];
  const id = `model-${m.number}`;
  const evaluated = evaluationResult(m, state.evals.get(m.number), state.evalWays);
  const qualified = isImported(m) || isBestFold(m) || !!replicaText(res.replicas, m.metric);
  return el('div', { class: `md-detail${evaluated ? ' has-eval' : ''}`, id },
    isOwn(m) ? ownMeta(m) : isPublic(m)
      ? el('p', { class: 'muted tr-meta' }, t(m.open_vocabulary ? 'md.public_meta_open' : 'md.public_meta', { date: fmtDateTime(m.created) }))
      : el('p', { class: 'muted tr-meta' }, (isImported(m) ? [originText(m), startName(m.start)] : [t(m.dataset_deleted ? 'md.dataset_deleted' : 'tr.dataset_short', { n: m.dataset }), startName(m.start), t('md.from_run', { n: m.run })]).join(' · '),
        el('span', { class: 'md-phone-only' }, ` · ${fmtDateTime(m.created)}`)),   // the Created column has it, except on a phone (#2087)
    isOwn(m) ? checkLine(m) : null,
    isOwn(m) && blockerText(m) ? el('p', { class: 'muted md-own-blocker' }, icon('info', 14), ` ${blockerText(m)}`) : null,
    (isPublic(m) || isOwn(m)) && Object.keys(m.mapping || {}).length
      ? el('details', { class: 'md-mapping' }, el('summary', null, tn('md.classes_n', new Set(Object.values(m.mapping || {})).size)),
        el('p', null, el('span', { class: 'muted' }, `${t('md.mapping')}: `),
          Object.entries(m.mapping || {}).map(([from, to]) => (from === to ? from : `${from} → ${to}`)).join(', ')))
      : isPublic(m) || isOwn(m) ? null : el('p', { class: 'tr-facts' },
        /* the metric value leads the card in mono (#867); the words around it stay in the text font */
        /* one name for the metric, then the part each number comes from (#2360) */
        /* the plain validation and test values are the columns of the row (#2636): said again only with what qualifies them */
        /* with no qualified value the hash leads the line, so it starts without a separator */
        m.sha256 && !qualified ? el('span', { class: 'muted md-sha', title: m.sha256 }, t('md.sha256', { hash: m.sha256.slice(0, 8) })) : null,
        val != null && qualified ? el('strong', null, `${metricName(m.metric)}: `, el('span', { class: 'muted md-part-name' }, t('md.val_label')), ' ', el('span', { class: 'md-metric-v' }, fmtMetric(val))) : null,
        val != null && isImported(m) ? el('span', { class: 'muted', 'data-testid': 'md-measured-origin' }, ` (${t('md.measured_origin')})`) : null,
        val != null && isBestFold(m) ? el('span', { class: 'muted' }, ` (${t('md.best_fold')})`) : null,
        val != null && replicaText(res.replicas, m.metric) ? el('span', { class: 'muted' }, ` (${t('md.best_seed')})`) : null,
        isBestFold(m) && typeof m.value === 'number' ? explained(el('span', { class: 'muted', 'data-testid': 'md-folds-mean' }, ` · ${t('md.mean_folds_value', { v: fmtMetric(m.value) })}`), foldsNote(test != null, res.fold_epoch === 'last')) : null,
        replicaText(res.replicas, m.metric) ? el('span', { class: 'muted', 'data-testid': 'md-replicas' }, ` · ${replicaText(res.replicas, m.metric)}`) : null,
        test != null ? el('span', { class: qualified ? null : 'md-phone-only' }, ` · ${t('md.test_value', { v: fmtMetric(test) })}`, isBestFold(m) ? el('span', { class: 'muted' }, ` (${t('md.test_no_selection')})`) : null) : null,
        el('span', { class: 'muted md-phone-only' }, ` · ${fmtBytes(m.size || 0)}`),   // the Size column has it, except on a phone (#2087)
        m.sha256 && qualified ? el('span', { class: 'muted md-sha', title: m.sha256 }, ` · ${t('md.sha256', { hash: m.sha256.slice(0, 8) })}`) : null),
    m.mixed_units ? el('p', { class: 'muted md-mixed-units' }, icon('info', 14), ` ${t('md.mixed_units')}`) : null,   // a model saved before the normalized error: its score mixes the units of the targets (#3180)
    renamedClasses(m).length ? el('p', { class: 'muted md-renamed' }, icon('info', 14), ` ${t('md.renamed', { list: renamedClasses(m).map(([from, to]) => `${from} → ${to}`).join(', ') })}`) : null,
    m.note ? el('p', { class: 'md-note', translate: 'no' }, m.note) : null,   // edited from the row's menu, as a version's note (#2636)
    el('div', { class: 'tr-actions' },
      /* the current model leads on to pre-annotation: its button is the screen's one primary (#336) */
      canAct(m) ? el('button', { type: 'button', class: `btn small${m.current ? ' primary' : ''}`, 'data-act': 'preannotate', onclick: () => { state.showTab('annotations'); state.ctx.panels.annotations.preannotateWith(m.number); } }, icon('wand', 14), t('md.preannotate')) : null,
      canAct(m) ? evaluateControl(m, state.evals) : null,
      canAct(m) ? resumeControl(m, state.evals) : null,
      m.blocker || !offersMaps(m) ? null : el('button', { type: 'button', class: 'btn small', 'data-act': 'gradcam', 'aria-label': t('md.gradcam_aria', { n: m.number }), title: t('md.gradcam_help'), onclick: (e) => openMaps(state, m, /** @type {HTMLElement} */ (e.currentTarget)) }, icon('search', 14), t('md.gradcam')),
      ...(isOwn(m) ? ownActions(state, m) : []),
      batchButton(state, m),
      isPublic(m) || isOwn(m) ? null : exportMenu(state, m),
      isPublic(m) ? el('span', { class: 'muted md-export' }, t('md.public_weights')) : null,
      ...(isPublic(m) || isOwn(m) ? [] : exportBlocks(state, m))),
    evaluated);
}
/**
 * The button that predicts on a batch of images: the only secondary action of a model besides its Export menu, so it
 * is a button and not a menu of one item.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @returns {HTMLElement|null} The button, or nothing when the model cannot predict.
 */
function batchButton(state, m) {
  if (!canAct(m)) return null;
  return el('button', { type: 'button', class: 'btn small', 'data-act': 'batch-predict', title: t('md.batch_predict_help'), onclick: (e) => openBatchPredict({ projectId: state.projectId, model: m, trigger: e.currentTarget }) }, icon('images', 14), t('md.batch_predict'));
}
/**
 * Shows in the gallery the images of a model's heat maps (#1763).
 * @param {ModelsState} state The panel's state.
 * @param {string[]} ids The images.
 * @param {number} n The model.
 */
function showMapImages(state, ids, n) {
  state.ctx.panels.images.showIds(ids, n, tn('gc.chip', ids.length, { model: n }));
  state.showTab('images', true);
}
/**
 * The models with metrics to compare.
 * @param {ModelsState} state The panel's state.
 * @returns {any[]} The trained and imported models.
 */
function comparable(state) {
  return state.models.filter((m) => !isPublic(m) && !isOwn(m));
}
/**
 * Chooses or unchooses models for the comparison and draws again.
 * @param {ModelsState} state The panel's state.
 * @param {number[]} numbers The models.
 * @param {boolean} on Whether to choose them.
 */
function choose(state, numbers, on) {
  numbers.forEach((n) => (on ? state.chosen.add(n) : state.chosen.delete(n)));
  state.sig = '';
  draw(state);
}
/**
 * Opens the heat maps of a model, with the images of each part of its version so the dialog can say them (#2362);
 * without the versions it opens all the same.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @param {HTMLElement} trigger The button that opened it.
 */
async function openMaps(state, m, trigger) {
  let sizes = null;
  try {
    const d = await api('GET', `/projects/${state.projectId}/datasets`);
    const own = (d.versions || []).find((v) => v.version === m.dataset);
    sizes = own && own.sizes && !Array.isArray(own.sizes.folds) ? own.sizes : null;   // folds: the part is not one count
  } catch (err) { sizes = null; }
  openGradcam({ projectId: state.projectId, model: m, trigger, sizes, showImages: (ids) => showMapImages(state, ids, m.number), onChange: (s) => setMaps(state, s) });
}
/**
 * Keeps the state of the heat maps (one set per project) and draws the rows again when it changed (#2362).
 * @param {ModelsState} state The panel's state.
 * @param {object|null} s The state the server answered.
 */
function setMaps(state, s) {
  const before = JSON.stringify(state.maps);
  state.maps = s;
  if (JSON.stringify(s) === before) return;
  state.sig = '';
  if (state.models.length) draw(state);
}
/**
 * Reads the state of the heat maps, for the rows, when some model can have them.
 * @param {ModelsState} state The panel's state.
 */
async function readMaps(state) {
  if (!state.models.some(offersMaps)) { state.maps = null; return; }
  try { setMaps(state, await api('GET', `/projects/${state.projectId}/gradcam`)); } catch (err) { /* the rows say nothing about the maps */ }
}
/**
 * Reads how many images of each dataset version changed after it was made (#958), once the comparison opens.
 * @param {ModelsState} state The panel's state.
 */
async function ensureStale(state) {
  if (state.staleOf) return;
  state.staleOf = new Map();
  try {
    const d = await api('GET', `/projects/${state.projectId}/datasets`);
    state.staleOf = new Map((d.versions || []).map((v) => [v.version, staleCount(v)]));
  } catch (err) { return; }   // the comparison stays, without the changed versions
  state.sig = '';
  draw(state);
}
/**
 * The comparison of the chosen models, or null with fewer than two.
 * @param {ModelsState} state The panel's state.
 * @returns {HTMLElement|null} The comparison.
 */
function compareBlock(state) {
  const cols = comparable(state).filter((m) => state.chosen.has(m.number)).sort((a, b) => a.number - b.number);
  if (cols.length < 2) return null;
  ensureStale(state);
  const modelOf = (id) => state.catalog.find((x) => x.id === id);
  return compareTable({
    id: 'md-compare', title: t('md.compare'), help: t('md.compare_help'), cols, resultsOf: (m) => m.results, sizeOf: (m) => m.size, versionOf: (m) => m.dataset,
    foldOf: (m) => m.fold, staleOf: (v) => state.staleOf.get(v) || 0, fieldsOf: (m) => configFields(m, modelOf),
    sourceOf: (m) => mapSource(m.results, (state.catalog.find((x) => x.id === m.model) || {}).family),
    head: (m) => [`m${m.number}`, m.current ? el('span', { class: 'md-star', title: t('md.current') }, icon('star', 12)) : null, el('span', { class: 'md-arch' }, archName(state, m))],
    /* the test images of a model are those of the run it was saved from (#2814) */
    difference: { nameOf: (m) => `m${m.number}`, urlOf: (a, b) => (a.run && b.run && !a.child && !b.child ? `/projects/${state.projectId}/runs/${a.run}/paired/${b.run}` : null) },
  });
}
/**
 * What an own model is (#728): its format, its license and where it comes from.
 * @param {any} m The model.
 * @returns {HTMLElement} The line.
 */
function ownMeta(m) {
  const facts = [t(`md.own_format_${m.format}`), m.licence ? t('md.own_licence_is', { licence: m.licence }) : t('md.own_no_licence'), m.origin || null, fmtDateTime(m.created)];
  return el('p', { class: 'muted tr-meta' }, facts.filter(Boolean).join(' · '));
}
/**
 * The buttons of a model sent as a file: its settings and its check.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @returns {HTMLElement[]} The buttons.
 */
function ownActions(state, m) {
  if (checking(m)) {
    return [el('button', { type: 'button', class: 'btn small', 'data-act': 'own-cancel', onclick: once(async () => { await cancelCheck(state.projectId, m); await load(state, true); }) }, t('md.own_check_cancel'))];
  }
  /* what an own model still needs is filled only on the current model, the one pre-annotation would use (#336) */
  const lead = (blockers) => (m.current && blockers.includes(m.blocker) ? 'btn small primary' : 'btn small');
  const settings = el('button', { type: 'button', class: lead(['settings', 'mapping', 'licence']), 'data-act': 'own-settings',
    onclick: (e) => ownSettingsDialog({ projectId: state.projectId, model: m, catalog: state.catalog, projectClasses: (state.ctx.project.classes || []), archName: (x) => state.labels[x.id] || x.id, trigger: e.currentTarget, onSaved: () => load(state, true) }) },
  icon('edit', 14), t('md.own_settings'));
  const check = el('button', { type: 'button', class: lead(['check']), 'data-act': 'own-check',
    onclick: once(async () => { await startCheck(state.projectId, m); await load(state, true); }) }, t((m.check || {}).status === 'done' ? 'md.own_check_again' : 'md.own_check'));
  return [settings, check];
}
/**
 * Opens the dialog that imports a model package.
 * @param {ModelsState} state The panel's state.
 * @param {HTMLElement} trigger What opened it (it gets the focus back).
 */
function importPackage(state, trigger) {
  importPackageDialog({ projectId: state.projectId, trigger, onAdded: () => load(state, true) });
}
/**
 * Opens the dialog that sends a model file.
 * @param {ModelsState} state The panel's state.
 * @param {HTMLElement} trigger What opened it (it gets the focus back).
 */
function addOwn(state, trigger) {
  ownUploadDialog({ projectId: state.projectId, trigger, onAdded: () => load(state, true) });
}
/**
 * Redraws, keeping the keyboard focus on the same button of the same model.
 * @param {ModelsState} state The panel's state.
 * @param {() => void} paint Draws the models.
 */
function refocus(state, paint) {
  const a = /** @type {HTMLElement|null} */ (document.activeElement);
  const act = a && state.box.contains(a) && a.dataset ? a.dataset.act : null;
  const owner = act ? a.closest('[id^="model-"]') : null;
  const ownerId = owner ? owner.id : null;
  paint();
  if (!act) return;
  const scope = (ownerId && document.getElementById(ownerId)) || state.box;
  const again = /** @type {HTMLElement|null} */ (scope.querySelector(`[data-act="${act}"]`) || scope.querySelector('[data-act]'));
  if (again) again.focus();
}
/**
 * What the table of the models needs of the step (#1433).
 * @param {ModelsState} state The panel's state.
 * @returns {object} The table's environment.
 */
function tableEnv(state) {
  return {
    open: state.open, sort: state.sort, arch: (m) => archName(state, m), detail: (m) => modelDetail(state, m), busy: exporting,
    maps: (m) => rowState(state.maps, m.number),
    toggle: async (n) => { if (state.open.has(n)) state.open.delete(n); else state.open.add(n); await shown(state); returnFocus(state.box.querySelector(`.md-toggle[data-n="${n}"]`)); },
    onSort: (sort) => { state.sort = sort; shown(state); },
    choose: (n, on) => choose(state, [n], on),
    makeCurrent: (m) => change(state, m, { current: true }, t('md.made_current', { n: m.number })),
    remove: (m) => removeModel(state, m),
    editNote: (m, trigger) => editNote(state, m, trigger),
  };
}
/**
 * Draws the models (only when what they show changed), or the empty state, keeping the keyboard focus where it was.
 * @param {ModelsState} state The panel's state.
 */
function draw(state) {
  const s = state.rev + String(state.publicAvailable) + [...state.chosen].join(',') + state.evals.signature() + [...state.open].join(',') + JSON.stringify(state.sort) + JSON.stringify(state.view);
  if (s === state.sig) return;
  state.sig = s;
  state.toolbar.hidden = state.models.length < SEARCH_FROM && !state.view.query;
  if (!state.models.length) {
    state.mdActions.hidden = true;  // the ways to get a model are offered in the empty state instead
    fill(state.box, emptyState('box', { title: t('md.empty_title'), text: state.publicAvailable === false ? t('md.empty_no_public') : t('md.empty') },
      addModelMenu(state.addWays),
      el('a', { class: 'btn', href: '#training' }, t('md.go_training'))));
    return;
  }
  state.mdActions.hidden = false;
  const page = visible(state);
  refocus(state, () => fill(state.box, ...[
    comparable(state).length >= 2
      ? compareBar({ prefix: 'md-cmp', chosen: comparable(state).filter((m) => state.chosen.has(m.number)).length, total: comparable(state).length,
        onAll: (on) => choose(state, comparable(state).map((m) => m.number), on), onClear: () => choose(state, [...state.chosen], false) })
      : null,
    modelsTable(state.chosen, page.rows, tableEnv(state)),
    ...listFooter({ total: page.total, all: state.models.length, page: page.page, query: state.view.query, onGo: (p) => goTo(state, p), onClear: () => clearSearch(state) }),
    compareBlock(state),
  ].filter(Boolean)));
}
/**
 * Reads the models once.
 * @param {ModelsState} state The panel's state.
 * @returns {Promise<boolean>} Whether to keep reading (an export, a check or an evaluation is busy).
 */
async function read(state) {
  try {
    await ensureLabels(state);
    await ensurePublic(state);
    const only = state.full ? [] : busyNumbers(state);   // while one waits, only the busy models are read again
    const d = await readOnce(firstRead(state.ctx, 'models'), !only.length && !state.loaded, () => api('GET', `/projects/${state.projectId}/models${only.length ? `?numbers=${only.join(',')}` : ''}`));   // shared with the status line's read (#2112)
    keepModels(state, d.models || [], only);
    state.full = false;
    state.loaded = true;
    state.evals.setActive(d.evaluating);
    await readMaps(state);
    openAtFirst(state);
    await state.evals.sync(evaluatedShown(state));
    state.ctx.modelCount = state.models.length;
    state.ctx.models = state.models;   // the overview lists them (#861)
    state.ctx.currentModel = d.current;
    state.renderStepper();
    draw(state);
  } catch (err) { if (!state.quiet) toastError(err); }
  state.quiet = true;
  state.opening = false;
  return !state.node.hidden && (busyNumbers(state).length > 0 || state.evals.busy() || isActiveJob(state.maps));
}
/**
 * Reads the models now, or at the next poll.
 * @param {ModelsState} state The panel's state.
 * @param {boolean} [isQuiet] Whether a failed read stays silent.
 * @returns {Promise<unknown>} When the read is done.
 */
function load(state, isQuiet = false) { state.quiet = isQuiet; state.full = true; return state.poller.start(); }
/**
 * The page of the table: the models that match the search, sorted, cut to the page.
 * @param {ModelsState} state The panel's state.
 * @returns {{rows: object[], total: number, page: number}} The page.
 */
function visible(state) {
  const arch = (m) => archName(state, m);
  return pageOf(state.models, state.view, arch, (rows) => sortedModels(rows, { sort: state.sort, arch }));
}
/**
 * The models whose evaluation the screen shows (unfolded on the page, with one) or waits for: the only ones read (#1765).
 * @param {ModelsState} state The panel's state.
 * @returns {number[]} Their numbers.
 */
function evaluatedShown(state) {
  return visible(state).rows.filter((m) => (state.open.has(m.number) && Object.keys(m.evaluation || {}).length) || isActiveJob(state.evals.get(m.number))).map((m) => m.number);
}
/**
 * Draws what changed in the view (the search, the page, a model unfolded), reading the evaluations it now shows.
 * @param {ModelsState} state The panel's state.
 */
async function shown(state) {
  state.sig = '';
  draw(state);
  const before = state.evals.signature();
  await state.evals.sync(evaluatedShown(state));
  if (state.evals.signature() !== before) { state.sig = ''; draw(state); }
}
/**
 * Shows another page of the table and puts the keyboard on the pager's current page.
 * @param {ModelsState} state The panel's state.
 * @param {number} page The page (0-based).
 */
async function goTo(state, page) {
  state.view = { ...state.view, page };
  await shown(state);
  const current = /** @type {HTMLElement|null} */ (state.box.querySelector('#md-pager [aria-current="page"]'));
  if (current) current.focus();
}
/**
 * Clears the search and gives the keyboard back to it.
 * @param {ModelsState} state The panel's state.
 */
function clearSearch(state) {
  const input = /** @type {HTMLInputElement} */ (state.toolbar.querySelector('input'));
  input.value = '';
  state.view = { query: '', page: 0 };
  shown(state);
  input.focus();
}
