// @ts-check
/* The Training step, the new-run dialog: the dataset, the family, kind and size of the model, the way to start, the
 * hyperparameters (one value, a grid, a random search or replicas with several seeds), the augmentation, and the plan the server answers for what is asked. The
 * dialog keeps its state in one object (`fm`) that each function receives; `env` carries what the step gives it. */
import { realSplitText, staleCount } from '../datasets/split_math.js';
import { openLicence } from './licence.js';
import { DEFAULT_LIMITS, countText, doubleCompensationText, estimateText, gridFactors, levelOf, trainingsOf } from './grid_plan.js';
import { modelCompare } from '../models/model_compare.js';
import { defaultModel, largeForCpu, modelName, modelPicker } from '../models/model_picker.js';
import { deviceName, metricName, startName } from '../common/names.js';
import { segModeOf, trainKinds } from '../common/seg_mode.js';
import { changedPackages, foldCount, paramName } from './run_format.js';
import { api, errorMessage } from '../../shell/api.js';
import { once, openModal, returnFocus } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { fmtDateTime, listSeparator, nf1, lower, parseNumber, splitNumbers, num, t, tn, tr } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { PLAN_DELAY_MS, scheduleClash, singleClassRisk, startHelpText } from './new_run_rules.js';
import { reviewNodes } from './review_step.js';
import { drawPreview } from './new_run_aug_preview.js';
import { augEntries, carryValues, drawParams, fieldText, readParam, syncAug, valueText } from './new_run_params.js';
import { drawDrawn, readSearch, searchFields, searchSpace } from './new_run_search.js';
import { drawReplicas, presetReplicas, readReplicas, replicaFields } from './new_run_replicas.js';
import { sizeHintNodes, sizeHints } from './new_run_size.js';

/**
 * Opens the new-run dialog: reads the catalogue, the licences and the dataset versions, then builds the form in stages.
 * @param {object} env What the step gives the dialog: `ensureCatalog`, `ctx`, `catalog`, `projectId`, `load` and `node`.
 * @param {HTMLElement} trigger The button that opened it (the focus returns to it).
 * @param {number|null} [version] The dataset version proposed first.
 * @param {object|null} [preset] The configuration of a run to repeat, with its `number` and `device`.
 * @returns {Promise<void>} Resolves once the dialog is open (or the reason it cannot open is shown).
 */
export async function openNewRun(env, trigger, version = null, preset = null) {
  const fm = { env, trigger, version, preset };
  fm.opener = document.activeElement; // the empty state's own button when the header one is hidden
  fm.onChange = () => changed(fm);
  fm.cat = undefined;
  fm.versions = undefined;
  fm.augCat = undefined;
  fm.licences = undefined;
  try {
    await fm.env.ensureCatalog();   // the names of every run's model
    /* the form offers only the models the project's mode trains (#986): a semantic project no instance one */
    const mode = segModeOf(fm.env.ctx.project);
    fm.cat = mode ? await api('GET', `/training/catalog?type=segmentation&segmentation_mode=${mode}`) : fm.env.catalog;
    fm.licences = (await api('GET', '/training/licences')).licences || [];
    fm.augCat = await api('GET', `/training/augmentations?type=${encodeURIComponent(fm.env.ctx.project.task)}&project_id=${fm.env.projectId}`);
    fm.versions = ((await api('GET', `/projects/${fm.env.projectId}/datasets`)).versions || []).filter((v) => !v.incomplete).sort((a, b) => b.version - a.version);
  } catch (err) { toastError(err); return; }
  fm.limits = { ...DEFAULT_LIMITS, ...(fm.cat.grid || {}) }; // most trainings of a grid, and where the screen starts to warn
  /* a family whose licence was not accepted (Ultralytics, AGPL-3.0) cannot be chosen until it is (#213) */
  fm.licenceOf = (f) => fm.licences.find((l) => l.id === f) || null;
  fm.blocked = (f) => !!fm.licenceOf(f) && !fm.licenceOf(f).accepted;
  /* the Tipo of an instance segmentation project (#986): the instance models first, the semantic ones after the
     change; never one list with both. `models` is one array refilled at each change: the family list, the
     model picker and the comparison read it */
  fm.allModels = fm.cat.models || [];
  fm.kinds = (trainKinds(fm.env.ctx.project) || []).filter((k) => fm.allModels.some((m) => m.task_kind === k));
  fm.ofKind = (k) => (k ? fm.allModels.filter((m) => m.task_kind === k) : fm.allModels);
  fm.presetAny = fm.preset ? fm.allModels.find((m) => m.id === fm.preset.model) : null;
  fm.kind = fm.kinds.length > 1 ? (fm.presetAny && fm.kinds.includes(fm.presetAny.task_kind) ? fm.presetAny.task_kind : fm.kinds[0]) : null;
  if (fm.kind && !fm.ofKind(fm.kind).some((m) => !fm.blocked(m.family))) fm.kind = fm.kinds.find((k) => fm.ofKind(k).some((m) => !fm.blocked(m.family))) || fm.kind;
  fm.models = [...fm.ofKind(fm.kind)];
  fm.defaultArch = fm.cat.default_arch || {};
  fm.firstFamily = (fm.models.find((m) => !fm.blocked(m.family)) || {}).family;
  fm.first = fm.firstFamily ? defaultModel(fm.models, fm.firstFamily, fm.defaultArch) : null;
  if (!fm.versions.length || !fm.first) { toast(t('tr.no_options'), 'error'); return; }
  stage1(fm);
  stage2(fm);
  stage3(fm);
  stage4(fm);
}

