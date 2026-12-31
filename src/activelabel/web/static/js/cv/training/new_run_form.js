// @ts-check
/* The Training step, the new run (a view of the page with its own address, #4098): the nodes of the form (dataset, model, way to start, mode, settings) and the
 * notes that say what changed since a repeated run. */
import { realSplitText, staleCount } from '../datasets/split_math.js';
import { modelCompare } from '../models/model_compare.js';
import { deviceName, startName } from '../common/names.js';
import { changedPackages, foldCount } from './run_format.js';
import { api } from '../../shell/api.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { fmtDateTime, num, t, tn, tr } from '../../shell/i18n.js';
import { drawPreview } from './new_run_aug_preview.js';
import { augEntries, drawParams, restoreDefaults } from './new_run_params.js';
import { searchFields } from './new_run_search.js';
import { replicaFields } from './new_run_replicas.js';
import { chooseKind, drawCpuWarning, drawFamilies, drawModel, drawModelNote, drawStart, setMode } from './new_run_model.js';
import { loadSizes } from './new_run_plan.js';
import { modelPicker } from './new_run_picker.js';
import { sideColumn } from './new_run_side.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/**
 * Builds the fields of the dataset, the fold, the family and the notes of the model.
 *
 * @param {NewRunState} state The dialog's state.
 */
function buildDataFields(state) {
  /* one click starts the run (#4098, as the CL's Train): the button says what it does, "Train on 120 examples" */
  state.create = el('button', { type: 'submit', class: 'btn primary tr-start', id: 'tr-start' }, t('tr.new'));
  /* what each training will queue with (#957), from the server's plan of the form as it is: folded under the steps,
     opened by itself when the plan has something to check; no longer a step before the run starts (#4098) */
  state.reviewBox = el('details', { class: 'tr-review', 'data-testid': 'tr-review', hidden: true });
  state.formError = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  state.blockedWhy = el('p', { class: 'tr-form-error tr-blocked', role: 'status', hidden: true }); // why "Start" is off, next to it (#635)
  // data
  state.datasetSel = state.sel('tr-dataset', ...state.versions.map((v) => el('option', { value: String(v.version) },
    [`v${v.version}`, fmtDateTime(v.created), foldCount(v) ? t('ds.kfold_short', { k: foldCount(v) }) : realSplitText(v), v.note && String(v.note).trim().toLowerCase() !== `v${v.version}` ? String(v.note).slice(0, 40) : null].filter(Boolean).join(' · '))));
  if (state.st.dataset == null) state.datasetSel.prepend(el('option', { value: '', disabled: true }, t('tr.dataset_pick')));
  state.datasetSel.value = state.st.dataset == null ? '' : String(state.st.dataset);
  state.foldSel = state.sel('tr-fold');
  state.foldField = el('div', { class: 'field', hidden: true }, el('label', { for: 'tr-fold' }, t('tr.fold')), state.foldSel);
  /* a version freezes its labels: say so when the labels changed afterwards (training is not blocked) */
  state.staleNote = el('p', { class: 'ds-stale-note', id: 'tr-dataset-stale', role: 'status', hidden: true });
  state.datasetSel.setAttribute('aria-describedby', 'tr-dataset-stale');
  state.datasetSel.addEventListener('change', () => { state.st.dataset = Number(state.datasetSel.value); drawFolds(state); drawStale(state); loadSizes(state); state.onChange(); });
  state.foldSel.addEventListener('change', () => { state.st.fold = state.foldSel.value; state.onChange(); });
  // family, then model (#537): only the families with a model for this project type are listed (#601); one whose
  // license waits to be accepted (Ultralytics, AGPL-3.0) stays in the list, its cards off, with the reason
  state.familyBox = el('div', { class: 'seg tr-seg tr-families', role: 'radiogroup', 'aria-label': t('tr.family'), 'aria-describedby': 'tr-family-note' });
  state.familyNote = el('div', { class: 'hint tr-family-note', id: 'tr-family-note' });
  state.modelNote = el('p', { class: 'hint', id: 'tr-model-note' });
  /* what a change of model did to the hyperparameters, in one line; read out by screen readers */
  state.modelChanges = el('p', { class: 'hint tr-model-changes', id: 'tr-model-changes', role: 'status' });
  /* VGG without BN and AlexNet with Adam/AdamW at a high learning rate (#981) */
  state.lrNote = el('p', { class: 'hint warn', id: 'tr-lr-note', role: 'status', hidden: true });
  state.sizeNote = el('div', { class: 'tr-size-hints', 'data-testid': 'tr-size-hints', role: 'status' });
}

