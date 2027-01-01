// @ts-check
/* "Copy previous" in the bar under the image (#4080), as in Continuous Learning (components/boxes/box-copy.js,
 * box-copy-pick.js): the boxes, polygons or poses of the nearest earlier image of the queue that has labels are put on
 * the image on screen, for a fixed camera whose objects stay nearly where they were. The copy is the person's (no
 * score, no model), goes in as one change, so one Undo takes it all back, and is selected to be nudged. The arrow beside
 * it opens "Choose what to copy": one class, or a tick per object. The control is off, with its reason in the tooltip,
 * while the image is read, when no earlier image has labels or when this one already has some; it is not offered on a
 * read-only image. Shift + D copies, Shift + S chooses. As in Continuous Learning the copy waits, not saved, with a
 * note and its Keep copy button: an edit of a shape, Keep copy or marking the image saves it, Undo takes it all back
 * and another image drops it. */
import { dialogCancelButton, openModal } from '../../../shell/dialogs.js';
import { el, icon } from '../../../shell/dom.js';
import { num, t, tn } from '../../../shell/i18n.js';
import { closeToastsWith, toast } from '../../../shell/toast.js';
import { isPrediction } from '../../common/labels.js';

/**
 * @typedef {{id: string, name: string, labels?: number, video?: string|null}} CopyItem An image of the queue (`labels`:
 *   how many labels of a person it has; `video`: the video it is a frame of).
 */

/**
 * The image the copy comes from: the nearest earlier image of the queue with labels of a person.
 * @param {CopyItem[]} items The queue.
 * @param {number} at The place of the image on screen.
 * @returns {CopyItem|null} The image, or null when no earlier image has labels.
 */
export function previousSource(items, at) {
  for (let i = Math.min(at, items.length) - 1; i >= 0; i -= 1) if ((items[i]?.labels ?? 0) > 0) return items[i];
  return null;
}

/**
 * Whether the copy goes between two frames of the same video, where a box keeps its track (#4433).
 * @param {{video?: string|null}|null} item The image on screen.
 * @param {{video?: string|null}|null} source The image the copy comes from.
 * @returns {boolean} True when both are frames of one video.
 */
export function sameVideo(item, source) {
  return Boolean(item?.video) && item?.video === source?.video;
}

/**
 * The labels of the person of an image, as new labels of the person: what made them (score, model) stays behind, and
 * so does the mark of a box filled between keyframes (#4362). A box keeps its track, the same object on the next
 * frame, only between frames of one video: a track number belongs to one video of the project, and an image that is
 * not a frame has no Track group to take it off (#4433).
 * @param {any[]} labels The labels of the image the copy comes from.
 * @param {boolean} [keepTrack] Whether the copies keep their track (the source is a frame of the same video).
 * @returns {any[]} The copies.
 */
export function copiedLabels(labels, keepTrack = false) {
  return labels.filter((label) => !isPrediction(label)).map((label) => {
    const copy = structuredClone(label);
    delete copy.score;
    delete copy.model;
    delete copy.interpolated;
    if (!keepTrack) delete copy.track;
    return copy;
  });
}

/**
 * What the control says on the image on screen.
 * @param {{item: CopyItem|null, source: CopyItem|null, count: number, loaded: boolean, editable: boolean}} o The image,
 *   the image the copy comes from, how many shapes the image has, whether its labels were read and whether it can change.
 * @returns {{hidden: boolean, reason: string|null}} `hidden` when it is not offered; else the sentence that says why
 *   it is off (null when it works).
 */
export function copyView({ item, source, count, loaded, editable }) {
  if (!item || !editable) return { hidden: true, reason: null };
  if (!loaded) return { hidden: false, reason: t('shapes.copy_loading') };
  if (!source) return { hidden: false, reason: t('shapes.copy_none') };
  return { hidden: false, reason: count > 0 ? t('shapes.copy_has') : null };
}

/**
 * Draws the two buttons: the name, the reason when off, the source in the tooltip.
 * @param {object} s The state of the control.
 */
function paint(s) {
  const item = s.o.item();
  if (s.pending && s.pending.item !== item) settle(s);   // another image: the copy that waited is dropped
  const source = item ? previousSource(s.o.items(), s.o.at()) : null;
  const view = copyView({ item, source, count: s.o.shapes.labels().length, loaded: s.o.loaded(), editable: s.o.shapes.editable() });
  s.element.hidden = view.hidden;
  if (view.hidden) return;
  const label = t('shapes.copy_prev');
  const name = view.reason ?? tn('shapes.copy_prev_hint', source?.labels ?? 0, { name: source?.name ?? '' });
  s.button.setAttribute('aria-disabled', String(view.reason !== null));
  s.button.title = name;
  s.button.setAttribute('aria-label', `${label}. ${name}`);
  s.text.textContent = label;
  s.arrow.hidden = view.reason !== null;
  s.arrow.title = t('shapes.copy_pick_arrow');
  s.arrow.setAttribute('aria-label', `${t('shapes.copy_pick_arrow')}. ${t('shapes.copy_pick_hint', { name: source?.name ?? '' })}`);
}