function stage1(fm) {
  /* the model of a repeated run, unless it left the catalogue or waits for its licence */
  fm.presetModel = fm.preset ? fm.models.find((m) => m.id === fm.preset.model && !fm.blocked(m.family)) || null : null;
  fm.shown = fm.presetModel || fm.first;
  fm.st = { dataset: (fm.versions.find((v) => v.version === fm.version) || fm.versions[0]).version, fold: 'all', family: fm.shown.family, model: fm.shown.id,
    start: fm.presetModel ? fm.preset.start || 'transfer' : 'transfer', mode: fm.presetModel && ['grid', 'random', 'replicas'].includes(fm.preset.mode) ? fm.preset.mode : 'single', metric: fm.presetModel ? fm.preset.metric || '' : '',
    vals: {}, sel: {}, scale: {}, search: { trials: '10', seed: '0' }, replicas: presetReplicas(fm.presetModel ? fm.preset : null), aug: {}, augLevel: null, augBad: new Set(), augRange: {}, env: null };
  fm.versionOf = () => fm.versions.find((v) => v.version === fm.st.dataset);
  fm.modelNow = () => fm.models.find((m) => m.id === fm.st.model);
  fm.active = []; // parameter specs shown now
  fm.reads = {}; // name -> list of values
  fm.ranges = {}; // name -> 'linear' or 'log' for a field of a random search read as a range
  fm.errEls = {};
  fm.sel = (id, ...opts) => el('select', { id, class: 'tr-select' }, ...opts);
  fm.create = el('button', { type: 'submit', class: 'btn primary' }, t('tr.review_next'));
  /* the last step (#957): the form hides and the review of what the run will queue shows; Back keeps every field */
  fm.reviewing = false;
  fm.reviewBox = el('section', { class: 'tr-review', 'data-testid': 'tr-review', hidden: true });
  fm.back = el('button', { type: 'button', class: 'btn', hidden: true, onclick: () => leaveReview(fm) }, t('tr.review_back'));
  fm.formError = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  fm.blockedWhy = el('p', { class: 'tr-form-error tr-blocked', role: 'status', hidden: true }); // why "Start" is off, next to it (#635)
  // data
  fm.datasetSel = fm.sel('tr-dataset', ...fm.versions.map((v) => el('option', { value: String(v.version) },
    [`v${v.version}`, fmtDateTime(v.created), foldCount(v) ? t('ds.kfold_short', { k: foldCount(v) }) : realSplitText(v), v.note && String(v.note).trim().toLowerCase() !== `v${v.version}` ? String(v.note).slice(0, 40) : null].filter(Boolean).join(' · '))));
  fm.datasetSel.value = String(fm.st.dataset);
  fm.foldSel = fm.sel('tr-fold');
  fm.foldField = el('div', { class: 'field', hidden: true }, el('label', { for: 'tr-fold' }, t('tr.fold')), fm.foldSel);
  /* a version freezes its labels: say so when the labels changed afterwards (training is not blocked) */
  fm.staleNote = el('p', { class: 'ds-stale-note', id: 'tr-dataset-stale', role: 'status', hidden: true });
  fm.datasetSel.setAttribute('aria-describedby', 'tr-dataset-stale');
  fm.datasetSel.addEventListener('change', () => { fm.st.dataset = Number(fm.datasetSel.value); drawFolds(fm); drawStale(fm); loadSizes(fm); changed(fm); });
  fm.foldSel.addEventListener('change', () => { fm.st.fold = fm.foldSel.value; changed(fm); });
  // family, then model (#537): only the families with a model for this project type are listed (#601); one whose
  // licence waits to be accepted (Ultralytics, AGPL-3.0) stays in the list, disabled, with the reason
  fm.familiesOf = () => [...new Set(['torchvision', 'timm', 'ultralytics', ...fm.models.map((m) => m.family)])]
    .filter((f) => fm.models.some((m) => m.family === f));
  fm.FAMILIES = fm.familiesOf();
  fm.familyReason = (f) => (fm.blocked(f) ? t('tr.family_licence', { name: fm.licenceOf(f).name }) : null);
  fm.familySel = fm.sel('tr-family');
  fm.familyNote = el('div', { class: 'hint tr-family-note', id: 'tr-family-note' });
  drawFamilies(fm);
  fm.familySel.setAttribute('aria-describedby', 'tr-family-note');
  fm.modelNote = el('p', { class: 'hint', id: 'tr-model-note' });
  /* what a change of model did to the hyperparameters, in one line; read out by screen readers */
  fm.modelChanges = el('p', { class: 'hint tr-model-changes', id: 'tr-model-changes', role: 'status' });
  /* VGG without BN and AlexNet with Adam/AdamW at a high learning rate (#981) */
  fm.lrNote = el('p', { class: 'hint warn', id: 'tr-lr-note', role: 'status', hidden: true });
  fm.sizes = {};   // the image and object sizes of each version, for the size suggestions (#977)
  fm.sizeNote = el('div', { class: 'tr-size-hints', 'data-testid': 'tr-size-hints', role: 'status' });
}

