// @ts-check
/* Step 2, Annotations: how checked files join the annotations already there (complete, add, replace; for regression
 * values also update), with what each choice leaves out. The counts come from the report of the check, and from the
 * previews again when the person maps regression columns to targets of the project (the report is then updated in
 * place). Regression says "values" where the other tasks say "objects" or "annotations" (#2356). */
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/** The modes of a regression project, and of the other tasks, in the order they are shown. */
const MODES = ['merge', 'add', 'replace'];
const VALUE_MODES = ['merge', 'add', 'update', 'replace'];

/** The key of a text of the regression ("values") version, which has its own words.
 *  @param {string} key @param {boolean} values @returns {string} */
const word = (key, values) => (values ? `${key}_values` : key);

/**
 * How the checked files join the annotations already there, with what each choice leaves out.
 * @param {*} report The report of the check (its `completion`, `addition`, `update` and `replacement` are read on every `update`).
 * @param {(mode: string) => void} [onChange] Called with the mode each time the person picks another.
 * @param {boolean} [values] Regression: the texts say values, and "Update values" is offered.
 * @returns {{node: HTMLElement, mode: () => string, update: () => void}} The choice, a reader of the chosen mode and
 *   the redraw of the counts after the report changed.
 */
export function modeChooser(report, onChange = () => {}, values = false) {
  let mode = 'merge';
  /* "Complete" leaves the annotated images as they are: say how many, and how many annotations stay out */
  const skipImages = el('p');
  const skipLabels = el('p');
  const skipNote = el('div', { class: 'hint', 'data-role': 'completion-skipped' }, skipImages, skipLabels);
  /* "Add objects": how many objects of the file enter, how many are left out as already there and how many the file repeats (#2517) */
  const addObjects = el('p');
  const addSkipped = el('p');
  const addRepeated = el('p');
  const addNote = el('div', { class: 'hint', 'data-role': 'addition-counts' }, addObjects, addSkipped, addRepeated);
  /* "Update values": how many values change, are new, or are the same already */
  const updChanged = el('p');
  const updAdded = el('p');
  const updSame = el('p');
  const updNote = el('div', { class: 'hint', 'data-role': 'update-counts' }, updChanged, updAdded, updSame);
  /* "Replace": how many current annotations in how many images go before the import (#1684) */
  const replaceCount = el('p');
  const replaceNote = el('div', { class: 'hint', 'data-role': 'replacement-impact' }, replaceCount, el('p', null, t('ann.replace_backup')));
  const update = () => {
    const skip = report.completion || {};
    const add = report.addition || {};
    const upd = report.update || {};
    skipImages.textContent = tn((values ? 'ann.completion_images_values' : 'ann.completion_images'), skip.images_skipped || 0);
    skipLabels.textContent = tn((values ? 'ann.completion_labels_values' : 'ann.completion_labels'), skip.labels_skipped || 0);
    addObjects.textContent = tn((values ? 'ann.addition_objects_values' : 'ann.addition_objects'), add.objects_added || 0);
    addSkipped.textContent = tn((values ? 'ann.addition_skipped_values' : 'ann.addition_skipped'), add.objects_skipped || 0);
    addRepeated.textContent = add.objects_repeated ? tn((values ? 'ann.addition_repeated_values' : 'ann.addition_repeated'), add.objects_repeated) : '';
    addRepeated.hidden = !add.objects_repeated;
    updChanged.textContent = tn('ann.update_changed', upd.values_updated || 0);
    updAdded.textContent = tn('ann.update_added', upd.values_added || 0);
    updSame.textContent = tn('ann.update_same', upd.values_unchanged || 0);
    replaceCount.textContent = replaceImpact(report, values);
    skipNote.hidden = mode !== 'merge' || !(skip.images_skipped > 0);
    addNote.hidden = mode !== 'add';
    updNote.hidden = mode !== 'update';
    replaceNote.hidden = mode !== 'replace';
  };
  update();
  const modeBox = el('fieldset', { class: 'mode-box' },
    el('legend', null, t((values ? 'ann.mode_title_values' : 'ann.mode_title'))),
    ...(values ? VALUE_MODES : MODES).map((m) =>
      el('label', { class: 'radio-row' },
        el('input', { type: 'radio', name: 'ann-mode', value: m, checked: m === mode, onchange: () => { mode = m; update(); onChange(m); } }),
        el('span', null, el('strong', null, t(`${word(`ann.mode_${m}`, values)}`)), el('span', { class: 'muted' }, ` — ${t(`${word(`ann.mode_${m}`, values)}.help`)}`)))),
    skipNote, addNote, updNote, replaceNote);
  return { node: modeBox, mode: () => mode, update };
}

/**
 * "N current annotations in M images will be removed", what Replace does before it imports.
 * @param {*} report The report of the check.
 * @param {boolean} [values] Regression: say values.
 * @returns {string} The sentence.
 */
export function replaceImpact(report, values = false) {
  const r = report.replacement || {};
  return tn((values ? 'ann.replace_impact_values' : 'ann.replace_impact'), r.labels_removed || 0, { images: tn('ann.impact_images', r.images_removed || 0) });
}

/**
 * How many annotations (values) Import would write in a mode.
 * @param {*} report The report of the check.
 * @param {string} mode `merge`, `add`, `update` or `replace`.
 * @returns {number} The count; 0 means Import would change nothing but, in Replace, the removal of the current ones.
 */
export function importCount(report, mode) {
  if (mode === 'replace') return (report.replacement || {}).labels_entering || 0;
  if (mode === 'add') return (report.addition || {}).objects_added || 0;
  if (mode === 'update') { const u = report.update || {}; return (u.values_updated || 0) + (u.values_added || 0); }
  const done = report.completion || {};   // Complete writes an object the files repeat once, as Add objects does (#2579)
  return Math.max(((report.counts || {}).labels_total || 0) - (done.labels_skipped || 0) - (done.labels_repeated || 0), 0);
}

/**
 * What Import would do to the project in a mode, for the line beside its button (#1684).
 * @param {*} report The report of the check.
 * @param {string} mode `merge`, `add`, `update` or `replace`.
 * @param {boolean} [values] Regression: say values.
 * @returns {string} The sentence.
 */
export function modeSummary(report, mode, values = false) {
  if (mode === 'replace') {
    const r = report.replacement || {};
    return tn((values ? 'ann.summary_replace_values' : 'ann.summary_replace'), r.labels_removed || 0, { entering: r.labels_entering || 0 });
  }
  return tn(word(`ann.summary_${mode}`, values), importCount(report, mode));
}