/**
 * Reads the labels of the source; says when it fails.
 * @param {object} s The state of the control.
 * @returns {Promise<{item: CopyItem, source: CopyItem, labels: any[]}|null>} The image on screen, the source and its
 *   copies, or null when the control is off (its reason said) or the read failed.
 */
async function readSource(s) {
  const item = s.o.item();
  const source = item ? previousSource(s.o.items(), s.o.at()) : null;
  const view = copyView({ item, source, count: s.o.shapes.labels().length, loaded: s.o.loaded(), editable: s.o.shapes.editable() });
  if (view.hidden) return null;
  if (view.reason || !item || !source) { if (view.reason) s.o.warn(view.reason); return null; }
  try {
    const data = await s.o.read(source.id);
    return { item, source, labels: copiedLabels(data.labels ?? [], sameVideo(item, source)) };
  } catch {
    s.o.warn(t('shapes.copy_failed', { name: source.name }));
    return null;
  }
}

/**
 * Puts the copies on the image, not saved yet, selects the first and shows the note with Keep copy.
 * @param {object} s The state of the control.
 * @param {CopyItem} item The image the copy was asked on.
 * @param {CopyItem} source The image it comes from.
 * @param {any[]} labels The copies.
 * @returns {boolean} Whether they were put on the image.
 */
function stage(s, item, source, labels) {
  if (s.o.item() !== item || s.o.shapes.labels().length) return false;   // another image, or the person drew meanwhile
  if (!labels.length) { s.o.warn(t('shapes.copy_none')); return false; }
  s.pending = { item };
  s.o.show(labels, 0);
  const text = tn('shapes.copy_pending', labels.length, { name: source.name });
  const keep = el('button', { type: 'button', class: 'btn small', 'data-act': 'keep-copy', onclick: () => { keepCopy(s); } }, t('shapes.copy_keep'));
  toast(el('span', { class: 'copy-note' }, el('span', null, text), ' ', keep), 'info', 0);
  s.o.announce(text);
  paint(s);
  return true;
}

/**
 * Forgets the copy that waited and takes its note away.
 * @param {object} s The state of the control.
 */
function settle(s) {
  s.pending = null;
  closeToastsWith('[data-act="keep-copy"]');
}

/**
 * Saves the copy that waits on the image on screen (Keep copy, or the image marked): one change, one Undo.
 * @param {object} s The state of the control.
 * @returns {boolean} Whether a copy waited.
 */
function keepCopy(s) {
  if (!s.pending || s.pending.item !== s.o.item()) return false;
  settle(s);
  s.o.shapes.replace(s.o.shapes.labels());
  s.o.announce(t('shapes.copy_kept'));
  return true;
}

/**
 * Takes the copy that waits back (Undo): nothing of it was saved.
 * @param {object} s The state of the control.
 * @returns {boolean} Whether a copy waited.
 */
function dropCopy(s) {
  if (!s.pending || s.pending.item !== s.o.item()) return false;
  settle(s);
  s.o.show([], null);
  s.o.announce(t('shapes.copy_dropped'));
  paint(s);
  return true;
}

/**
 * Copies every label of the person of the previous image (Shift + D, or the button).
 * @param {object} s The state of the control.
 * @returns {Promise<boolean>} Whether something was copied.
 */
async function copyAll(s) {
  const read = await readSource(s);
  return read ? stage(s, read.item, read.source, read.labels) : false;
}

/**
 * The count under the list: "3 of 8 selected".
 * @param {HTMLElement} status The line.
 * @param {HTMLInputElement[]} boxes The ticks.
 */
function paintCount(status, boxes) {
  status.textContent = t('shapes.copy_pick_count', { count: num(boxes.filter((b) => b.checked).length), total: num(boxes.length) });
}

/**
 * The body of "Choose what to copy": the class, one tick per object and the count.
 * @param {any[]} labels The copies offered.
 * @param {string} name The image they come from.
 * @returns {{body: HTMLElement, boxes: HTMLInputElement[], status: HTMLElement}} The body, the ticks and the count.
 */
