// @ts-check
/* The Info tab of the annotator, as the Info tab of the Label workspace of Continuous Learning
 * (components/label/label-info.js, #4086): the facts about the image on screen, each one only when there is something
 * to say: the file, its size, its place in the list, then its class and how it was set (classification) or the number
 * of its boxes or shapes, the suggestions still to review, its tags and the problems the curation found. */
import { num, t, tn } from '../../shell/i18n.js';

/**
 * What the Info tab knows about the image on screen.
 * @typedef {{
 *   item: {name: string, width?: number, height?: number, issues?: string[]}|null,
 *   place?: {at: number, total: number, list: string}|null,
 *   now?: {state: string, suggestions: number, shapes: number, cls?: string|null, source?: string|null}|null,
 *   task: string, tags?: string[],
 * }} InfoFacts
 */

/**
 * The term and the value of the row of the labels of the image: its class (classification) or how many boxes or
 * shapes a person kept (the suggestions are counted on their own row).
 * @param {string} task The type of the project.
 * @param {{suggestions: number, shapes: number, cls?: string|null}} now The state of the image.
 * @returns {[string, string]|null} The row, or null for a classification image with no class yet.
 */
function labelRow(task, now) {
  if (task === 'classification') return now.cls ? [t('annotator.info_class'), now.cls] : null;
  const kept = now.shapes - now.suggestions;
  return [t(task === 'detection' ? 'annotator.info_boxes' : 'annotator.info_shapes'), num(kept)];
}

/**
 * The rows of the Info tab, as `[term, value]`, each only when there is something to say.
 * @param {InfoFacts} facts The image, its place, its state once its labels are read (`now`), the type of the project
 *   and the tags of the image.
 * @returns {Array<[string, string]>} The rows; none without an image.
 */
export function infoRows(facts) {
  const { item, place, now } = facts;
  if (!item) return [];
  /** @type {Array<[string, string]|null>} */
  const rows = [
    [t('annotator.info_name'), item.name],
    item.width ? [t('annotator.info_size'), `${num(item.width)} × ${num(item.height ?? 0)} px`] : null,
    place && place.total ? [t('annotator.info_position'), [t('annotator.place_of', { at: num(place.at + 1), total: num(place.total) }), place.list].filter(Boolean).join(' · ')] : null,
    now ? labelRow(facts.task, now) : null,
    now?.cls && now.source ? [t('annotator.info_how'), t(`annotator.class_source_${now.source}`)] : null,
    now?.suggestions ? [t('annotator.info_suggestions'), tn('annotator.state_review', now.suggestions)] : null,
    facts.tags?.length ? [t('annotator.info_tags'), facts.tags.join(', ')] : null,
    item.issues?.length ? [t('annotator.info_issues'), tn('annotator.info_issues_count', item.issues.length)] : null,
  ];
  return /** @type {Array<[string, string]>} */ (rows.filter((row) => row !== null));
}
