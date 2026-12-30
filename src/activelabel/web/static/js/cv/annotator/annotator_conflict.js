// @ts-check
/* The question after a conflict of the annotator (#1668): the labels saved now, the ones of this screen or, with
 * shapes, both versions joined (#3567); the shapes only one side has are named under it, by class. */

import { num } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';
import { conflictDialog } from './annotator_view.js';

/**
 * A conflict: asks whether the labels saved now, the ones of this screen or both stay (#1668, #3567); one question
 * at a time. With the same shapes on both sides it asks nothing and takes the revision saved now (#3765).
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
    if (!onlyIn(saved.labels, mine.labels).length && !onlyIn(mine.labels, saved.labels).length) { await reload(a); return; }   // the same shapes on both sides: nothing to choose, the new revision is taken (#3765)
    const item = a.items.find((i) => i.id === id);
    const named = a.project.task === 'classification';   // one class per image: the names tell what differs, not two counts of 1
    const classesOf = (/** @type {{labels: {label: string}[]}} */ side) => (named ? side.labels.map((l) => l.label) : null);
    const only = named ? null : { saved: listText(onlyIn(saved.labels, mine.labels)), mine: listText(onlyIn(mine.labels, saved.labels)) };
    if (a.notice) a.notice.hidden = true;   // the question is the one message; the notice says the same (#3765)
    const choice = await conflictDialog({ name: item ? item.name : id, saved: saved.labels.length, mine: mine.labels.length, savedClasses: classesOf(saved), mineClasses: classesOf(mine), only });
    if (choice === 'mine') await a.session.keepMine();
    else if (choice === 'both') await a.session.keepMine(joined(saved.labels, mine.labels));
    else await reload(a);
  } catch (err) {
    toastError(err);
  } finally {
    a.asking = false;
  }
}

/** The parts of a label that make it the same shape: its class and geometry. */
const SHAPE_PARTS = ['label', 'bbox', 'polygons', 'holes', 'keypoints'];

/**
 * What makes two labels the same shape: the class and the geometry, numbers rounded so a copy read back matches.
 * @param {Record<string, any>} label The label.
 * @returns {string} The key.
 */
export function shapeKey(label) {
  return JSON.stringify(SHAPE_PARTS.map((part) => label[part] ?? null), (_, value) => (typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value));
}

/**
 * The labels of one side that the other side does not have (each shape counted once per copy).
 * @template {{label: string}} L
 * @param {L[]} side The labels of the side.
 * @param {L[]} other The labels of the other side.
 * @returns {L[]} Those only the side has, in its order.
 */
export function onlyIn(side, other) {
  const left = new Map();
  for (const label of other) left.set(shapeKey(label), (left.get(shapeKey(label)) ?? 0) + 1);
  return side.filter((label) => {
    const key = shapeKey(label);
    const n = left.get(key) ?? 0;
    if (n) left.set(key, n - 1);
    return !n;
  });
}

/**
 * Both versions joined: the labels saved now, then those only this screen has (#3567).
 * @template {{label: string}} L
 * @param {L[]} saved The labels saved now.
 * @param {L[]} mine The labels of this screen.
 * @returns {L[]} The joined list.
 */
export const joined = (saved, mine) => [...saved, ...onlyIn(mine, saved)];

/**
 * Shapes counted by class, as a short list ("1 cat, 2 dog").
 * @param {{label: string}[]} labels The shapes.
 * @returns {string} The list, '' with none.
 */
export function listText(labels) {
  const counts = new Map();
  for (const { label } of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([name, n]) => `${num(n)} ${name}`).join(', ');
}
