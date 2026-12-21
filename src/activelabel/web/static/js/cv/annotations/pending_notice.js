// @ts-check
/* The line that says annotation files wait for a decision (found in an upload of images, or checked and not yet
 * imported), shown on every step of the project but the one that decides (#1686). */
import { api } from '../../shell/api.js';
import { el, icon } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/**
 * The annotation files waiting for a decision, from what the server kept.
 * @param {number} projectId The project.
 * @returns {Promise<object|null>} The report of the pending check, or null when none waits (or it could not be read).
 */
export async function readPending(projectId) {
  try {
    const { report } = await api('GET', `/projects/${projectId}/annotations/pending`);
    return report && report.token ? report : null;
  } catch (err) {
    return null;  // the line is a hint: the step of the annotations asks again
  }
}

/**
 * The line "N annotation files wait to be imported or discarded" with the button that opens the step that decides.
 * @param {object|null} report The pending report, or null.
 * @param {function(): void} onReview What the button does.
 * @returns {HTMLElement|null} The line, or null when nothing waits.
 */
export function pendingNotice(report, onReview) {
  if (!report) return null;
  const files = Math.max(1, Number((report.counts || {}).annotation_files) || 1);
  return el('p', { class: 'fo-edited', id: 'head-pending', role: 'status' },
    icon('info', 16),
    el('span', null, tn('ann.pending_notice', files)),
    el('button', { type: 'button', class: 'btn small', onclick: onReview }, t('ann.pending_review')));
}
