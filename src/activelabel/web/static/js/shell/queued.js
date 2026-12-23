// @ts-check
/* The one text of a job that waits in the queue, the same on every screen and in Activity ("Queued · 2nd"). */
import { num, t } from './i18n.js';

/**
 * What a job that is waiting says.
 * @param {{queue_position?: number|null, position?: number|null, status?: string}|null|undefined} state The job (its place in the queue, from 1, when the server knows it).
 * @returns {string} "Queued · #2" with the place, "Queued" without it (in the language of the interface).
 */
export function queuedText(state) {
  const place = state && (state.queue_position || state.position);
  return place ? t('queue.position', { n: num(place) }) : t('queue.waiting');
}
