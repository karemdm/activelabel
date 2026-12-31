// @ts-check
/* The Training step, the new run: the state it keeps (`NewRunState`, one object that each function of the
 * view receives) and the reading of what it is made from: the catalog, the licenses, the augmentations and the
 * dataset versions. */
import { DEFAULT_LIMITS } from './grid_plan.js';
import { presetReplicas } from './new_run_replicas.js';
import { defaultModel } from '../models/model_picker.js';
import { segModeOf, trainKinds } from '../common/seg_mode.js';
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/**
 * What the step gives the dialog.
 *
 * @typedef {object} NewRunEnv
 * @property {() => Promise<object>} ensureCatalog Reads the catalog (the names of every run's model).
 * @property {{project: {task: string, id?: number|string, keypoint_flip_pairs?: unknown}}} ctx The project page's shared state.
 * @property {{models: object[], grid?: object, default_arch?: object}} catalog The catalog read.
 * @property {number|string} projectId The project.
 * @property {(quiet?: boolean) => Promise<unknown>} load Reads the runs again.
 * @property {HTMLElement} node The step's panel.
 * @property {(view: HTMLElement) => void} show Puts the view of the new run in the page, in place of the list of the runs.
 * @property {(started?: boolean) => void} close Takes the view away (Cancel, or the run was started) and puts the list back.
 */

/**
 * What the form is set to: the choices the person made.
 *
 * @typedef {object} NewRunChoices
 * @property {number|null} dataset The dataset version (null until the person picks one: a repeated run's version is gone).
 * @property {string} fold `'all'` or the number of one fold.
 * @property {string} family The model family.
 * @property {string} model The model id.
 * @property {string} start How the training starts (`transfer`, `finetune` or `scratch`).
 * @property {string} mode `single`, `grid`, `random` or `replicas`.
 * @property {string} metric The selection metric.
 * @property {Record<string, string|boolean>} vals The typed value of each setting.
 * @property {Record<string, string[]>} sel The values ticked for each setting with choices.
 * @property {Record<string, string>} scale `linear` or `log` for each range of a random search.
 * @property {{trials: string, seed: string}} search The trials and seed of a random search.
 * @property {string} replicas The number of seeds replicas train, as typed.
 * @property {Record<string, Record<string, unknown>>} aug The settings of each augmentation technique.
 * @property {string|null} augLevel The preset level of the augmentation, `custom` for the person's own list.
 * @property {Set<string>} augBad The augmentation settings with a wrong value.
 * @property {Record<string, string>} augRange The allowed range of each augmentation setting, for the messages.
 * @property {{exists?: boolean, packages?: Record<string, string>, devices?: string[], gpu?: boolean, default_size?: number, build_mismatch?: boolean}|null} env
 *   The training environment, null until it answers.
 */