function stage2(fm) {
  /* a very large network on a computer that trains on the CPU (#668): said before it is started */
  fm.cpuWarning = el('p', { class: 'report-line warn tr-cpu-warning', id: 'tr-cpu-warning', role: 'status', hidden: true });
  fm.shownModel = null; // the model the form holds values of
  fm.touched = !!fm.presetModel; // the person (or the repeated run) chose a model: the size this computer suits is no longer proposed
  /* architecture (or generation) and size (or variant) of the family (#632); the task is the project's */
  fm.picker = modelPicker({ models: fm.models, family: fm.st.family, model: fm.st.model, onChange: (m, sizeOnly) => { fm.st.model = m.id; drawModel(fm, sizeOnly); } });
  /* other versions and sizes of the family to train and compare in a grid (#730): one more dimension of it */
  fm.compare = modelCompare({ models: fm.models, onChange: () => changed(fm) });
  fm.compareBox = el('div', { class: 'tr-cmp-wrap', hidden: true }, fm.compare.node);
  fm.picker.archField.addEventListener('change', () => { fm.touched = true; });
  fm.picker.variantField.addEventListener('change', () => { fm.touched = true; });
  fm.kindNote = el('p', { class: 'hint', id: 'tr-kind-note', hidden: fm.kind !== 'semantic' }, t('tr.kind_semantic_note'));
  fm.kindField = !fm.kind ? null : el('fieldset', { class: 'field', id: 'tr-kind-field' }, el('legend', null, t('field.task')),
    el('div', { class: 'seg tr-seg', role: 'radiogroup', 'aria-label': t('field.task'), 'aria-describedby': 'tr-kind-note' },
      ...fm.kinds.map((k) => el('label', { for: `tr-kind-${k}`, class: 'seg-opt' },
        el('input', { type: 'radio', name: 'tr-kind', id: `tr-kind-${k}`, value: k, class: 'sr-only', checked: k === fm.kind, onchange: () => chooseKind(fm, k) }),
        tr(`tr.kind.${k}`, k)))),
    fm.kindNote);
  // start
  fm.startHelp = el('p', { class: 'hint', 'aria-live': 'polite' });
  fm.startInputs = {};
  fm.startLabels = {};
  fm.startBox = el('div', { class: 'seg tr-seg', role: 'radiogroup', 'aria-label': t('tr.start') },
    ...['transfer', 'finetune', 'scratch'].map((s) => {
      const input = el('input', { type: 'radio', name: 'tr-start', id: `tr-start-${s}`, value: s, class: 'sr-only', onchange: () => { fm.st.start = s; drawStart(fm); drawParams(fm); } });
      fm.startInputs[s] = input;
      fm.startLabels[s] = el('label', { for: input.id, class: 'seg-opt' }, input, startName(s));
      return fm.startLabels[s];
    }));
  // mode
  fm.modeBox = el('div', { class: 'seg tr-seg', role: 'radiogroup', 'aria-label': t('tr.mode') },
    ...['single', 'grid', 'random', 'replicas'].map((m) => {
      const input = el('input', { type: 'radio', name: 'tr-mode', id: `tr-mode-${m}`, value: m, class: 'sr-only', checked: fm.st.mode === m,
        onchange: () => { setMode(fm, m); } });
      return el('label', { for: input.id, class: 'seg-opt' }, input, t(`tr.mode_${m}`));
    }));
  fm.modeHelp = el('p', { class: 'hint' });
  fm.searchBox = searchFields(fm);   // trials and seed of a random search (#968)
  fm.replicaBox = replicaFields(fm);   // how many seeds replicas train (#965)
  fm.drawnBox = el('details', { class: 'tr-drawn', 'data-testid': 'tr-drawn', open: true, hidden: true });
  fm.summary = el('p', { class: 'tr-combos', role: 'status', 'data-testid': 'tr-count' });
  /* what the server's dry run adds to the count: time, download and the problem of a model (#730) */
  /* the same count beside "Start", in view whichever setting the person is editing (not announced twice) */
  fm.countFoot = el('p', { class: 'tr-combos tr-count-foot', 'aria-hidden': 'true', hidden: true });
  fm.estimate = el('p', { class: 'hint tr-estimate', role: 'status', hidden: true, 'data-testid': 'tr-estimate' });
  fm.planError = el('p', { class: 'tr-form-error', role: 'status', hidden: true });
  fm.planNote = el('p', { class: 'hint warn', id: 'tr-double-compensation', role: 'status', hidden: true });
}

/* the note of a repeated run: what changed since it ran (a dataset version or a model gone, packages at other
   versions than the ones recorded, #888); drawn again when the environment answers */
function drawRepeatNote(fm) {
  if (!fm.preset || !fm.repeatNote) return;
  const changed = changedPackages(fm.preset.packages, fm.st.env && fm.st.env.exists ? fm.st.env.packages : null);
  fill(fm.repeatNote, icon('info', 14), [
    t('tr.repeat_note', { n: fm.preset.number }),
    fm.versions.some((v) => v.version === fm.preset.dataset) ? '' : t('tr.repeat_dataset_gone', { v: fm.preset.dataset, now: fm.st.dataset }),
    fm.presetModel ? '' : t('tr.repeat_model_gone', { model: fm.preset.model }),
    changed.length ? t('tr.repeat_packages_differ', { n: fm.preset.number, list: changed.map(([name, was, now]) => `${name} ${was} → ${now}`).join(', ') }) : '',
  ].filter(Boolean).join(' '));
}