function pickBody(labels, name) {
  const counts = new Map();
  for (const label of labels) counts.set(label.label, (counts.get(label.label) ?? 0) + 1);
  const select = /** @type {HTMLSelectElement} */ (el('select', { id: 'copy-pick-class' },
    el('option', { value: '' }, `${t('shapes.copy_pick_all')} (${num(labels.length)})`),
    ...[...counts].map(([cls, n]) => el('option', { value: cls, translate: 'no' }, `${cls} (${num(n)})`))));
  const boxes = labels.map(() => /** @type {HTMLInputElement} */ (el('input', { type: 'checkbox', checked: true })));
  const status = el('p', { class: 'muted copy-pick-count', role: 'status' });
  select.addEventListener('change', () => { boxes.forEach((b, i) => { b.checked = !select.value || labels[i].label === select.value; }); paintCount(status, boxes); });
  for (const b of boxes) b.addEventListener('change', () => paintCount(status, boxes));
  const list = el('div', { class: 'copy-pick-list', role: 'group', 'aria-label': t('shapes.copy_pick_objects') },
    ...labels.map((label, i) => el('label', { class: 'check' }, boxes[i], el('span', { translate: 'no' }, `${num(i + 1)}. ${label.label}`))));
  paintCount(status, boxes);
  const body = el('div', { class: 'form' }, el('p', null, t('shapes.copy_pick_intro', { name })),
    el('div', { class: 'field' }, el('label', { for: 'copy-pick-class' }, t('shapes.copy_pick_class')), select), list, status);
  return { body, boxes, status };
}

/**
 * Opens "Choose what to copy" (Shift + S, or the arrow).
 * @param {object} s The state of the control.
 * @returns {Promise<HTMLDialogElement|null>} The dialog, or null when the control is off or the read failed.
 */
async function openPick(s) {
  const read = await readSource(s);
  if (!read) return null;
  if (!read.labels.length) { s.o.warn(t('shapes.copy_none')); return null; }
  const { body, boxes, status } = pickBody(read.labels, read.source.name);
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog copy-pick', 'aria-label': t('shapes.copy_pick_title') }));
  const go = el('button', { type: 'button', class: 'btn primary copy-pick-go', onclick: () => {
    const chosen = read.labels.filter((_, i) => boxes[i].checked);
    if (!chosen.length) { status.textContent = t('shapes.copy_pick_empty'); return; }
    dlg.close();
    stage(s, read.item, read.source, chosen);
  } }, t('shapes.copy_pick_go'));
  dlg.append(el('div', { class: 'dialog-body' }, el('h2', null, t('shapes.copy_pick_title')), body, el('div', { class: 'form-actions' }, dialogCancelButton(), go)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  openModal(dlg);
  return dlg;
}

/**
 * Makes "Copy previous" and its arrow.
 * @param {object} o What it works with.
 * @param {() => CopyItem[]} o.items The queue.
 * @param {() => number} o.at The place of the image on screen.
 * @param {() => CopyItem|null} o.item The image on screen.
 * @param {() => boolean} o.loaded Whether the labels of the image on screen were read.
 * @param {(imageId: string) => Promise<{labels: any[]}>} o.read Reads the labels of an image.
 * @param {{labels: () => any[], editable: () => boolean, replace: (labels: any[]) => boolean}} o.shapes The editor of the shapes.
 * @param {(labels: any[], selected: number|null) => void} o.show Shows labels on the image on screen without saving them.
 * @param {(text: string) => void} o.warn Says why nothing was copied.
 * @param {(text: string) => void} o.announce Says what was copied.
 * @returns {{element: HTMLElement, refresh: () => void, copy: () => Promise<boolean>, pick: () => Promise<HTMLDialogElement|null>,
 *   keep: () => boolean, drop: () => boolean, edited: () => void, waiting: () => boolean, bindings: object[]}} The group of the
 *   bar, what draws it again, the commands (keep saves the copy that waits, drop takes it back, edited tells an edit saved
 *   it), whether a copy waits on the image on screen, and their keys.
 */
export function createShapeCopy(o) {
  const s = /** @type {any} */ ({ o, pending: null });
  s.text = el('span', { class: 'annot-copy-prev-text' });
  s.button = el('button', { type: 'button', class: 'btn small annot-copy-prev', 'aria-keyshortcuts': 'Shift+D', 'aria-disabled': 'true', onclick: () => { void copyAll(s); } }, icon('copy', 16), s.text);
  s.arrow = el('button', { type: 'button', class: 'btn small annot-copy-pick', 'aria-keyshortcuts': 'Shift+S', hidden: true, onclick: () => { void openPick(s); } }, icon('down', 14));
  s.element = el('span', { class: 'annot-copy-group', hidden: true }, s.button, s.arrow);
  paint(s);
  return {
    element: s.element,
    refresh: () => paint(s),
    copy: () => copyAll(s),
    pick: () => openPick(s),
    keep: () => keepCopy(s),
    drop: () => dropCopy(s),
    edited: () => { if (s.pending) settle(s); },
    waiting: () => Boolean(s.pending && s.pending.item === s.o.item()),
    bindings: [
      { id: 'shapes.copy_prev', codes: ['KeyD'], shift: true, label: 'Shift + D', description: () => t('shapes.key_copy_prev'), handler: () => { void copyAll(s); } },
      { id: 'shapes.copy_pick', codes: ['KeyS'], shift: true, label: 'Shift + S', description: () => t('shapes.key_copy_pick'), handler: () => { void openPick(s); } },
    ],
  };
}
