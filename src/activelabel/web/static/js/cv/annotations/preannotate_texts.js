// @ts-check
/* The texts of the pre-annotation tab that change with the project type: a regression project (#712) has values
 * where the others have labels or classes. */

/** @typedef {import('./preannotate.js').PreannotateState} PreannotateState */

/* the texts that say "values" instead of "labels" or "classes" in a regression project (#712) */
const VALUE_TEXTS = {
  'pre.accept_text': 'pre.accept_text_values',
  'pre.classes_count': 'pre.classes_count_values',
  'pre.classes_none': 'pre.classes_none_values',
  'pre.classes_title': 'pre.classes_title_values',
  'pre.form_intro': 'pre.form_intro_values',
  'pre.pending': 'pre.pending_values',
  'pre.reject_text': 'pre.reject_text_values',
  'pre.reject_title': 'pre.reject_title_values',
  'pre.replace_text': 'pre.replace_text_values',
  'pre.result': 'pre.result_values',
  'pre.result_done': 'pre.result_done_values',
  'pre.review_help': 'pre.review_help_values',
  'pre.scope_unlabeled': 'pre.scope_unlabeled_values',
  'pre.set_classes': 'pre.set_classes_values',
  'pre.task_unlabeled': 'pre.task_unlabeled_values',
};

/** The key of a text, or of its variant for regression projects, whose pre-annotations are values (#712).
 *  @param {string} key A text key of the pre-annotation tab.
 *  @param {boolean} values Whether the project is a regression project.
 *  @returns {string} The key to use. */
export const textKey = (key, values) => (values && VALUE_TEXTS[key]) || key;

/** Whether the project is a regression project (#619, #712).
 *  @param {PreannotateState} block The state of the tab.
 *  @returns {boolean} True for a regression project. */
export function regression(block) {
  return !!(block.page.ctx && block.page.ctx.project) && block.page.ctx.project.task === 'regression';
}

/** The key of a text for the project of the tab (see textKey).
 *  @param {PreannotateState} block The state of the tab.
 *  @param {string} key A text key of the pre-annotation tab.
 *  @returns {string} The key to use. */
export function tk(block, key) {
  return textKey(key, regression(block));
}