function stage3(fm) {
  // selection metric
  fm.metricSel = fm.sel('tr-metric');
  // device (#320): not part of the configuration; the list comes from the training environment
  fm.deviceSel = fm.sel('tr-device', ...['auto', 'cpu'].map((d) => el('option', { value: d }, deviceName(d))));
  api('GET', '/training/environment').then((env) => {
    fm.st.env = env;
    drawRepeatNote(fm);
    const keep = fm.deviceSel.value !== 'auto' ? fm.deviceSel.value : (fm.preset && fm.preset.device) || 'auto';   // a repeated run keeps its device when it is here
    fill(fm.deviceSel, ...(env.devices || ['auto', 'cpu']).map((d) => el('option', { value: d }, deviceName(d))));
    if ((env.devices || []).includes(keep)) fm.deviceSel.value = keep;
    if (fm.shownModel) drawModelNote(fm, fm.modelNow());
    if (env.default_size) fm.picker.setSuggested(env.default_size, !fm.touched);
    drawCpuWarning(fm);
    if (fm.preview) drawPreview(fm, () => augEntries(fm));   // the button says when the environment is missing
  }).catch(() => {});
  // parameters
  fm.paramsBox = el('div', { class: 'tr-params' });
  /* the settings stay closed: the line on the bar says what differs from the defaults */
  fm.advLine = el('span', { class: 'muted tr-adv-line' });
  fm.advBox = el('details', { class: 'tr-adv' }, el('summary', null, el('strong', null, t('tr.params')), fm.advLine));
  fm.moreBox = el('details', { class: 'tr-more' }, el('summary', null, t('tr.more_params')));
  fm.moreInner = el('div', { class: 'tr-params' });
  add(fm.moreBox, fm.moreInner);
  /* Augmentation techniques of the model's kind of task. A preset level fills the list; ticking a technique
     or changing a setting makes the level "custom", whose list goes in the request. */
  fm.augBox = el('fieldset', { class: 'field tr-aug', id: 'tr-aug' });
  fm.augKind = () => (fm.augCat.kinds || {})[fm.modelNow().task_kind] || { techniques: [], presets: {} };
  fm.augLevels = () => fm.st.sel.augmentation || [];
  /* the project's left/right pairs (#315): the default of a flip; null while the project has not defined them */
  fm.projectPairs = () => fm.env.ctx.project.keypoint_flip_pairs ?? null;
  fm.familySel.addEventListener('change', () => { fm.touched = true; chooseFamily(fm, fm.familySel.value); });
  fm.metricSel.addEventListener('change', () => { fm.st.metric = fm.metricSel.value; });
  fm.deviceSel.addEventListener('change', () => drawCpuWarning(fm));
  /* the server's dry run of the selection (#730): time and download of the grid, and the problem a model would
     raise at "Start" (a value out of range for one of them, a licence not accepted), a moment after the last change */
  fm.planBlocked = false;
  fm.planTimer = null;
  fm.planSeq = 0;
  fm.repeatNote = el('p', { class: 'hint tr-repeat-note', role: 'status', hidden: !fm.preset });
  drawRepeatNote(fm);
  fm.formMain = el('div', { class: 'tr-form-main' });
  fm.form = el('form', { class: 'dialog-body form tr-form', method: 'dialog', novalidate: true },
    el('h2', null, t('tr.new_title')),
    fm.formMain,
    fm.reviewBox,
    el('div', { class: 'form-actions' }, fm.countFoot, fm.formError, fm.blockedWhy, fm.back, el('button', { type: 'button', class: 'btn', onclick: () => fm.dlg.close() }, t('common.cancel')), fm.create));
  add(fm.formMain,
    fm.repeatNote,
    el('div', { class: 'tr-form-grid' },
      el('div', { class: 'tr-col' },
        el('div', { class: 'field' }, el('label', { for: 'tr-dataset' }, t('tr.dataset')), fm.datasetSel, fm.staleNote),
        fm.foldField,
        fm.kindField,
        el('div', { class: 'field' }, el('label', { for: 'tr-family' }, t('tr.family')), fm.familySel, fm.familyNote),
        fm.picker.archField,
        fm.picker.variantField,
        el('div', { class: 'tr-model-box' }, el('span', { class: 'sr-only' }, `${t('tr.model')}: `), fm.picker.summary, fm.cpuWarning, fm.modelNote, fm.modelChanges, fm.lrNote, fm.sizeNote)),
      el('div', { class: 'tr-col' },
        el('fieldset', { class: 'field' }, el('legend', null, t('tr.start')), fm.startBox, fm.startHelp),
        el('fieldset', { class: 'field' }, el('legend', null, t('tr.mode')), fm.modeBox, fm.modeHelp, fm.searchBox, fm.replicaBox, fm.summary, fm.estimate, fm.drawnBox, fm.planError, fm.planNote),
        fm.compareBox,
        el('div', { class: 'field' }, el('label', { for: 'tr-metric' }, t('tr.select_metric')), fm.metricSel, el('p', { class: 'hint' }, t('tr.select_metric_help'))),
        el('div', { class: 'field' }, el('label', { for: 'tr-device' }, t('tr.device_label')), fm.deviceSel, el('p', { class: 'hint' }, t('tr.device_help'))))),
    el('div', { class: 'tr-adv-wrap' }, fm.advBox));
  add(fm.advBox, fm.paramsBox, fm.moreBox);
  fm.dlg = el('dialog', { class: 'dialog wide tr-dialog', 'aria-label': t('tr.new_title') }, fm.form);
}

function stage4(fm) {
  fm.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (fm.create.disabled) return;
    fm.create.disabled = true;
    fm.formError.hidden = true;
    if (!fm.reviewing) { await showReview(fm); return; }
    try {
      const made = await api('POST', `/projects/${fm.env.projectId}/runs`, { json: requestBody(fm) });
      fm.dlg.close();
      toast(t('tr.created', { n: made.number }), 'success', 4000);
      await fm.env.load(true);
    } catch (err) {
      fm.formError.textContent = err.message || String(err);
      fm.formError.hidden = false;
      fm.create.disabled = false;
    }
  });
  fm.dlg.addEventListener('close', () => { dropPlan(fm); fm.dlg.remove(); returnFocus(fm.trigger, fm.opener, fm.env.node.querySelector('.ds-empty-actions .btn')); });
  drawFolds(fm);
  drawStale(fm);
  loadSizes(fm);
  drawModel(fm);
  if (fm.presetModel) applyPreset(fm);
  document.body.appendChild(fm.dlg);
  openModal(fm.dlg);
  fm.datasetSel.focus();
}

