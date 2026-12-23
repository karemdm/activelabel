// @ts-check
/* "Suggest by neighbours" in the menu of the annotator (#1427): the unlabelled images of the queue get the class of
 * their most similar labelled images as a pre-annotation with a confidence (POST .../suggest/neighbours, which reads
 * the embeddings of the similarity map and computes nothing else). The suggestions are never labels: they wait in
 * "Review". Without a similarity map, or with fewer than 5 labelled images in two classes, the server refuses and the
 * message says what is missing (and where to compute the map). */
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** The project types that get the item. */
export const NEIGHBOUR_TYPES = ['classification'];

/**
 * Asks the server for the suggestions of a queue and says what came of it.
 * @param {{projectId: number, scope: {task: number|null, job: number|null, round?: number|null}}} o The project and the queue.
 * @returns {Promise<{images: number}|null>} The answer, or null when the server refused or failed (the person was told).
 */
export async function suggestByNeighbours({ projectId, scope }) {
  const body = Object.fromEntries(['task', 'job', 'round'].filter((k) => scope[k] != null).map((k) => [k, scope[k]]));
  try {
    const done = await api('POST', `/projects/${projectId}/suggest/neighbours`, { json: body });
    toast(done.images ? tn('annotator.nb_done', done.images) : t('annotator.nb_none'), 'info', 8000);
    return done;
  } catch (err) {
    const e = /** @type {{code?: string|null, message: string}} */ (err);
    if (e.code === 'neighbours_no_embeddings') {
      toast(el('span', null, `${e.message} `, el('a', { href: `/projects/${projectId}#explore/map` }, t('annotator.nb_go_map'))), 'error', 0);
    } else toastError(err);
    return null;
  }
}

/**
 * The item of the annotator's menu that suggests classes from the neighbours (classification only).
 * @param {{projectId: number, task: string, scope: () => {task: number|null, job: number|null, round?: number|null, ids?: string[]}, onDone: () => void}} o
 *   The project, its type, the queue now and what to do when suggestions were written.
 * @returns {{label: string, reason: string, onclick: () => void}[]} The item (none for another type).
 */
export function neighbourItems({ projectId, task, scope, onDone }) {
  if (!NEIGHBOUR_TYPES.includes(task) || (scope().ids || []).length) return [];   // the server reads a task, job or round: not a list of images
  return [{
    label: t('annotator.nb_suggest'),
    reason: t('annotator.nb_hint'),
    onclick: async () => { const done = await suggestByNeighbours({ projectId, scope: scope() }); if (done?.images) onDone(); },
  }];
}
