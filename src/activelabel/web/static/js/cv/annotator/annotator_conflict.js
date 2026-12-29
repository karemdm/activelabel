// @ts-check
/* The question after a conflict of the annotator (#1668): the labels saved now, or the ones of this screen. */

import { toastError } from '../../shell/toast.js';
import { conflictDialog } from './annotator_view.js';

/**
 * A conflict: asks whether the labels saved now or the ones of this screen stay (#1668); one question at a time.
 * @param {any} a The state of the screen.
 * @param {string} id The image the server refused.
 * @param {(a: any) => Promise<void>} reload Keeps the labels saved now: reads the image again and shows it.
 * @returns {Promise<void>} Once answered.
 */
export async function askConflict(a, id, reload) {
  if (a.asking) return;
  a.asking = true;
  try {
    const saved = await a.session.read(id, true);   // the conflict stays until the choice
    const mine = a.session.refused();
    if (!mine) return;
    const item = a.items.find((i) => i.id === id);
    const named = a.project.task === 'classification';   // one class per image: the names tell what differs, not two counts of 1
    const classesOf = (/** @type {{labels: {label: string}[]}} */ side) => (named ? side.labels.map((l) => l.label) : null);
    const choice = await conflictDialog({ name: item ? item.name : id, saved: saved.labels.length, mine: mine.labels.length, savedClasses: classesOf(saved), mineClasses: classesOf(mine) });
    if (choice === 'mine') await a.session.keepMine();
    else await reload(a);
  } catch (err) {
    toastError(err);
  } finally {
    a.asking = false;
  }
}
