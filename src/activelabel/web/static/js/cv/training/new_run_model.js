// @ts-check
/* The Training step, the new run: the family, kind, model, way to start and mode of the form, and the values of a repeated run. */
import { openLicence } from './licence.js';
import { archsOf, defaultModel, largeForCpu, modelName } from '../models/model_picker.js';
import { metricName, startName } from '../common/names.js';
import { foldCount } from './run_format.js';
import { el, fill, icon } from '../../shell/dom.js';
import { listSeparator, nf1, num, parseNumber, splitNumbers, t, tr } from '../../shell/i18n.js';
import { startHelpText } from './new_run_rules.js';
import { carryValues, drawParams, fieldText } from './new_run_params.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/**
 * Lists the families as one choice each, with how many architectures they have, and draws their hint. A family that
 * waits for its license stays in the list and can be chosen to read and accept the license: its cards stay off, and
 * so does Start, until it is accepted. One family alone is not offered as a choice: the summary names it.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function drawFamilies(state) {
  fill(state.familyBox, ...state.FAMILIES.map((f) => {
    const input = el('input', { type: 'radio', name: 'tr-family', id: `tr-family-${f}`, value: f, class: 'sr-only', onchange: () => { state.touched = true; chooseFamily(state, f); } });
    input.checked = f === state.st.family;
    return el('label', { for: input.id, class: 'seg-opt' }, input, `${tr(`tr.family.${f}`, f)} (${num(archsOf(state.models, f).length)})`);
  }));
  state.familyBox.hidden = state.FAMILIES.length < 2;
  drawFamilyNote(state);
}

/**
 * Draws the hint under the families: with a family that waits for its license chosen, the button that reads and
 * accepts it (its cards are off until then).
 *
 * @param {NewRunState} state The dialog's state.
 */
function drawFamilyNote(state) {
  const f = state.st.family;
  fill(state.familyNote,
    el('p', null, t('tr.family_help')),
    state.blocked(f) ? el('button', { type: 'button', class: 'btn small', 'data-act': `licence-${f}`, onclick: () => openLicence(state.licenceOf(f), (accepted) => {
      Object.assign(state.licenceOf(f), accepted);
      drawFamilies(state);
      chooseFamily(state, f);
      /** @type {HTMLElement|null} */ (state.picker.archField.querySelector('input:checked'))?.focus();
    }) }, t('tr.licence_open', { family: tr(`tr.family.${f}`, f), name: state.licenceOf(f).name })) : null);
}

/**
 * Another family: its default model, with the values that still apply carried over (#312).
 *
 * @param {NewRunState} state The dialog's state.
 * @param {string} f The family.
 */
export function chooseFamily(state, f) {
  state.st.family = f;
  const m = defaultModel(state.models, f, state.defaultArch, state.st.env && state.st.env.default_size);
  state.st.model = m.id;
  state.picker.setFamily(f, m);
  drawFamilyNote(state);
  drawModel(state);
}

/**
 * Another Tipo: its families only, and the first one that can be chosen with its default model.
 *
 * @param {NewRunState} state The dialog's state.
 * @param {string} k The kind of task.
 */
export function chooseKind(state, k) {
  state.kind = k;
  state.kindNote.hidden = k !== 'semantic';
  state.models.splice(0, state.models.length, ...state.ofKind(k));
  state.FAMILIES = state.familiesOf();
  state.st.family = state.FAMILIES.find((f) => !state.blocked(f)) || state.FAMILIES[0];
  drawFamilies(state);
  chooseFamily(state, state.st.family);
  state.onChange();
}

/**
 * Shows the way to start the model supports, and its help.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function drawStart(state) {
  const m = state.modelNow();
  if (!m.supports_pretrained) state.st.start = 'scratch';
  for (const [s, input] of Object.entries(state.startInputs)) {
    input.checked = state.st.start === s;
    state.startLabels[s].hidden = s !== 'scratch' && !m.supports_pretrained;   // not offered, rather than grayed out
  }
  state.startHelp.textContent = m.supports_pretrained ? startHelpText(m, state.st.start) : t('tr.start_scratch_only');
}

/**
 * Another mode (one run, grid, random search or replicas): one value per setting where the mode takes one, the helps and boxes of the mode, and the settings drawn again.
 *
 * @param {NewRunState} state The dialog's state.
 * @param {string} mode The mode.
 */