/**
 * What one new run keeps while it is open.
 *
 * @typedef {object} NewRunState
 * @property {NewRunEnv} env What the step gives the dialog.
 * @property {HTMLElement} trigger The button that opened it (the focus returns to it).
 * @property {Element|null} opener The element that had the focus when it opened.
 * @property {number|null} version The dataset version proposed first.
 * @property {object|null} preset The configuration of a run to repeat, with its `number` and `device`.
 * @property {{family?: string, network?: string, size?: string}} asked The family, network and size the address names (#4098).
 * @property {() => void} onChange Reads the form again after any change.
 * @property {{models: object[], grid?: object, default_arch?: object}} cat The catalog of the project's mode.
 * @property {object[]} versions The dataset versions, newest first.
 * @property {{kinds?: Record<string, {techniques: object[], presets: object}>}} augCat The augmentation catalog.
 * @property {{id: string, name: string, package: string, url: string, accepted: boolean}[]} licences The licenses of the families that have one.
 * @property {{max: number, warn_at: number}} limits Most trainings of a grid, and where the screen starts to warn.
 * @property {object[]} allModels Every model of the catalog.
 * @property {string[]} kinds The kinds of task the project's mode trains (more than one: the Tipo is chosen).
 * @property {string|null} kind The kind chosen.
 * @property {object[]} models The models of the kind chosen (one array refilled at each change).
 * @property {object} defaultArch The default architecture of each family.
 * @property {string[]} recommendedIds The ids of the models the project type recommends, best first (#3554).
 * @property {Record<string, any>|null} [recommended] The recommended model that can be chosen (its family is not waiting for a license).
 * @property {NewRunChoices} st What the form is set to.
 * @property {object|null} shownModel The model the form holds values of.
 * @property {boolean} touched Whether the person (or the repeated run) chose a model: the size to suggest then stays out.
 * @property {object[]} active The specs of the settings shown now.
 * @property {Record<string, any[]>} reads The values read of each setting.
 * @property {Record<string, string>} ranges `linear` or `log` for each setting read as a range of a random search.
 * @property {Record<string, HTMLElement>} errEls The message node of each setting.
 * @property {Record<string, HTMLElement>} defaultEls The "Default: X" line of each setting (#4100).
 * @property {Record<number, object|null>} sizes The image and object sizes of each version, for the size suggestions.
 * @property {boolean} planBlocked Whether the server's plan refused the selection.
 * @property {ReturnType<typeof setTimeout>|null} planTimer The timer of the next plan request.
 * @property {number} planSeq The number of the last plan request, so that an older answer is ignored.
 * @property {object|null} presetAny The model of the repeated run in the whole catalog.
 * @property {object|null} presetModel The model of the repeated run, null when it left the catalog or waits for its license.
 * @property {object|null} first The model proposed first.
 * @property {string} [firstFamily] The family proposed first.
 * @property {object} [shown] The model the form starts with.
 * @property {string[]} [FAMILIES] The families listed.
 * @property {(k: string|null) => object[]} [ofKind] The models of a kind.
 * @property {(f: string) => {id: string, name: string, package: string, url: string, accepted: boolean}|null} [licenceOf] The license of a family.
 * @property {(f: string) => boolean} [blocked] Whether a family waits for its license.
 * @property {() => string[]} [familiesOf] The families that have a model for the kind chosen.
 * @property {(f: string) => string|null} [familyReason] Why a family cannot be chosen, null when it can.
 * @property {() => any} [versionOf] The dataset version chosen.
 * @property {() => any} [modelNow] The model chosen.
 * @property {() => {techniques: object[], presets: object}} [augKind] The augmentation techniques of the model's kind.
 * @property {() => string[]} [augLevels] The augmentation levels chosen.
 * @property {() => *} [projectPairs] The project's left/right pairs, null while not defined.
 * @property {(id: string, ...opts: Node[]) => HTMLSelectElement} [sel] Makes a select.
 * @property {HTMLButtonElement} [create] The button that starts the run, "Train on N examples" (#4098).
 * @property {HTMLDetailsElement} [reviewBox] What each training will queue with, from the server's plan (folded).
 * @property {object|null} [review] The review of the last plan (drawn again when the language changes).
 * @property {object|null} [reviewPlan] The last plan (its estimated time is written in the current language).
 * @property {HTMLElement} [formError] The error of the form.
 * @property {HTMLElement} [blockedWhy] Why "Start" is off.
 * @property {HTMLSelectElement} [datasetSel] The dataset version.
 * @property {HTMLSelectElement} [foldSel] The fold.
 * @property {HTMLElement} [foldField] The field of the fold.
 * @property {HTMLElement} [staleNote] The note of a version whose labels changed afterwards.
 * @property {HTMLElement} [familyBox] The families, one choice each (#4098).
 * @property {HTMLElement} [familyNote] The hint of the families, and why the one chosen is off with the button of its license.
 * @property {HTMLElement} [modelNote] The packages the model needs.
 * @property {HTMLElement} [modelChanges] What a change of model did to the settings.
 * @property {HTMLElement} [lrNote] The warning of an optimizer and learning rate that tend to predict one class.
 * @property {HTMLElement} [sizeNote] The size suggestions.
 * @property {HTMLElement} [cpuWarning] The warning of a very large network on the CPU.
 * @property {{archField: HTMLElement, variantField: HTMLElement, summary: HTMLElement, setFamily: (f: string, m: object) => void, setSuggested: (size: number, apply: boolean) => void}} [picker]
 *   The cards of the architecture (step 1) and of the size (step 2), and the summary of the choice (#4098).
 * @property {{node: HTMLElement, ids: () => string[], select: (ids: string[]) => void, setPrimary: (m: object) => void}} [compare]
 *   The other models to train in a grid.
 * @property {HTMLElement} [compareBox] Holds the comparison of models.
 * @property {HTMLElement} [kindNote] The note of the semantic kind.
 * @property {HTMLElement|null} [kindField] The field of the kind, null when the project has one.
 * @property {HTMLElement} [startHelp] The help of the way to start.
 * @property {Record<string, HTMLInputElement>} [startInputs] The radio of each way to start.
 * @property {Record<string, HTMLElement>} [startLabels] The label of each way to start.
 * @property {HTMLElement} [startBox] Holds the ways to start.
 * @property {HTMLElement} [modeBox] Holds the modes.
 * @property {HTMLElement} [modeHelp] The help of the mode.
 * @property {HTMLElement} [searchBox] The trials and seed of a random search.
 * @property {HTMLElement} [searchErr] What is wrong in the search fields (set by `searchFields`).
 * @property {HTMLElement} [replicaBox] The number of seeds of the replicas.
 * @property {HTMLElement} [replicaErr] What is wrong in the replicas field (set by `replicaFields`).
 * @property {HTMLElement} [replicaSeeds] The seeds the replicas train (set by `replicaFields`).
 * @property {HTMLElement} [drawnBox] The values a random search draws.
 * @property {HTMLElement} [summary] The count of the trainings.
 * @property {boolean} [acted] Whether the person has left a field of the dialog: until then what the grid or search still needs is a plain hint, not red (#3177).
 * @property {boolean} [needMessage] Whether the summary says what the grid or search still needs (the footer then says it, not the form).
 * @property {HTMLElement} [countFoot] The same count beside "Start".
 * @property {HTMLElement} [estimate] The time and download the server estimates.
 * @property {HTMLElement} [planError] The problem the server's plan found.
 * @property {HTMLElement} [planNote] The note on the double compensation of the plan.
 * @property {HTMLSelectElement} [metricSel] The selection metric.
 * @property {HTMLSelectElement} [deviceSel] The device.
 * @property {HTMLElement} [deviceField] The device's field, first of "More options" (#4104).
 * @property {HTMLElement} [paramsBox] Holds the settings.
 * @property {HTMLElement} [advLine] What differs from the defaults.
 * @property {HTMLDetailsElement} [advBox] The settings, closed by default.
 * @property {HTMLDetailsElement} [moreBox] The settings that are rarely changed ("More options").
 * @property {HTMLButtonElement} [restoreBtn] "Restore defaults", shown when a setting differs from its default.
 * @property {HTMLElement} [moreInner] Holds the rarely changed settings.
 * @property {HTMLElement} [augBox] The augmentation techniques.
 * @property {HTMLElement} [repeatNote] What changed since the repeated run.
 * @property {HTMLElement} [formMain] The steps and the column "This run".
 * @property {HTMLElement} [side] The column "This run" beside the steps: the examples of each class, the images measured on, the weights (#4098).
 * @property {HTMLFormElement} [form] The form.
 * @property {HTMLElement} [view] The view of the new run, in the page in place of the list of the runs.
 * @property {object} [preview] The preview of the augmentation (set by `previewState`).
 */

