// @ts-check
/* "Check labels" (Conferir rótulos, #4077), as in Continuous Learning (components/label/label-check.js): a second look
 * over the annotated images whose labels nobody checked yet, in every type of the annotator. The button at the end of
 * the status chips says how many wait ("Check labels (80)"); pressed, the queue keeps those images (the filter `check`,
 * all of them or one class) and a bar above the work area says how far the walk got ("12 of 80 checked"), with
 * Confirm (C), Stop checking and a "?" on the keys. C checks the labels on screen, the image leaves the walk and the
 * next one opens; "Checked: Rose." offers Undo, and Ctrl+Z takes the check back in its turn among the changes of the
 * labels, as in Continuous Learning. Changing a label takes its check off (the server keeps the revision that was
 * checked); it never checks the image by itself. A check never changes what a model learns or measures. */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { createPopover } from '../../shell/popover.js';
import { closeToast, closeToastsWith, toast, toastError } from '../../shell/toast.js';
import { waitsCheck } from './annotator_queue.js';

/** How long the message of a check offers Undo (ms), as the answers of the review. */
export const UNDO_MS = 6000;

/**
 * Whether Undo of the annotator has something to take back: a change of the labels, a check of them, or a change of
 * many frames (#4496).
 * @param {any} a The state of the annotator (its session, its walk of Check labels and its steps of many frames).
 * @returns {boolean} True when it has.
 */
export const undoable = (a) => a.session.canUndo() || Boolean(a.check?.canUndo()) || Boolean(a.bulk?.canUndo());

/** The value of the choice "every annotated image" in the select of the bar. */
const ALL = 'all';

/** How long a check waits for the change on screen to be saved, at most (ms), and how often it looks. */
const SETTLE_MS = 5000;
const SETTLE_STEP_MS = 100;

/**
 * What the screen gives the walk.
 * @typedef {object} CheckScreen
 * @property {number} projectId The project.
 * @property {string[]} classes The classes of the project (one choice each).
 * @property {boolean} shapes True for a project of shapes (the texts say "boxes and shapes", not "class").
 * @property {() => any[]} items The queue read so far.
 * @property {() => any|null} current The image on screen.
 * @property {() => string} filter The filter of the queue now.
 * @property {() => string|null} queueClass The class of the filter of the queue.
 * @property {() => number[]} rows The places the filter keeps.
 * @property {(filter: string, cls: string|null) => void} setFilter Shows a filter of the queue.
 * @property {() => void} restart Takes the images of the filter again (a checked image leaves it).
 * @property {(at: number) => void} go Opens the image at a place of the queue.
 * @property {(note: string) => void} end Says that the list ended, with this note first.
 * @property {() => void} redraw Draws the queue again.
 * @property {() => boolean} unsaved Whether a change is still on its way to the server.
 * @property {() => void} [flush] Sends the change being made.
 * @property {() => number} [depth] How many changes of the labels Undo can take back now (a check keeps its turn).
 * @property {() => void} [undoable] Told when a check can or can no longer be undone (the Undo button follows).
 */

/**
 * Makes the button and the bar of Check labels.
 * @param {CheckScreen} o What the screen gives.
 * @returns {{button: HTMLElement, element: HTMLElement, paint: () => void, confirm: () => Promise<void>,
 *   bindings: import('../../shell/hotkeys.js').Binding[], waiting: () => number, canUndo: () => boolean,
 *   undoLast: () => boolean}} The button (at the end of the chips), the bar (above the work area), the redraw (after
 *   each change of the queue), Confirm, the key C, the count, and Ctrl+Z: whether the last change is a check and the
 *   undo of it (true when it took it back).
 */