export function setMode(state, mode) {
  state.st.mode = mode;
  if (mode === 'single' || mode === 'replicas') {   // one value per setting
    for (const spec of state.active) {
      if (spec.kind === 'int' || spec.kind === 'float') {
        const first = splitNumbers(state.st.vals[spec.name], spec.kind === 'int')[0] || '';
        state.st.vals[spec.name] = Number.isFinite(parseNumber(first)) ? String(parseNumber(first)) : first;
      }
      if (spec.kind === 'choice') state.st.sel[spec.name] = state.st.sel[spec.name].slice(0, 1);
    }
  }
  state.modeHelp.textContent = t(`tr.mode_${mode}_help`);
  state.compareBox.hidden = mode === 'single' || mode === 'replicas';
  state.searchBox.hidden = mode !== 'random';
  state.replicaBox.hidden = mode !== 'replicas';
  if (mode === 'grid' || mode === 'random') state.advBox.open = true;  // a search is about the values: show them
  drawParams(state);
}

/**
 * Says which packages a model needs, as what this computer has or lacks once the environment answered (#635).
 *
 * @param {NewRunState} state The dialog's state.
 * @param {any} m The model.
 */
export function drawModelNote(state, m) {
  const need = m.packages || [];
  const have = state.st.env && state.st.env.exists ? Object.keys(state.st.env.packages || {}).map((n) => n.toLowerCase().replace(/[-_.]+/g, '-')) : null;
  const missing = have ? need.filter((p) => !have.includes(p.toLowerCase().replace(/[-_.]+/g, '-'))) : need;
  /* until the environment answered nothing is claimed: "still needs" would read as an install to come (#1903) */
  const pkgs = !need.length ? '' : !state.st.env ? t('tr.packages_checking') : have && !missing.length ? t('tr.packages_ready', { list: need.join(', ') })
    : t('tr.packages_note', { list: missing.join(', ') });
  state.modelNote.textContent = [tr(`tr.note.${m.family}`, ''), pkgs, state.st.env && state.st.env.build_mismatch ? t('tr.build_mismatch') : ''].filter(Boolean).join(' ');
}

/**
 * Warns of a very large network when the device chosen is the CPU, or automatic on a computer without a GPU (once known).
 *
 * @param {NewRunState} state The dialog's state.
 */
export function drawCpuWarning(state) {
  const m = state.modelNow();
  const onCpu = state.deviceSel.value === 'cpu' || (state.deviceSel.value === 'auto' && !!state.st.env && !state.st.env.gpu);
  const show = onCpu && largeForCpu(m);
  state.cpuWarning.hidden = !show;
  fill(state.cpuWarning, ...(show ? [icon('warning', 16), t('tr.cpu_large', { model: modelName(m), params: nf1.format(m.params_m) })] : []));
}

/** How many changes of the settings the line under the model names; the rest is counted (#2579). */
const CHANGES_SHOWN = 2;

/**
 * The line that says what a change of model did to the settings: the first changes, then how many more.
 * Two lines at most, so the form of the dialog does not start to scroll when it appears.
 *
 * @param {string} model The new model's name.
 * @param {string[]} notes One sentence per setting that changed.
 * @returns {string} The line; empty when nothing changed.
 */
export function changesLine(model, notes) {
  if (!notes.length) return '';   // nothing changed: nothing to say
  const shown = notes.length > CHANGES_SHOWN ? [...notes.slice(0, CHANGES_SHOWN), t('tr.params_more', { n: notes.length - CHANGES_SHOWN })] : notes;
  return `${t('tr.chg_title', { model })} ${shown.join(' · ')}`;
}