function drawFolds(fm) {
  const k = foldCount(fm.versionOf());
  fm.foldField.hidden = !k;
  fill(fm.foldSel, el('option', { value: 'all' }, t('tr.fold_all')), ...Array.from({ length: k }, (_, i) => el('option', { value: String(i) }, t('ds.fold', { n: i + 1 }))));
  fm.st.fold = 'all';
}

function drawStale(fm) {
  const n = staleCount(fm.versionOf());
  fm.staleNote.hidden = !n;
  fill(fm.staleNote, ...(n ? [icon('warning', 14), tn('ds.stale_train', n, { n: num(n), version: fm.st.dataset })] : []));
}
/* the list and its hint; drawn again when a licence is accepted. The reasons stay in view, not only inside the
   closed list, and a family that waits for its licence offers to read and accept it */

function drawFamilies(fm) {
  fill(fm.familySel, ...fm.FAMILIES.map((f) => {
    const reason = fm.familyReason(f);
    return el('option', { value: f, disabled: !!reason }, reason ? `${tr(`tr.family.${f}`, f)} (${reason})` : tr(`tr.family.${f}`, f));
  }));
  fm.familySel.value = fm.st.family;
  const unavailable = fm.FAMILIES.filter(fm.familyReason).map((f) => `${tr(`tr.family.${f}`, f)} (${fm.familyReason(f)})`);
  const waiting = fm.FAMILIES.filter(fm.blocked);
  fill(fm.familyNote,
    el('p', null, [t('tr.family_help'), unavailable.length ? t('tr.family_unavailable', { list: unavailable.join(' · ') }) : null].filter(Boolean).join(' ')),
    ...waiting.map((f) => el('button', { type: 'button', class: 'btn small', 'data-act': `licence-${f}`, onclick: () => openLicence(fm.licenceOf(f), (accepted) => {
      Object.assign(fm.licenceOf(f), accepted);
      fm.st.family = f;
      drawFamilies(fm);
      chooseFamily(fm, f);
      fm.familySel.focus();
    }) }, t('tr.licence_open', { name: fm.licenceOf(f).name }))));
}

/* another family: its default model, with the values that still apply carried over (#312) */
function chooseFamily(fm, f) {
  fm.st.family = f;
  const m = defaultModel(fm.models, f, fm.defaultArch, fm.st.env && fm.st.env.default_size);
  fm.st.model = m.id;
  fm.picker.setFamily(f, m);
  drawModel(fm);
}

/* another Tipo: its families only, and the first one that can be chosen with its default model */
function chooseKind(fm, k) {
  fm.kind = k;
  fm.kindNote.hidden = k !== 'semantic';
  fm.models.splice(0, fm.models.length, ...fm.ofKind(k));
  fm.FAMILIES = fm.familiesOf();
  fm.st.family = fm.FAMILIES.find((f) => !fm.blocked(f)) || fm.FAMILIES[0];
  drawFamilies(fm);
  chooseFamily(fm, fm.st.family);
  changed(fm);
}

function drawStart(fm) {
  const m = fm.modelNow();
  if (!m.supports_pretrained) fm.st.start = 'scratch';
  for (const [s, input] of Object.entries(fm.startInputs)) {
    input.checked = fm.st.start === s;
    fm.startLabels[s].hidden = s !== 'scratch' && !m.supports_pretrained;   // not offered, rather than greyed out
  }
  fm.startHelp.textContent = m.supports_pretrained ? startHelpText(m, fm.st.start) : t('tr.start_scratch_only');
}

function setMode(fm, mode) {
  fm.st.mode = mode;
  if (mode === 'single' || mode === 'replicas') {   // one value per setting
    for (const spec of fm.active) {
      if (spec.kind === 'int' || spec.kind === 'float') {
        const first = splitNumbers(fm.st.vals[spec.name], spec.kind === 'int')[0] || '';
        fm.st.vals[spec.name] = Number.isFinite(parseNumber(first)) ? String(parseNumber(first)) : first;
      }
      if (spec.kind === 'choice') fm.st.sel[spec.name] = fm.st.sel[spec.name].slice(0, 1);
    }
  }
  fm.modeHelp.textContent = t(`tr.mode_${mode}_help`);
  fm.compareBox.hidden = mode === 'single' || mode === 'replicas';
  fm.searchBox.hidden = mode !== 'random';
  fm.replicaBox.hidden = mode !== 'replicas';
  if (mode === 'grid' || mode === 'random') fm.advBox.open = true;  // a search is about the values: show them
  drawParams(fm);
}

/* the packages a model needs, said as what this computer has or lacks once the environment answered (#635) */
function drawModelNote(fm, m) {
  const need = m.packages || [];
  const have = fm.st.env && fm.st.env.exists ? Object.keys(fm.st.env.packages || {}).map((n) => n.toLowerCase().replace(/[-_.]+/g, '-')) : null;
  const missing = have ? need.filter((p) => !have.includes(p.toLowerCase().replace(/[-_.]+/g, '-'))) : need;
  const pkgs = !need.length ? '' : have && !missing.length ? t('tr.packages_ready', { list: need.join(', ') })
    : t('tr.packages_note', { list: missing.join(', ') });
  fm.modelNote.textContent = [tr(`tr.note.${m.family}`, ''), pkgs, fm.st.env && fm.st.env.build_mismatch ? t('tr.build_mismatch') : ''].filter(Boolean).join(' ');
}
/* `sizeOnly`: another size of the same architecture keeps every value the person chose and says nothing,
   unless a value had to go back to its default (#312, #632) */