export function createCheck(o) {
  const c = /** @type {any} */ ({ o, done: 0, saving: false, past: [] });
  c.openText = el('span');
  c.button = el('button', { type: 'button', class: 'btn small annot-check-open', 'aria-pressed': 'false', onclick: () => toggle(c) }, icon('check', 16), c.openText);
  c.title = el('h2', { class: 'annot-check-title', id: 'annot-check-title' });
  c.whichLabel = el('label', { class: 'annot-check-which-label', for: 'annot-check-which' });
  c.which = el('select', { class: 'input small annot-check-which', id: 'annot-check-which', onchange: () => enter(c, c.which.value) });
  c.progress = el('p', { class: 'annot-check-progress num', role: 'status' });
  c.fill = el('span', { class: 'annot-check-fill' });
  c.confirmText = el('span');
  c.confirm = el('button', { type: 'button', class: 'btn primary small annot-check-confirm', 'aria-keyshortcuts': 'C', onclick: () => confirm(c) }, icon('check', 16), c.confirmText);
  c.stopText = el('span');
  c.stop = el('button', { type: 'button', class: 'btn ghost small annot-check-stop', onclick: () => leave(c) }, icon('close', 16), c.stopText);
  c.help = el('button', { type: 'button', class: 'icon-btn small annot-check-help', 'aria-controls': 'annot-check-hint' }, icon('help', 16));
  c.hint = el('p', { class: 'menu annot-check-hint', id: 'annot-check-hint', hidden: true });
  const more = el('span', { class: 'menu-wrap annot-check-more' }, c.help, c.hint);
  createPopover({ wrapper: more, button: c.help, panel: c.hint });
  c.element = el('section', { class: 'annot-check', 'aria-labelledby': 'annot-check-title', hidden: true },
    c.title, el('div', { class: 'annot-check-pick' }, c.whichLabel, c.which),
    el('div', { class: 'annot-check-count' }, c.progress, el('span', { class: 'annot-check-bar', 'aria-hidden': 'true' }, c.fill)),
    el('div', { class: 'annot-check-actions' }, c.confirm, c.stop, more));
  const binding = { id: 'annotator.check_confirm', codes: ['KeyC'], label: 'C', when: () => o.filter() === 'check', description: () => t(o.shapes ? 'annotator.check_key_shapes' : 'annotator.check_key_class'), handler: () => { void confirm(c); } };
  return { button: c.button, element: c.element, paint: () => paint(c), confirm: () => confirm(c), bindings: [binding], waiting: () => waiting(c), canUndo: () => lastCheck(c) !== null, undoLast: () => undoLast(c) };
}

/**
 * How many images of the queue wait for a check.
 * @param {any} c The state of the walk.
 * @returns {number} The count.
 */
const waiting = (c) => c.o.items().filter(waitsCheck).length;

/**
 * Whether the screen walks the labels to check.
 * @param {any} c The state of the walk.
 * @returns {boolean} True while the filter of the queue is `check`.
 */
const on = (c) => c.o.filter() === 'check';

/**
 * Draws the button and the bar from the queue: the texts, the choices, the progress and which buttons work.
 * @param {any} c The state of the walk.
 */
function paint(c) {
  const now = on(c);
  const count = waiting(c);
  c.openText.textContent = count > 0 ? t('annotator.check_open_count', { number: num(count) }) : t('annotator.check_open');
  c.button.title = `${t('annotator.check_open_help')}${count > 0 ? ` ${t('annotator.check_open_count_help', { number: num(count) })}` : ''}`;
  c.button.setAttribute('aria-pressed', String(now));
  c.button.hidden = !now && count === 0;   // nothing waits for a check: the walk would be empty
  c.element.hidden = !now;
  if (!now) return;
  c.title.textContent = t('annotator.check_title');
  c.whichLabel.textContent = t('annotator.check_which');
  paintWhich(c);
  c.confirmText.textContent = t('annotator.check_confirm');
  c.confirm.title = t('annotator.check_confirm_key');
  c.stopText.textContent = t('annotator.check_leave');
  c.help.setAttribute('aria-label', t('annotator.check_help'));
  c.help.title = t('annotator.check_help');
  c.hint.textContent = t(c.o.shapes ? 'annotator.check_hint_shapes' : 'annotator.check_hint_class');
  const left = c.o.rows().length;
  const all = c.done + left;
  c.progress.parentElement.hidden = all === 0;
  c.progress.textContent = t('annotator.check_progress', { done: num(c.done), total: num(all) });
  c.fill.style.width = `${all ? Math.round((c.done * 100) / all) : 0}%`;
  const item = c.o.current();
  c.confirm.disabled = !item || !waitsCheck(item) || c.saving;
}

/**
 * Writes the choices of the images to walk: every annotated image, then one class each.
 * @param {any} c The state of the walk.
 */
function paintWhich(c) {
  const cls = c.o.queueClass();
  fill(c.which, el('option', { value: ALL }, t('annotator.check_which_all')),
    ...c.o.classes.map((name) => el('option', { value: `class:${name}` }, t('annotator.check_which_class', { name }))));
  c.which.value = cls ? `class:${cls}` : ALL;
}

/**
 * The button at the end of the chips: starts or leaves the walk.
 * @param {any} c The state of the walk.
 */
function toggle(c) {
  if (on(c)) leave(c);
  else enter(c, ALL);
}

/**
 * Walks the labels to check of a choice from the start: the counter starts at 0.
 * @param {any} c The state of the walk.
 * @param {string} which `all` or `class:<name>`.
 */
function enter(c, which) {
  const cls = which.startsWith('class:') ? which.slice(6) : null;
  c.done = 0;
  if (!on(c) || cls !== c.o.queueClass()) c.o.setFilter('check', cls);
  paint(c);
}

/**
 * Leaves the walk for the annotated images (the class chosen stays), at the image on screen.
 * @param {any} c The state of the walk.
 */
function leave(c) {
  closeToastsWith('[data-act="undo-check"]');
  c.o.setFilter('done', c.o.queueClass());
  paint(c);
}

