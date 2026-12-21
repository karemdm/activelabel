// @ts-check
/* Step 2, Annotations: how checked files join the annotations already there (complete, add, replace), with what
 * each choice leaves out. The counts come from the report of the check, and from the previews again when the
 * person maps regression columns to targets of the project (the report is then updated in place). */
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/**
 * How the checked files join the annotations already there (merge, add, replace), with what each choice leaves out.
 * @param {*} report The report of the check (its `completion`, `addition` and `replacement` are read on every `update`).
 * @param {(mode: string) => void} [onChange] Called with the mode each time the person picks another.
 * @returns {{node: HTMLElement, mode: () => string, update: () => void}} The choice, a reader of the chosen mode and
 *   the redraw of the counts after the report changed.
 */
export function modeChooser(report, onChange = () => {}) {
  let mode = 'merge';
  /* "Complete" leaves the annotated images as they are: say how many, and how many annotations stay out */
  const skipImages = el('p');
  const skipLabels = el('p');
  const skipNote = el('div', { class: 'hint', 'data-role': 'completion-skipped' }, skipImages, skipLabels);
  /* "Add objects": how many objects of the file enter and how many are left out as already there */
  const addObjects = el('p');
  const addSkipped = el('p');
  const addNote = el('div', { class: 'hint', 'data-role': 'addition-counts' }, addObjects, addSkipped);
  /* "Replace": how many current annotations in how many images go before the import (#1684) */
  const replaceCount = el('p');
  const replaceNote = el('div', { class: 'hint', 'data-role': 'replacement-impact' }, replaceCount, el('p', null, t('ann.replace_backup')));
  const update = () => {
    const skip = report.completion || {};
    const add = report.addition || {};
    skipImages.textContent = tn('ann.completion_images', skip.images_skipped || 0);
    skipLabels.textContent = tn('ann.completion_labels', skip.labels_skipped || 0);
    addObjects.textContent = tn('ann.addition_objects', add.objects_added || 0);
    addSkipped.textContent = tn('ann.addition_skipped', add.objects_skipped || 0);
    replaceCount.textContent = replaceImpact(report);
    skipNote.hidden = mode !== 'merge' || !(skip.images_skipped > 0);
    addNote.hidden = mode !== 'add';
    replaceNote.hidden = mode !== 'replace';
  };
  update();
  const modeBox = el('fieldset', { class: 'mode-box' },
    el('legend', null, t('ann.mode_title')),
    ...['merge', 'add', 'replace'].map((m) =>
      el('label', { class: 'radio-row' },
        el('input', { type: 'radio', name: 'ann-mode', value: m, checked: m === mode, onchange: () => { mode = m; update(); onChange(m); } }),
        el('span', null, el('strong', null, t(`ann.mode_${m}`)), el('span', { class: 'muted' }, ` — ${t(`ann.mode_${m}.help`)}`)))),
    skipNote, addNote, replaceNote);
  return { node: modeBox, mode: () => mode, update };
}

/**
 * "N current annotations in M images will be removed", what Replace does before it imports.
 * @param {*} report The report of the check.
 * @returns {string} The sentence.
 */
export function replaceImpact(report) {
  const r = report.replacement || {};
  return tn('ann.replace_impact', r.labels_removed || 0, { images: tn('ann.impact_images', r.images_removed || 0) });
}

/**
 * What Import would do to the project in a mode, for the line beside its button (#1684).
 * @param {*} report The report of the check.
 * @param {string} mode `merge`, `add` or `replace`.
 * @returns {string} The sentence.
 */
export function modeSummary(report, mode) {
  if (mode === 'replace') {
    const r = report.replacement || {};
    return tn('ann.summary_replace', r.labels_removed || 0, { entering: r.labels_entering || 0 });
  }
  if (mode === 'add') return tn('ann.summary_add', (report.addition || {}).objects_added || 0);
  const left = ((report.counts || {}).labels_total || 0) - ((report.completion || {}).labels_skipped || 0);
  return tn('ann.summary_merge', Math.max(left, 0));
}