/* on the CPU: the device chosen is the CPU, or automatic on a computer without a GPU (once known) */
function drawCpuWarning(fm) {
  const m = fm.modelNow();
  const onCpu = fm.deviceSel.value === 'cpu' || (fm.deviceSel.value === 'auto' && !!fm.st.env && !fm.st.env.gpu);
  const show = onCpu && largeForCpu(m);
  fm.cpuWarning.hidden = !show;
  fill(fm.cpuWarning, ...(show ? [icon('warning', 16), t('tr.cpu_large', { model: modelName(m), params: nf1.format(m.params_m) })] : []));
}

function drawModel(fm, sizeOnly = false) {
  const m = fm.modelNow();
  /* the catalogue's own note is English: the screen says it by family, in the interface language */
  drawModelNote(fm, m);
  const notes = carryValues(fm, fm.shownModel);
  if (!m.metrics.includes(fm.st.metric)) {   // a metric the person chose stays while the new model has it
    if (fm.shownModel && fm.st.metric) notes.push(t('tr.chg_default', { p: t('tr.select_metric'), v: metricName(m.default_metric) }));
    fm.st.metric = m.default_metric;
  }
  fill(fm.metricSel, ...m.metrics.map((x) => el('option', { value: x, selected: x === fm.st.metric }, metricName(x))));
  const start = fm.st.start;
  drawStart(fm);
  if (fm.shownModel && fm.st.start !== start) notes.push(t('tr.chg_default', { p: t('tr.start'), v: startName(fm.st.start) }));
  if (fm.shownModel && sizeOnly && !notes.resets) fm.modelChanges.textContent = '';
  else if (fm.shownModel) {
    const shown = notes.length > 4 ? [...notes.slice(0, 4), t('tr.params_more', { n: notes.length - 4 })] : notes;
    fm.modelChanges.textContent = notes.length ? `${t('tr.chg_title', { model: modelName(m) })} ${shown.join(' · ')}` : t('tr.chg_none', { model: modelName(m) });
  }
  fm.shownModel = m;
  drawCpuWarning(fm);
  fm.compare.setPrimary(m);
  setMode(fm, fm.st.mode);
}

/* the review of the run (#957): the server's plan of the same body, shown in place of the form */
async function showReview(fm) {
  try {
    const plan = await api('POST', `/projects/${fm.env.projectId}/training/plan`, { json: requestBody(fm) });
    if (plan.error || !plan.review) throw new Error(plan.error ? errorMessage({ detail: plan.error }) : t('tr.review_failed'));
    fill(fm.reviewBox, ...reviewNodes(plan.review));
    fm.reviewing = true;
    fm.formMain.hidden = true;
    fm.reviewBox.hidden = false;
    fm.back.hidden = false;
    fm.create.textContent = t('tr.start_run');
    fm.reviewBox.querySelector('h3').setAttribute('tabindex', '-1');
    fm.reviewBox.querySelector('h3').focus();
  } catch (err) {
    fm.formError.textContent = err.message || String(err);
    fm.formError.hidden = false;
  }
  fm.create.disabled = false;
}

/* back from the review to the form, as it was filled */
function leaveReview(fm) {
  fm.reviewing = false;
  fm.reviewBox.hidden = true;
  fm.formMain.hidden = false;
  fm.back.hidden = true;
  fm.formError.hidden = true;
  fm.create.textContent = t('tr.review_next');
  changed(fm);
  fm.datasetSel.focus();
}

function dropPlan(fm) {
  clearTimeout(fm.planTimer);
  fm.planSeq += 1;
  fm.estimate.hidden = true;
  fm.planError.hidden = true;
  fm.planNote.hidden = true;
  drawDrawn(fm.drawnBox, null, drawnValue.bind(null, fm));
}

/* a drawn value as the notes of the form show it */
function drawnValue(fm, name, v) {
  const spec = fm.active.find((p) => p.name === name);
  return spec ? valueText(spec, v) : String(v);
}

function askPlan(fm) {
  clearTimeout(fm.planTimer);
  fm.planSeq += 1;
  const mine = fm.planSeq;
  fm.planTimer = setTimeout(async () => {
    let plan;
    try { plan = await api('POST', `/projects/${fm.env.projectId}/training/plan`, { json: requestBody(fm) }); } catch (e) { return; }   // the estimate is a help: without it the count stands
    if (mine !== fm.planSeq) return;
    fm.planBlocked = !!plan.error;
    fm.create.disabled = fm.create.disabled || fm.planBlocked;
    fm.planError.hidden = !plan.error;
    fm.planError.textContent = plan.error ? errorMessage({ detail: plan.error }) : '';
    const line = estimateText(plan);
    fm.estimate.hidden = !line;
    fm.estimate.textContent = line;
    fm.planNote.textContent = doubleCompensationText(plan);
    fm.planNote.hidden = !fm.planNote.textContent;
    drawDrawn(fm.drawnBox, plan.drawn, drawnValue.bind(null, fm));   // the plan of a random search lists what it draws
  }, PLAN_DELAY_MS);
}