/**
 * Waits until the change on screen is saved, so the check is of the labels as they are (at most a few seconds).
 * @param {CheckScreen} o What the screen gives.
 * @returns {Promise<void>} Resolves once nothing waits to be saved, or after the wait.
 */
async function settle(o) {
  o.flush?.();
  for (let waited = 0; o.unsaved() && waited < SETTLE_MS; waited += SETTLE_STEP_MS) await new Promise((done) => { setTimeout(done, SETTLE_STEP_MS); });
}

/**
 * Takes the images of the walk again (a checked one leaves it, an undone one comes back) and opens one: the image
 * asked, else the one now at the place given, else the one before; with none left it says the walk ended.
 * @param {any} c The state of the walk.
 * @param {number} place The place in the walk to open.
 * @param {any} [item] The image to open when the walk holds it.
 */
function reopen(c, place, item) {
  c.o.restart();
  const left = c.o.rows();
  const at = item ? c.o.items().indexOf(item) : -1;
  if (at >= 0 && left.includes(at)) c.o.go(at);
  else if (left.length) c.o.go(left[Math.min(Math.max(place, 0), left.length - 1)]);
  else {
    c.o.redraw();
    c.o.end(c.done ? tn('annotator.check_end', c.done, { number: num(c.done) }) : t('annotator.check_empty'));
  }
  paint(c);
}

/**
 * Confirm (C): the labels of the image on screen are checked, it leaves the walk, the next one opens and the message
 * offers Undo. A change still on its way to the server is saved first.
 * @param {any} c The state of the walk.
 * @returns {Promise<void>} Resolves when the server answered.
 */
async function confirm(c) {
  const item = c.o.current();
  if (!on(c) || !item || !waitsCheck(item) || c.saving) return;
  c.saving = true;
  paint(c);
  try {
    await settle(c.o);
    const answer = await api('POST', `/projects/${c.o.projectId}/checked/add`, { json: { ids: [item.id] } });
    item.checked_at = answer.checked?.[item.id] ?? new Date().toISOString();
  } catch (err) {
    toastError(err);
    return;
  } finally {
    c.saving = false;
  }
  c.done += 1;
  const place = c.o.rows().indexOf(c.o.items().indexOf(item));
  c.past.push({ item, place, depth: c.o.depth?.() ?? 0 });
  reopen(c, place);
  sayChecked(c, item, place);
  c.o.undoable?.();
}

/**
 * The check Ctrl+Z takes back now: the last one, when no change of the labels came after it.
 * @param {any} c The state of the walk.
 * @returns {{item: any, place: number, depth: number}|null} The check, or null when Undo goes to the labels.
 */
function lastCheck(c) {
  while (c.past.length && c.past.at(-1).depth > (c.o.depth?.() ?? 0)) c.past.pop();   // the changes it came after were undone
  const last = c.past.at(-1);
  return last && last.depth === (c.o.depth?.() ?? 0) ? last : null;
}

/**
 * Ctrl+Z: the last check is taken back when it is the last change, with its message closed.
 * @param {any} c The state of the walk.
 * @returns {boolean} Whether a check was taken back (else Undo goes to the labels).
 */
function undoLast(c) {
  const last = lastCheck(c);
  if (!last) return false;
  closeToastsWith('[data-act="undo-check"]');
  void undo(c, last.item, last.place);
  return true;
}

/**
 * Shows "Checked: Rose." (or the image name for shapes) with Undo.
 * @param {any} c The state of the walk.
 * @param {any} item The image checked.
 * @param {number} place Its place in the walk.
 */
function sayChecked(c, item, place) {
  closeToastsWith('[data-act="undo-check"]');
  const name = c.o.shapes ? item.name : (item.classes ?? []).join(', ') || item.name;
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'undo-check', onclick: () => { closeToast(button); void undo(c, item, place); } }, t('annotator.undo'));
  toast(el('span', { class: 'toast-undo' }, t('annotator.check_checked', { name }), ' ', button), 'success', UNDO_MS);
}

/**
 * Takes a check back: the labels are not checked any more, the image is back in the walk and opens.
 * @param {any} c The state of the walk.
 * @param {any} item The image.
 * @param {number} place Its place in the walk when it was checked.
 * @returns {Promise<void>} Resolves when the server answered.
 */
async function undo(c, item, place) {
  c.past = c.past.filter((/** @type {any} */ check) => check.item !== item);
  c.o.undoable?.();
  try {
    await api('POST', `/projects/${c.o.projectId}/checked/remove`, { json: { ids: [item.id] } });
  } catch (err) {
    toastError(err);
    return;
  }
  item.checked_at = null;
  c.done = Math.max(0, c.done - 1);
  if (on(c)) reopen(c, place, item);
  else c.o.redraw();
  toast(t('annotator.check_undone', { name: item.name }), 'success');
}