/**
 * Reads the catalog, the licenses, the augmentations and the dataset versions, and puts them in a new state, with
 * the model the form starts with.
 *
 * @param {object} o
 * @param {NewRunEnv} o.env What the step gives the dialog.
 * @param {HTMLElement} o.trigger The button that opened it.
 * @param {number|null} o.version The dataset version proposed first.
 * @param {object|null} o.preset The configuration of a run to repeat.
 * @param {{family?: string, network?: string, size?: string}} [o.asked] The choice the address names.
 * @param {() => void} o.onChange Reads the form again after any change.
 * @returns {Promise<NewRunState|null>} The state; null when something could not be read or there is nothing to train
 *   (the reason is shown).
 */
export async function createState({ env, trigger, version, preset, asked = {}, onChange }) {
  const opener = document.activeElement; // the empty state's own button when the header one is hidden
  let cat;
  let licences;
  let augCat;
  let versions;
  try {
    await env.ensureCatalog();   // the names of every run's model
    /* the form offers only the models the project's mode trains (#986): a semantic project no instance one */
    const mode = segModeOf(env.ctx.project);
    cat = mode ? await api('GET', `/training/catalog?type=segmentation&segmentation_mode=${mode}`) : env.catalog;
    licences = (await api('GET', '/training/licences')).licences || [];
    augCat = await api('GET', `/training/augmentations?type=${encodeURIComponent(env.ctx.project.task)}&project_id=${env.projectId}`);
    versions = ((await api('GET', `/projects/${env.projectId}/datasets`)).versions || []).filter((v) => !v.incomplete).sort((a, b) => b.version - a.version);
  } catch (err) { toastError(err); return null; }
  /** @type {NewRunState} */
  const state = {
    env, trigger, opener, version, preset, asked, onChange, cat, versions, augCat, licences, limits: { ...DEFAULT_LIMITS, ...(cat.grid || {}) },
    allModels: cat.models || [], kinds: [], kind: null, models: [], defaultArch: cat.default_arch || {}, recommendedIds: cat.recommended || [], st: null, shownModel: null,
    touched: false, active: [], reads: {}, ranges: {}, errEls: {}, defaultEls: {}, sizes: {}, planBlocked: false, planTimer: null, planSeq: 0,
    presetAny: null, presetModel: null, first: null,
  };
  chooseCatalogModels(state);
  if (!versions.length || !state.first) { toast(t('tr.no_options'), 'error'); return null; }
  initChoices(state);
  return state;
}