/**
 * Builds the picker of the model, the kind, the way to start, the mode and the count of the trainings.
 *
 * @param {NewRunState} state The dialog's state.
 */
function buildModelFields(state) {
  /* a very large network on a computer that trains on the CPU (#668): said before it is started */
  state.cpuWarning = el('p', { class: 'report-line warn tr-cpu-warning', id: 'tr-cpu-warning', role: 'status', hidden: true });
  /* architecture (or generation) and size (or variant) of the family as cards (#632, #4098); the task is the project's */
  state.picker = modelPicker({ models: state.models, family: state.st.family, model: state.st.model, recommended: state.recommended?.id ?? null, locked: (f) => state.blocked(f),
    onChange: (m, sizeOnly) => { state.st.model = m.id; drawModel(state, sizeOnly); } });
  drawFamilies(state);
  /* other versions and sizes of the family to train and compare in a grid (#730): one more dimension of it */
  state.compare = modelCompare({ models: state.models, onChange: () => state.onChange() });
  state.compareBox = el('div', { class: 'tr-cmp-wrap', hidden: true }, state.compare.node);
  state.picker.archField.addEventListener('change', () => { state.touched = true; });
  state.picker.variantField.addEventListener('change', () => { state.touched = true; });
  state.kindNote = el('p', { class: 'hint', id: 'tr-kind-note', hidden: state.kind !== 'semantic' }, t('tr.kind_semantic_note'));
  state.kindField = !state.kind ? null : el('fieldset', { class: 'field', id: 'tr-kind-field' }, el('legend', null, t('field.task')),
    el('div', { class: 'seg tr-seg', role: 'radiogroup', 'aria-label': t('field.task'), 'aria-describedby': 'tr-kind-note' },
      ...state.kinds.map((k) => el('label', { for: `tr-kind-${k}`, class: 'seg-opt' },
        el('input', { type: 'radio', name: 'tr-kind', id: `tr-kind-${k}`, value: k, class: 'sr-only', checked: k === state.kind, onchange: () => chooseKind(state, k) }),
        tr(`tr.kind.${k}`, k)))),
    state.kindNote);
  // start
  state.startHelp = el('p', { class: 'hint', 'aria-live': 'polite' });
  state.startInputs = {};
  state.startLabels = {};
  state.startBox = el('div', { class: 'seg tr-seg', role: 'radiogroup', 'aria-label': t('tr.start') },
    ...['transfer', 'finetune', 'scratch'].map((s) => {
      const input = el('input', { type: 'radio', name: 'tr-start', id: `tr-start-${s}`, value: s, class: 'sr-only', onchange: () => { state.st.start = s; drawStart(state); drawParams(state); } });
      state.startInputs[s] = input;
      state.startLabels[s] = el('label', { for: input.id, class: 'seg-opt' }, input, startName(s));
      return state.startLabels[s];
    }));
  // mode
  state.modeBox = el('div', { class: 'seg tr-seg', role: 'radiogroup', 'aria-label': t('tr.mode') },
    ...['single', 'grid', 'random', 'replicas'].map((m) => {
      const input = el('input', { type: 'radio', name: 'tr-mode', id: `tr-mode-${m}`, value: m, class: 'sr-only', checked: state.st.mode === m,
        onchange: () => { setMode(state, m); } });
      return el('label', { for: input.id, class: 'seg-opt' }, input, t(`tr.mode_${m}`));
    }));
  state.modeHelp = el('p', { class: 'hint' });
  state.searchBox = searchFields(state);   // trials and seed of a random search (#968)
  state.replicaBox = replicaFields(state);   // how many seeds replicas train (#965)
  state.drawnBox = el('details', { class: 'tr-drawn', 'data-testid': 'tr-drawn', open: true, hidden: true });
  state.summary = el('p', { class: 'tr-combos', role: 'status', 'data-testid': 'tr-count' });
  /* what the server's dry run adds to the count: time, download and the problem of a model (#730) */
  /* the same count beside "Start", in view whichever setting the person is editing (not announced twice) */
  state.countFoot = el('p', { class: 'tr-combos tr-count-foot', role: 'status', hidden: true });
  state.estimate = el('p', { class: 'hint tr-estimate', role: 'status', hidden: true, 'data-testid': 'tr-estimate' });
  state.planError = el('p', { class: 'tr-form-error', role: 'status', hidden: true });
  state.planNote = el('p', { class: 'hint warn', id: 'tr-double-compensation', role: 'status', hidden: true });
}

/**
 * Builds the metric, the device, the settings and the augmentation, and reads the training environment.
 *
 * @param {NewRunState} state The dialog's state.
 */