function changed(fm) {
  let combos = 1;
  let bad = 0;
  const wrong = [];   // names of the settings to fix, said next to the disabled button
  fm.reads = {};
  fm.ranges = {};
  for (const spec of fm.active) {
    const r = readParam(fm, spec);
    const box = fm.errEls[spec.name];
    const input = document.getElementById(`tr-p-${spec.name}`);
    if (box) box.textContent = r.error || '';
    if (input) { if (r.error) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); }
    if (r.error) { bad += 1; wrong.push(paramName(spec.name)); continue; }
    fm.reads[spec.name] = r.list;
    if (r.range) fm.ranges[spec.name] = r.range;
    combos *= r.list.length;
  }
  const clash = scheduleClash(fm.reads);   // a warmup or a patience longer than the training (the server refuses it too)
  if (clash) {
    const box = fm.errEls[clash.field];
    if (box) box.textContent = t(clash.key, { [clash.field === 'patience' ? 'patience' : 'warmup']: num(clash.value), epochs: num(clash.epochs) });
    const input = document.getElementById(`tr-p-${clash.field}`);
    if (input) input.setAttribute('aria-invalid', 'true');
    bad += 1;
  }
  const levels = fm.reads.augmentation || [];
  if (levels.length > 1 && levels.includes('custom')) {   // a custom list cannot be one value of a grid
    if (fm.errEls.augmentation) fm.errEls.augmentation.textContent = t('tr.aug_custom_alone');
    bad += 1;
    wrong.push(paramName('augmentation'));
  }
  if ((levels.length === 1 ? levels[0] : null) !== fm.st.augLevel) syncAug(fm);
  if (levels.length === 1 && levels[0] === 'custom') {
    bad += fm.st.augBad.size;
    fm.st.augBad.forEach((key) => { const [tech, param] = key.split('.'); wrong.push(`${tr(`tr.aug.${tech}`, tech)}: ${param === 'flip_pairs' ? t('tr.aug_pairs') : `${tr(`tr.augp.${param}`, param)} (${fm.st.augRange[key] || ''})`}`); });
  }
  const grid = fm.st.mode !== 'single';   // a grid or a random search
  const random = fm.st.mode === 'random';
  const search = random ? readSearch(fm) : {};
  fm.searchErr.textContent = search.error || '';
  if (search.error) { bad += 1; wrong.push(t('tr.search_trials')); }
  const replicas = fm.st.mode === 'replicas' ? readReplicas(fm.st.replicas, (fm.reads.seed || [])[0]) : null;
  if (replicas) drawReplicas(fm, replicas);
  if (replicas && replicas.error) { bad += 1; wrong.push(t('tr.replicas_count')); }
  const folds = fm.st.fold === 'all' ? Math.max(1, foldCount(fm.versionOf())) : 1;   // a hold-out version has 0 folds: one run per combination
  const nModels = grid && !replicas ? fm.compare.ids().length : 1;
  const lists = replicas ? { seed: (replicas.seeds || []).length || 1 } : random ? {} : Object.fromEntries(Object.entries(fm.reads).map(([name, list]) => [name, grid ? list.length : 1]));
  const factors = gridFactors({ models: nModels, lists, folds, trials: search.trials || 1 });
  const unsearched = random && !Object.keys(searchSpace(fm.reads, fm.ranges)).length;
  const total = trainingsOf(factors);
  fm.summary.hidden = !grid && folds < 2;
  fm.summary.classList.remove('bad', 'ok', 'warn');
  let blocked = bad > 0;
  if (grid && !bad) {
    const level = levelOf(total, fm.limits);
    if (unsearched || (!random && factors.every((f) => f.name === 'fold'))) {
      fm.summary.textContent = t(random ? 'tr.search_need' : 'tr.grid_need');
      fm.summary.classList.add('bad');
      blocked = true;
      const first = fm.active.find((spec) => spec.kind === 'int' || spec.kind === 'float');   // the message sits at a field that takes a list (#1110)
      if (first && fm.errEls[first.name]) {
        fm.errEls[first.name].textContent = fm.summary.textContent;
        const field = document.getElementById(`tr-p-${first.name}`);
        if (field) field.setAttribute('aria-invalid', 'true');
      }
    }
    else if (level === 'over') { fm.summary.textContent = `${countText(factors, (n) => lower(paramName(n)))} · ${tn('tr.trainings_max', fm.limits.max)}`; fm.summary.classList.add('bad'); blocked = true; }
    else if (level === 'warn') { fm.summary.textContent = `${countText(factors, (n) => lower(paramName(n)))} · ${tn('tr.near_limit', fm.limits.max)}`; fm.summary.classList.add('warn'); }
    else { fm.summary.textContent = countText(factors, (n) => lower(paramName(n))); fm.summary.classList.add('ok'); }
  } else if (grid) fm.summary.textContent = '';
  else if (folds > 1) { fm.summary.textContent = t('tr.folds_runs', { k: folds }); fm.summary.classList.add('ok'); }
  drawLrNote(fm, bad);
  drawSizeNote(fm);
  fm.planBlocked = false;
  if (grid && !bad && !blocked) askPlan(fm); else dropPlan(fm);
  if (!grid) fm.modeHelp.textContent = folds > 1 ? t('tr.mode_single_folds_help') : t('tr.mode_single_help');   // one run per fold, not one run
  fm.create.disabled = blocked || fm.planBlocked;
  fm.countFoot.hidden = fm.summary.hidden || !fm.summary.textContent;
  fm.countFoot.className = `${fm.summary.className} tr-count-foot`;
  fm.countFoot.textContent = fm.summary.textContent;
  fm.blockedWhy.hidden = !wrong.length;
  fm.blockedWhy.textContent = wrong.length ? t('tr.blocked_fields', { fields: wrong.join(', ') }) : '';
  fm.formError.hidden = true;
  if (bad) fm.advBox.open = true;  // the field with the problem must be in view
  fm.advLine.textContent = bad ? `${changedLine(fm, true)} · ${tn('tr.params_invalid', bad, { n: bad })}` : changedLine(fm);
}

/* the networks without batch normalisation that the chosen optimizer and learning rate tend to make predict one class */
function drawLrNote(fm, bad) {
  const risky = bad ? [] : singleClassRisk(requestBody(fm), fm.models);
  fm.lrNote.hidden = !risky.length;
  fill(fm.lrNote, ...(risky.length ? [icon('warning', 14), t('tr.single_class_lr', { models: risky.map(modelName).join(listSeparator()) })] : []));
}