/**
 * Shows the model chosen: its note, metrics, way to start and settings. Another size of the same architecture (`sizeOnly`) keeps every value the person chose and says nothing, unless a value had to go back to its default (#312, #632).
 *
 * @param {NewRunState} state The dialog's state.
 * @param {boolean} [sizeOnly] Whether only the size of the same architecture changed.
 */
export function drawModel(state, sizeOnly = false) {
  const m = state.modelNow();
  /* the catalog's own note is English: the screen says it by family, in the interface language */
  drawModelNote(state, m);
  const notes = carryValues(state, state.shownModel);
  if (!m.metrics.includes(state.st.metric)) {   // a metric the person chose stays while the new model has it
    if (state.shownModel && state.st.metric) notes.push(t('tr.chg_default', { p: t('tr.select_metric'), v: metricName(m.default_metric) }));
    state.st.metric = m.default_metric;
  }
  fill(state.metricSel, ...m.metrics.map((x) => el('option', { value: x, selected: x === state.st.metric }, metricName(x))));
  const start = state.st.start;
  drawStart(state);
  if (state.shownModel && state.st.start !== start) notes.push(t('tr.chg_default', { p: t('tr.start'), v: startName(state.st.start) }));
  if (state.shownModel && sizeOnly && !notes.resets) state.modelChanges.textContent = '';
  else if (state.shownModel) {
    state.modelChanges.textContent = changesLine(modelName(m), notes);
  }
  state.shownModel = m;
  drawCpuWarning(state);
  state.compare.setPrimary(m);
  setMode(state, state.st.mode);
}

/**
 * "Repeat" (#327): puts the values of the repeated run over the defaults its model just set (fixed values, grid lists, the custom augmentation list, the fold and the device), then draws the form again.
 *
 * @param {NewRunState} state The dialog's state.
 */
export function applyPreset(state) {
  const m = state.modelNow();
  const values = { ...(state.preset.params || {}), ...(state.preset.grid || {}), ...((state.preset.search || {}).space || {}) };
  if (state.st.mode === 'replicas' && Array.isArray(values.seed)) values.seed = values.seed[0];   // the first seed of repeated replicas (#965)
  if (state.preset.search) state.st.search = { trials: String(state.preset.search.trials), seed: String(state.preset.search.seed) };
  for (const spec of m.params) {
    if (spec.name === 'start' || !(spec.name in values)) continue;
    const range = values[spec.name] && typeof values[spec.name] === 'object' && !Array.isArray(values[spec.name]) ? values[spec.name] : null;
    if (range) state.st.scale[spec.name] = range.scale;   // a range of a repeated random search (#968)
    const list = range ? [range.min, range.max] : [].concat(values[spec.name]);
    if (spec.kind === 'choice') state.st.sel[spec.name] = list.filter((c) => spec.choices.includes(c));
    else if (spec.kind === 'bool') state.st.vals[spec.name] = !!list[0];
    else state.st.vals[spec.name] = list.map((v) => fieldText(v, state.st.mode === 'grid' || state.st.mode === 'random')).join(listSeparator());
  }
  if (Array.isArray(state.preset.augmentations)) {
    state.st.sel.augmentation = ['custom'];
    state.st.aug = Object.fromEntries(state.preset.augmentations.map((e) => [e.name, { ...e.params }]));
    state.st.augLevel = 'custom';
  }
  if (Array.isArray(state.preset.models)) state.compare.select(state.preset.models);
  if (state.preset.fold != null && foldCount(state.versionOf())) { state.st.fold = String(state.preset.fold); state.foldSel.value = state.st.fold; }
  if ([...state.deviceSel.options].some((o) => o.value === state.preset.device)) state.deviceSel.value = state.preset.device;
  if (state.deviceSel.value !== 'auto' && state.moreBox) state.moreBox.open = true;   // a device other than "Automatic" is in view (#4104)
  setMode(state, state.st.mode);
}