function buildSettingsFields(state) {
  // selection metric
  state.metricSel = state.sel('tr-metric');
  // device (#320): not part of the configuration; the list comes from the training environment
  state.deviceSel = state.sel('tr-device', ...['auto', 'cpu'].map((d) => el('option', { value: d }, deviceName(d))));
  api('GET', '/training/environment').then((env) => {
    state.st.env = env;
    drawRepeatNote(state);
    const keep = state.deviceSel.value !== 'auto' ? state.deviceSel.value : (state.preset && state.preset.device) || 'auto';   // a repeated run keeps its device when it is here
    fill(state.deviceSel, ...(env.devices || ['auto', 'cpu']).map((d) => el('option', { value: d }, deviceName(d))));
    if ((env.devices || []).includes(keep)) state.deviceSel.value = keep;
    openMoreForDevice(state);
    if (state.shownModel) drawModelNote(state, state.modelNow());
    if (env.default_size) state.picker.setSuggested(env.default_size, !state.touched);
    drawCpuWarning(state);
    if (state.preview) drawPreview(state, () => augEntries(state));   // the button says when the environment is missing
  }).catch(() => {});
  // parameters
  state.paramsBox = el('div', { class: 'tr-params' });
  /* the basic settings are in view (#4100); the line on the bar says what differs from the defaults */
  state.advLine = el('span', { class: 'muted tr-adv-line' });
  state.advBox = el('details', { class: 'tr-adv', open: true }, el('summary', null, el('strong', null, t('tr.params')), state.advLine));
  state.restoreBtn = el('button', { type: 'button', class: 'btn small tr-restore', hidden: true, title: t('tr.restore_defaults_hint'), onclick: () => restoreDefaults(state) },
    t('tr.restore_defaults'));
  state.moreBox = el('details', { class: 'tr-more' }, el('summary', null, t('tr.more_params')));
  state.moreInner = el('div', { class: 'tr-params' });
  /* the device is one of the further options (#4104), "Automatic" by default; the box opens by itself when not */
  state.deviceField = el('div', { class: 'field tr-device-field' }, el('label', { for: 'tr-device' }, t('tr.device_label')), state.deviceSel, el('p', { class: 'hint' }, t('tr.device_help')));
  add(state.moreBox, state.deviceField, state.moreInner);
  /* Augmentation techniques of the model's kind of task. A preset level fills the list; ticking a technique
     or changing a setting makes the level "custom", whose list goes in the request. */
  state.augBox = el('fieldset', { class: 'field tr-aug', id: 'tr-aug' });
  state.augKind = () => (state.augCat.kinds || {})[state.modelNow().task_kind] || { techniques: [], presets: {} };
  state.augLevels = () => state.st.sel.augmentation || [];
  /* the project's left/right pairs (#315): the default of a flip; null while the project has not defined them */
  state.projectPairs = () => state.env.ctx.project.keypoint_flip_pairs ?? null;
  state.metricSel.addEventListener('change', () => { state.st.metric = state.metricSel.value; });
  state.deviceSel.addEventListener('change', () => drawCpuWarning(state));
}

/**
 * Opens "More options" when the device is not the default "Automatic" (#4104): a repeated run on cuda:0 shows it.
 *
 * @param {NewRunState} state The new run's state.
 */
export function openMoreForDevice(state) {
  if (state.deviceSel.value !== 'auto') state.moreBox.open = true;
}

/**
 * Lays the form out in the view: the steps, and beside them the column "This run" with the button that starts it.
 *
 * @param {NewRunState} state The new run's state.
 */