/**
 * Works out which models the form offers: the license of each family, the kinds of task, the kind to start with, the
 * family and the model proposed first.
 *
 * @param {NewRunState} state The dialog's state.
 */
function chooseCatalogModels(state) {
  /* a family whose license was not accepted (Ultralytics, AGPL-3.0) cannot be chosen until it is (#213) */
  state.licenceOf = (f) => state.licences.find((l) => l.id === f) || null;
  state.blocked = (f) => !!state.licenceOf(f) && !state.licenceOf(f).accepted;
  /* the Tipo of an instance segmentation project (#986): the instance models first, the semantic ones after the
     change; never one list with both. `models` is one array refilled at each change: the family list, the
     model picker and the comparison read it */
  state.kinds = (trainKinds(state.env.ctx.project) || []).filter((k) => state.allModels.some((m) => m.task_kind === k));
  state.ofKind = (k) => (k ? state.allModels.filter((m) => m.task_kind === k) : state.allModels);
  state.presetAny = state.preset ? state.allModels.find((m) => m.id === state.preset.model) : null;
  state.kind = state.kinds.length > 1 ? (state.presetAny && state.kinds.includes(state.presetAny.task_kind) ? state.presetAny.task_kind : state.kinds[0]) : null;
  if (state.kind && !state.ofKind(state.kind).some((m) => !state.blocked(m.family))) state.kind = state.kinds.find((k) => state.ofKind(k).some((m) => !state.blocked(m.family))) || state.kind;
  state.models = [...state.ofKind(state.kind)];
  /* the model the project type recommends (light and quick on a CPU) is the one proposed, if its family can be chosen (#3554) */
  state.recommended = state.recommendedIds.map((id) => state.models.find((m) => m.id === id && !state.blocked(m.family))).find(Boolean) || null;
  state.firstFamily = state.recommended ? state.recommended.family : (state.models.find((m) => !state.blocked(m.family)) || {}).family;
  state.first = state.recommended || (state.firstFamily ? defaultModel(state.models, state.firstFamily, state.defaultArch) : null);
}

