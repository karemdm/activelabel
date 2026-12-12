// @ts-check
/* Editing the outline of a drawn group (#1290), over the similarity map: its corners are handles. A handle is dragged,
 * or moved with the arrow keys when it has the focus (Tab goes from one to the next; Shift: a bigger step); a press on
 * the middle of a side adds a corner there; Delete removes the focused corner (3 stay at least); Ctrl+Z takes the last
 * change back; Enter saves and Esc cancels. The bar says how many images the group has now and will have. The state
 * is the one of the drawing tool (map_draw.js), which hands the events of its overlay to this file. */
import { MIN_POINTS, onView, pathOf, pointerOn, svg } from './map_outline.js';
import { el, fill } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';
import { confirmDialog } from '../shell/dialogs.js';
import { toastError } from '../shell/toast.js';

const STEP = 0.01;       // an arrow key moves a corner this much (Shift: BIG_STEP)
const BIG_STEP = 0.05;
const HISTORY = 50;      // changes Ctrl+Z can take back
const ASK_PAST = 0.2;    // a group drawn again whose count changes by more than this share asks first

/** A point kept inside the map. */
const clamp = (p) => [Math.min(1, Math.max(0, p[0])), Math.min(1, Math.max(0, p[1]))];

/**
 * Starts editing the outline of a group.
 * @param {*} dw The state of the drawing tool.
 * @param {import('./cluster_scope.js').DrawnInfo} group The group (with its outline on this map).
 */
export function startEdit(dw, group) {
  dw.group = group;
  dw.pts = (group.polygon || []).map((p) => [p[0], p[1]]);
  dw.history = [];
  dw.drag = -1;
  dw.api.enter('edit', t('groups.editing', { name: group.name }));
  dw.api.changed();
  editStatus(dw);
}

/** Keeps the outline as it is, for Ctrl+Z. */
function remember(dw) {
  dw.history.push(dw.pts.map((p) => [p[0], p[1]]));
  if (dw.history.length > HISTORY) dw.history.shift();
}

/** The outline changed: the images inside are worked out again and the bar says so. */
function changed(dw, focus = -1) {
  dw.api.changed();
  editStatus(dw);
  if (focus >= 0) focusHandle(dw, focus);
}

/** The corner of a handle (-1 for anything else). */
function handleOf(dw, node) {
  return node && node.getAttribute && dw.layer.contains(node) && node.getAttribute('data-i') != null ? Number(node.getAttribute('data-i')) : -1;
}

function focusHandle(dw, i) {
  const handle = dw.layer.querySelector(`[data-i="${i}"]`);
  if (handle) handle.focus();
}

/**
 * A press on a handle starts dragging it; on the middle of a side it adds a corner there and drags it.
 * @param {*} dw The state of the drawing tool.
 * @param {PointerEvent} e The event.
 */
export function editDown(dw, e) {
  const target = /** @type {Element} */ (e.target);
  const mid = target.getAttribute && target.getAttribute('data-mid');
  const corner = handleOf(dw, target);
  if (corner < 0 && mid == null) return;
  e.preventDefault();
  remember(dw);
  if (corner >= 0) dw.drag = corner;
  else {
    dw.drag = Number(mid) + 1;
    dw.pts.splice(dw.drag, 0, clamp(pointerOn(dw.overlay, e)));
  }
  if (dw.overlay.setPointerCapture && e.pointerId != null) dw.overlay.setPointerCapture(e.pointerId);
  dw.api.paint();
}

/**
 * Moves the corner dragged.
 * @param {*} dw The state of the drawing tool.
 * @param {PointerEvent} e The event.
 */
export function editMove(dw, e) {
  if (dw.drag < 0) return;
  dw.pts[dw.drag] = clamp(pointerOn(dw.overlay, e));
  dw.api.paint();
}

/**
 * Drops the corner dragged: the images inside are worked out again.
 * @param {*} dw The state of the drawing tool.
 */
export function editUp(dw) {
  if (dw.drag < 0) return;
  const corner = dw.drag;
  dw.drag = -1;
  changed(dw, corner);
}

/**
 * The keys of the editing (see the top of this file).
 * @param {*} dw The state of the drawing tool.
 * @param {KeyboardEvent} e The event.
 */