function buildView(state) {
  state.repeatNote = el('p', { class: 'hint tr-repeat-note', role: 'status', hidden: !state.preset });
  drawRepeatNote(state);
  state.formMain = el('div', { class: 'tr-form-main' });
  state.side = sideColumn(el('div', { class: 'tr-side-actions' }, state.countFoot, state.create, state.blockedWhy, state.formError));
  const steps = el('div', { class: 'tr-new-steps' });
  state.form = el('form', { class: 'form tr-form', novalidate: true }, state.formMain);
  add(state.formMain, steps, state.side);
  add(steps,
    state.repeatNote,
    el('div', { class: 'tr-data-row' },
      el('div', { class: 'field' }, el('label', { for: 'tr-dataset' }, t('tr.dataset')), state.datasetSel, state.staleNote),
      state.foldField),
    state.kindField,
    el('section', { class: 'tr-picker', 'aria-label': t('tr.model') },
      el('div', { class: 'tr-picker-top' }, el('span', { class: 'sr-only' }, `${t('tr.model')}: `), state.picker.summary),
      el('div', { class: 'tr-step' }, stepHeading(1, 'tr.step_family', 'tr-step-family'), state.familyBox, state.familyNote, state.picker.archField),
      el('div', { class: 'tr-step' }, stepHeading(2, 'tr.step_size', 'tr-step-size'), state.picker.variantField,
        el('div', { class: 'tr-model-box' }, state.cpuWarning, state.modelNote, state.modelChanges, state.lrNote, state.sizeNote)),
      el('div', { class: 'tr-step' }, stepHeading(3, 'tr.step_params', 'tr-step-params'),
        el('div', { class: 'tr-form-grid' },
          el('div', { class: 'tr-col' },
            el('fieldset', { class: 'field' }, el('legend', null, t('tr.start')), state.startBox, state.startHelp),
            el('div', { class: 'field' }, el('label', { for: 'tr-metric' }, t('tr.select_metric')), state.metricSel, el('p', { class: 'hint' }, t('tr.select_metric_help')))),
          el('div', { class: 'tr-col' },
            el('fieldset', { class: 'field' }, el('legend', null, t('tr.mode')), state.modeBox, state.modeHelp, state.searchBox, state.replicaBox, state.summary, state.estimate, state.drawnBox, state.planError, state.planNote),
            state.compareBox)),
        el('div', { class: 'tr-adv-wrap' }, state.advBox)),
      state.reviewBox));
  add(state.advBox, state.restoreBtn, state.paramsBox, state.moreBox);
  const cancel = el('button', { type: 'button', class: 'btn', 'data-leave': 'cancel', onclick: () => state.env.close(false) }, t('common.cancel'));
  state.view = el('section', { class: 'tr-new-view', 'aria-labelledby': 'tr-new-title', 'data-testid': 'tr-new-view' },
    el('div', { class: 'ds-head tr-new-head' }, el('h2', { id: 'tr-new-title', tabindex: '-1' }, t('tr.new_title')), cancel),
    state.form);
}

/**
 * The numbered heading of a step of the new run (#4098): 1 Family, 2 Size, 3 Training options.
 *
 * @param {number} n The number of the step.
 * @param {string} key The text key of its title.
 * @param {string} id The id of the heading (the cards of the step are labelled by it).
 * @returns {HTMLElement} The heading.
 */
function stepHeading(n, key, id) {
  return el('h3', { class: 'tr-step-heading', id }, el('span', { class: 'tr-step-number', 'aria-hidden': 'true' }, String(n)), el('span', null, t(key)));
}

/**
 * The note of a repeated run: what changed since it ran (a dataset version or a model gone, packages at other versions than the ones recorded, #888); drawn again when the environment answers.
 *
 * @param {NewRunState} state The dialog's state.
 */
function drawRepeatNote(state) {
  if (!state.preset || !state.repeatNote) return;
  const changed = changedPackages(state.preset.packages, state.st.env && state.st.env.exists ? state.st.env.packages : null);
  fill(state.repeatNote, icon('info', 14), [
    t('tr.repeat_note', { n: state.preset.number }),
    state.versions.some((v) => v.version === state.preset.dataset) ? '' : t('tr.repeat_dataset_gone', { v: state.preset.dataset }),
    state.presetModel ? '' : t('tr.repeat_model_gone', { model: state.preset.model }),
    changed.length ? t('tr.repeat_packages_differ', { n: state.preset.number, list: changed.map(([name, was, now]) => `${name} ${was} → ${now}`).join(', ') }) : '',
  ].filter(Boolean).join(' '));
}

/**
 * Lists the folds of the dataset version chosen.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function drawFolds(state) {
  const k = foldCount(state.versionOf());
  state.foldField.hidden = !k;
  fill(state.foldSel, el('option', { value: 'all' }, t('tr.fold_all')), ...Array.from({ length: k }, (_, i) => el('option', { value: String(i) }, t('ds.fold', { n: i + 1 }))));
  state.st.fold = 'all';
}

/**
 * Says when the labels of the dataset version chosen changed after it was made.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function drawStale(state) {
  const v = state.versionOf();
  const n = v ? staleCount(v) : 0;
  state.staleNote.hidden = !n;
  fill(state.staleNote, ...(n ? [icon('warning', 14), tn('ds.stale_train', n, { n: num(n), version: state.st.dataset })] : []));
}

/**
 * Builds every node of the form and the view around them.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function buildForm(state) {
  buildDataFields(state);
  buildModelFields(state);
  buildSettingsFields(state);
  buildView(state);
}
