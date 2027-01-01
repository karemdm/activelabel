// @ts-check
/* The Info tab of the annotator, as the Info tab of the Label workspace of Continuous Learning
 * (components/label/label-info.js, #4086): the facts about the image on screen, each one only when there is something
 * to say: the file, its size, its place in the list, then its class and how it was set (classification) or the number
 * of its boxes or shapes, the suggestions still to review, its tags and the problems the curation found; with the
 * history of its labels (#4245), when its class was set or its labels last changed and when it was checked. */
import { fmtDateTime, num, t, tn } from '../../shell/i18n.js';
import { latestStamp, viaText } from './annotator_history.js';

/**
 * What the Info tab knows about the image on screen.
 * @typedef {{
 *   item: {name: string, width?: number, height?: number, issues?: string[], checked_at?: string|null}|null,
 *   place?: {at: number, total: number, list: string}|null,
 *   now?: {state: string, suggestions: number, shapes: number, cls?: string|null, source?: string|null}|null,
 *   task: string, tags?: string[],
 *   told?: import('./annotator_history.js').Told|null, current?: import('./annotator_history.js').Stamp|null,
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
 * The row of how the class was set, with when; a class that came from an import (the FiftyOne session) says so, as its
 * history does (as Continuous Learning: "confirmed by you · 31 Dec 2026, 10:00").
 * @param {InfoFacts} facts The facts.
 * @returns {[string, string]|null} The row, or null without a class.
 */
function howRow(facts) {
  const { now, current } = facts;
  if (!now?.cls || !now.source) return null;
  const source = current?.via === 'import' ? 'imported' : now.source;   // the latest stamp says how it came (#4340)
  return [t('annotator.info_how'), [t(`annotator.class_source_${source}`), current ? fmtDateTime(current.at) : null].filter(Boolean).join(' · ')];
}

/**
 * The row of the last change of the labels of an image with shapes: when and how.
 * @param {InfoFacts} facts The facts.
 * @returns {[string, string]|null} The row, or null for a classification image or labels with no stamp.
 */
function changedRow(facts) {
  const last = facts.task === 'classification' ? null : latestStamp(facts.told);
  return last ? [t('annotator.info_changed'), `${fmtDateTime(last.at)} · ${viaText(last.via)}`] : null;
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
    howRow(facts),
    changedRow(facts),
    now?.suggestions ? [t('annotator.info_suggestions'), tn('annotator.state_review', now.suggestions)] : null,
    facts.tags?.length ? [t('annotator.info_tags'), facts.tags.join(', ')] : null,
    item.issues?.length ? [t('annotator.info_issues'), tn('annotator.info_issues_count', item.issues.length)] : null,
    facts.told?.checked_at ? [t('annotator.info_checked'), fmtDateTime(facts.told.checked_at)] : null,
    item.checked_at ? [t('annotator.info_labels_checked'), fmtDateTime(item.checked_at)] : null,   // Check labels (#4077)
  ];
  return /** @type {Array<[string, string]>} */ (rows.filter((row) => row !== null));
}
