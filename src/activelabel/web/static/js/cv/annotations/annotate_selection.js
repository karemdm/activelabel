// @ts-check
/* "Annotate N" (#1410): the images picked on the map, or marked in the gallery of a cluster, become a round and the
 * annotator opens on its queue. A project type without the internal annotator goes to the rounds instead. */
import { ANNOTATOR_TYPES, annotatorPath } from '../annotator/annotator_queue.js';
import { api } from '../../shell/api.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/**
 * Keeps the images as a round (the same images twice are one round) and opens them for annotation.
 * @param {{projectId: number, ids: string[], task: string|undefined, openRounds: () => void,
 *   go?: (path: string) => void, from?: string, back?: string}} o The project, the images, the type of the project
 *   (`ctx.project.task`), what shows Annotate > Rounds, how to navigate (the window by default), and the screen it is
 *   opened from with its query, where the annotator's "Back" returns to (#3425; see `annotatorPath`).
 * @returns {Promise<number|null>} The number of the round; null when it could not be created.
 */
export async function annotateImages(o) {
  if (!o.ids.length) return null;
  try {
    const answer = await api('POST', `/projects/${o.projectId}/active-learning/rounds`, { json: { images: o.ids } });
    const number = answer.round.number;
    if (o.task && ANNOTATOR_TYPES.includes(o.task)) {
      (o.go || ((path) => window.location.assign(path)))(annotatorPath(o.projectId, { round: number }, false, o.from || '', o.back || ''));
    } else {
      toast(t('al.round_started', { n: number }), 'success', 4000);
      o.openRounds();
    }
    return number;
  } catch (err) { toastError(err); return null; }
}