/**
 * Sets what the form starts with: the model (that of a repeated run, unless it left the catalog or waits for its
 * license), the dataset version, the way to start, the mode and the families listed.
 *
 * @param {NewRunState} state The dialog's state, with its models chosen.
 */
function initChoices(state) {
  const { preset, models, versions } = state;
  state.presetModel = preset ? models.find((m) => m.id === preset.model && !state.blocked(m.family)) || null : null;
  const named = preset ? null : modelOfChoice(models, state.asked, state.defaultArch, state.blocked);   // F5 or Back on the address of the new run (#4098)
  state.shown = state.presetModel || named || state.first;
  state.touched = !!(state.presetModel || named); // the person (or the repeated run) chose a model: the size this computer suits is no longer proposed
  const repeated = state.presetModel ? preset : null;
  const asked = versions.find((v) => v.version === state.version);
  state.st = {
    /* a repeated run whose version is gone does not get another one on its own (#1772): the person picks it */
    dataset: asked ? asked.version : preset ? null : versions[0].version, fold: 'all', family: state.shown.family, model: state.shown.id,
    start: repeated ? repeated.start || 'transfer' : 'transfer', mode: repeated && ['grid', 'random', 'replicas'].includes(repeated.mode) ? repeated.mode : 'single', metric: repeated ? repeated.metric || '' : '',
    vals: {}, sel: {}, scale: {}, search: { trials: '10', seed: '0' }, replicas: presetReplicas(repeated), aug: {}, augLevel: null, augBad: new Set(), augRange: {}, env: null,
  };
  state.versionOf = () => state.versions.find((v) => v.version === state.st.dataset);
  state.modelNow = () => state.models.find((m) => m.id === state.st.model);
  state.sel = (id, ...opts) => el('select', { id, class: 'tr-select' }, ...opts);
  /* only the families with a model for this project type are listed (#601); one whose license waits to be accepted
     (Ultralytics, AGPL-3.0) stays in the list, disabled, with the reason */
  state.familiesOf = () => [...new Set(['torchvision', 'timm', 'ultralytics', ...state.models.map((m) => m.family)])]
    .filter((f) => state.models.some((m) => m.family === f));
  state.FAMILIES = state.familiesOf();
  state.familyReason = (f) => (state.blocked(f) ? t('tr.family_licence', { name: state.licenceOf(f).name }) : null);
}

/**
 * The model an address of the new run names (#4098): the family, its network (architecture) and its size; a network or
 * size that is not there falls back to the family's default, and a family that is not offered or waits for its
 * license names none.
 *
 * @param {any[]} models The models offered.
 * @param {{family?: string, network?: string, size?: string}} choice The keys of the address.
 * @param {Record<string, string>} defaultArch The default architecture of each family.
 * @param {(f: string) => boolean} blocked Whether a family waits for its license.
 * @returns {any|null} The model, or null.
 */
export function modelOfChoice(models, choice, defaultArch, blocked) {
  const family = choice && choice.family;
  if (!family || blocked(family) || !models.some((m) => m.family === family)) return null;
  const arch = choice.network && models.some((m) => m.family === family && (m.arch || m.label) === choice.network) ? choice.network : null;
  return defaultModel(models, family, arch ? { ...defaultArch, [family]: arch } : defaultArch, choice.size || null);
}