/* the sizes of the chosen version, asked once per version; without them (an older server, an error) no suggestion */
function loadSizes(fm) {
  const n = fm.st.dataset;
  if (n == null || n in fm.sizes) return;
  fm.sizes[n] = null;
  api('GET', `/projects/${fm.env.projectId}/datasets/${n}/sizes`).then((stats) => { fm.sizes[n] = stats; drawSizeNote(fm); }).catch(() => {});
}

/* a smaller input size or tiles from the sizes of the version (#977); "Apply" fills the field */
function drawSizeNote(fm) {
  const m = fm.modelNow();
  const hints = m && fm.st.mode !== 'grid' && fm.st.mode !== 'random' ? sizeHints(fm.sizes[fm.st.dataset], m.params, fm.st.vals) : [];
  fill(fm.sizeNote, ...sizeHintNodes(hints, (h) => {
    fm.st.vals[h.name] = String(h.value);
    const field = /** @type {HTMLInputElement|null} */ (document.getElementById(`tr-p-${h.name}`));
    if (field) field.value = String(h.value);
    changed(fm);
  }));
}

/* "epochs 20 · batch size 8": only what is not the default; the grid lists show as they are */
function changedLine(fm, withErrors = false) {
  const diffs = fm.active.filter((spec) => fm.reads[spec.name] && fm.reads[spec.name].join() !== String([spec.default]))
    .map((spec) => `${paramName(spec.name)} ${fm.reads[spec.name].map((v) => valueText(spec, v)).join(fm.ranges[spec.name] ? '–' : listSeparator())}`);
  if (!diffs.length) return withErrors ? t('tr.params_changed') : t('tr.params_default');
  return diffs.length > 3 ? `${diffs.slice(0, 3).join(' · ')} · ${t('tr.params_more', { n: diffs.length - 3 })}` : diffs.join(' · ');
}
/* "Repeat" (#327): the values of the repeated run over the defaults its model just set (fixed values, grid
   lists, the custom augmentation list, the fold and the device), then the form drawn again */

function applyPreset(fm) {
  const m = fm.modelNow();
  const values = { ...(fm.preset.params || {}), ...(fm.preset.grid || {}), ...((fm.preset.search || {}).space || {}) };
  if (fm.st.mode === 'replicas' && Array.isArray(values.seed)) values.seed = values.seed[0];   // the first seed of repeated replicas (#965)
  if (fm.preset.search) fm.st.search = { trials: String(fm.preset.search.trials), seed: String(fm.preset.search.seed) };
  for (const spec of m.params) {
    if (spec.name === 'start' || !(spec.name in values)) continue;
    const range = values[spec.name] && typeof values[spec.name] === 'object' && !Array.isArray(values[spec.name]) ? values[spec.name] : null;
    if (range) fm.st.scale[spec.name] = range.scale;   // a range of a repeated random search (#968)
    const list = range ? [range.min, range.max] : [].concat(values[spec.name]);
    if (spec.kind === 'choice') fm.st.sel[spec.name] = list.filter((c) => spec.choices.includes(c));
    else if (spec.kind === 'bool') fm.st.vals[spec.name] = !!list[0];
    else fm.st.vals[spec.name] = list.map((v) => fieldText(v, fm.st.mode === 'grid' || fm.st.mode === 'random')).join(listSeparator());
  }
  if (Array.isArray(fm.preset.augmentations)) {
    fm.st.sel.augmentation = ['custom'];
    fm.st.aug = Object.fromEntries(fm.preset.augmentations.map((e) => [e.name, { ...e.params }]));
    fm.st.augLevel = 'custom';
  }
  if (Array.isArray(fm.preset.models)) fm.compare.select(fm.preset.models);
  if (fm.preset.fold != null && foldCount(fm.versionOf())) { fm.st.fold = String(fm.preset.fold); fm.foldSel.value = fm.st.fold; }
  if ([...fm.deviceSel.options].some((o) => o.value === fm.preset.device)) fm.deviceSel.value = fm.preset.device;
  setMode(fm, fm.st.mode);
}

function requestBody(fm) {
  const params = {};
  const grid = {};
  const space = fm.st.mode === 'random' ? searchSpace(fm.reads, fm.ranges) : {};
  for (const spec of fm.active) {
    const list = fm.reads[spec.name];
    if (spec.name in space) continue;
    if (fm.st.mode === 'grid' && list.length > 1) grid[spec.name] = list; else params[spec.name] = list[0];
  }
  const folds = foldCount(fm.versionOf());
  const body = { dataset: fm.st.dataset, fold: folds ? (fm.st.fold === 'all' ? 'all' : Number(fm.st.fold)) : null, model: fm.st.model, start: fm.st.start, mode: fm.st.mode, metric: fm.st.metric, params, grid, device: fm.deviceSel.value };
  if (params.augmentation === 'custom') body.augmentations = augEntries(fm);
  if (fm.st.mode === 'random') body.search = { ...readSearch(fm), space };
  if (fm.st.mode === 'replicas') {   // the seed field gives the first seed of the list (#965)
    delete params.seed;
    body.grid = { seed: readReplicas(fm.st.replicas, (fm.reads.seed || [])[0]).seeds };
  }
  const ids = fm.st.mode === 'grid' || fm.st.mode === 'random' ? fm.compare.ids() : [];
  if (ids.length > 1) {
    body.models = ids;
    /* a setting left at the default of the chosen model stays out, so every other model keeps its own default */
    for (const spec of fm.active) if (spec.name in params && params[spec.name] === spec.default && spec.name !== 'augmentation') delete params[spec.name];
  }
  return body;
}
