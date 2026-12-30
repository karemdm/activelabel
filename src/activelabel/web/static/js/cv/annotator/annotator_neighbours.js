// @ts-check
/* "Suggest by neighbors" in the top bar of the annotator (#1427): the unlabeled images of the queue get the class of
 * their most similar labeled images as a pre-annotation with a confidence (POST .../suggest/neighbours, which reads
 * the embeddings of the similarity map and computes nothing else). The suggestions are never labels: they wait in
 * "Review". Without a similarity map, or with fewer than 5 labeled images in two classes, the server refuses and the
 * message says what is missing (and where to compute the map). */
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** The project types that get the item. */
const NEIGHBOUR_TYPES = ['classification'];

/**
 * Asks the server for the suggestions of a queue and says what came of it.
 * @param {object} o The project and the queue.
 * @param {number} o.projectId The project.
 * @param {{task: number|null, job: number|null, round?: number|null}} o.scope The task, job or round of the queue.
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
      toast(el('span', null, `${e.message} `, el('a', { href: `/projects/${projectId}#explore/map` }, t('annotator.nb_go_map'))), 'info', 15000);   // a step still to do, not a failure: it goes by itself (#2936)
    } else toastError(err);
    return null;
  }
}

/**
 * Why the item cannot run now, or null when it can (#3422): nothing left to annotate in the queue, or no similarity
 * map to read the neighbors from. An unknown state (still being read) leaves the item on: the server says what is missing.
 * @param {number|null} waiting The images of the queue with no annotation and no suggestion, null when unknown.
 * @param {boolean|null} mapped Whether the project has a similarity map, null when unknown.
 * @returns {string|null} The reason, or null.
 */
export function neighbourBlock(waiting, mapped) {
  if (waiting === 0) return t('annotator.nb_no_todo');
  if (mapped === false) return t('annotator.nb_no_map');
  return null;
}

/**
 * The action of the annotator's top bar that suggests classes from the neighbors (classification only).
 * @param {object} o The project, its type, the queue now and what to do when suggestions were written.
 * @param {number} o.projectId The project.
 * @param {string} o.task The type of the project.
 * @param {() => {task: number|null, job: number|null, round?: number|null, ids?: string[]}} o.scope Gives the queue now.
 * @param {() => void} o.onDone Runs when suggestions were written.
 * @param {() => number|null} [o.waiting] Gives the images left to annotate in the queue (null when unknown).
 * @param {() => boolean|null} [o.mapped] Gives whether the project has a similarity map (null when unknown).
 * @returns {{label: string, reason: string, disabled: boolean, onclick: () => void}[]} The item (none for another type);
 *   off, with the reason as its hint, when it would only answer that there is nothing to do.
 */
export function neighbourItems({ projectId, task, scope, onDone, waiting = () => null, mapped = () => null }) {
  if (!NEIGHBOUR_TYPES.includes(task) || (scope().ids || []).length) return [];   // the server reads a task, job or round: not a list of images
  const block = neighbourBlock(waiting(), mapped());
  return [{
    label: t('annotator.nb_suggest'),
    reason: block ?? t('annotator.nb_hint'),
    disabled: block !== null,
    onclick: async () => { const done = await suggestByNeighbours({ projectId, scope: scope() }); if (done?.images) onDone(); },
  }];
}