export function editKey(dw, e) {
  const corner = handleOf(dw, document.activeElement);
  const step = e.shiftKey ? BIG_STEP : STEP;
  const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
  if (e.key in moves && corner >= 0) {
    remember(dw);
    dw.pts[corner] = clamp([dw.pts[corner][0] + moves[e.key][0], dw.pts[corner][1] + moves[e.key][1]]);
    changed(dw, corner);
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && corner >= 0) removeCorner(dw, corner);
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') undo(dw);
  else if (e.key === 'Enter') saveOutline(dw);
  else if (e.key === 'Escape') dw.api.cancel();
  else return;
  e.preventDefault();
}

function removeCorner(dw, corner) {
  if (dw.pts.length <= MIN_POINTS) { say(dw, t('groups.outline_min')); return; }
  remember(dw);
  dw.pts.splice(corner, 1);
  changed(dw, Math.min(corner, dw.pts.length - 1));
}

function undo(dw) {
  if (!dw.history.length) return;
  dw.pts = dw.history.pop();
  changed(dw);
}

/**
 * Saves the outline as the one of the group (it needs an image inside); the drawing tool then ends and the group is
 * read again. A group drawn again asks first when its count changes by more than ASK_PAST.
 * @param {*} dw The state of the drawing tool.
 * @param {boolean} [ask] Whether a big change of the count asks first.
 */
export async function saveOutline(dw, ask = false) {
  if (!dw.inside.length) { say(dw, t('error.group_outline_empty')); return; }
  const group = dw.group;
  const n = dw.inside.length;
  if (ask && Math.abs(n - group.size) > ASK_PAST * group.size && !(await confirmDialog({
    title: t('groups.redraw_title', { name: group.name }), text: tn('groups.edit_count', n, { before: num(group.size) }),
    confirmLabel: t('groups.save_outline'), danger: false,
  }))) return;
  try {
    await dw.o.onSaveOutline(group, dw.pts);
  } catch (err) {
    toastError(err);
    return;
  }
  dw.api.cancel('', false);
  dw.o.onChanged(group.id);
}

/** Says a refusal in the counter of the bar (read out by screen readers). */
function say(dw, text) {
  const count = dw.status.querySelector('.sim-mode-count');
  if (count) count.textContent = text;
}

/** The bar while an outline is edited: its group, the images before and after, the keys and the buttons. */
function editStatus(dw) {
  const text = tn('groups.edit_count', dw.inside.length, { before: num(dw.group.size) });
  const count = dw.status.querySelector('.sim-mode-count');
  if (count && dw.status.querySelector('.sim-save-outline')) {   // the buttons stay, so the focus stays on them
    count.textContent = text;
    /** @type {HTMLButtonElement} */ (dw.status.querySelector('.sim-undo')).disabled = !dw.history.length;
    /** @type {HTMLButtonElement} */ (dw.status.querySelector('.sim-save-outline')).disabled = !dw.inside.length;
    return;
  }
  fill(dw.status,
    el('strong', null, t('groups.editing', { name: dw.group.name })),
    el('span', { class: 'sim-mode-count', role: 'status', 'aria-live': 'polite' }, text),
    el('p', { class: 'hint', id: 'sim-draw-keys' }, t('groups.edit_keys')),
    el('button', { type: 'button', class: 'btn sim-undo', disabled: !dw.history.length, onclick: () => undo(dw) }, t('groups.undo_change')),
    el('button', { type: 'button', class: 'btn primary sim-save-outline', disabled: !dw.inside.length, onclick: () => saveOutline(dw) }, t('groups.save_outline')),
    el('button', { type: 'button', class: 'btn', onclick: () => dw.api.cancel() }, t('common.cancel')));
}

/**
 * Draws the outline being edited: the outline, a dot in the middle of each side (a press adds a corner) and a
 * handle on each corner, which takes the focus. The handle that had the focus keeps it.
 * @param {*} dw The state of the drawing tool.
 */
export function paintEdit(dw) {
  const focused = handleOf(dw, document.activeElement);
  const n = dw.pts.length;
  const at = (p) => onView(p).map((v) => v.toFixed(1));
  fill(dw.layer,
    svg('polygon', { points: pathOf(dw.pts) }),
    ...dw.pts.map((p, i) => {
      const q = dw.pts[(i + 1) % n];
      const [cx, cy] = at([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]);
      return svg('circle', { cx, cy, r: 4, class: 'is-mid', 'data-mid': i });
    }),
    ...dw.pts.map((p, i) => {
      const [cx, cy] = at(p);
      return svg('circle', { cx, cy, r: 7, class: 'is-handle', 'data-i': i, tabindex: '0', role: 'button', 'aria-label': t('groups.corner', { n: num(i + 1), total: num(n) }) });
    }));
  if (focused >= 0) focusHandle(dw, Math.min(focused, n - 1));
}
