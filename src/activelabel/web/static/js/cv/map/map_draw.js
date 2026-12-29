// @ts-check
/* The Lasso of the similarity map (#1290, #1406): a free line drawn by dragging over the map, closed when the mouse is
 * let go (#3482), or a polygon marked point by point (a click, or the arrow keys and Space), closed on its first
 * point, with a double click or Enter; the images inside it (even-odd rule, as
 * the server counts them) stand out while it grows and become the selection. "Save as group" then asks for a name and a
 * color; the Lasso is the one way to draw a group (#1739). The same SVG laid over the canvas shows the outlines of
 * the groups (map_outline.js) and edits one (map_edit.js). */
import { GROUP_COLOURS, groupColour } from './map_canvas.js';
import { MIN_POINTS, VIEW, groupOutlines, idsInside, onView, pathOf, pointerOn, viewOfTool } from './map_outline.js';
import { MIN_BOX_PX, boxPolygon, idsInBox, keysHint, toolOfKey, toolSwitch } from './map_select.js';
import { editDown, editKey, editMove, editUp, paintEdit, say, startEdit } from './map_edit.js';
import { el, fill, svgEl } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { returnFocus } from '../../shell/dialogs.js';
import { nameLimitNote } from '../../shell/name_limit.js';
import { toast, toastError } from '../../shell/toast.js';

export const NAME_MAX = 100;     // characters of a name, as every other name of the app
const CLOSE_PX = 10;             // a click this close to the first point closes the outline (CSS pixels)
const STEP = 0.01;               // an arrow key moves the aim this much (Shift: BIG_STEP)
const BIG_STEP = 0.05;
const DRAG_PX = 4;               // a press that moves this far is a free line, not a click (CSS pixels)
const SAMPLE_PX = 6;             // the free line takes a point each time the pointer moved this far

/** @typedef {import('./cluster_scope.js').DrawnInfo} DrawnGroup */

/**
 * The name offered for a new group: "Group N", N the first number from the count of groups + 1 not taken.
 * @param {{name: string}[]} groups The groups of the project.
 * @returns {string} The name.
 */
export function suggestedName(groups) {
  const taken = new Set(groups.map((g) => g.name.toLocaleLowerCase()));
  for (let n = groups.length + 1; ; n += 1) {
    const name = t('groups.suggest', { n: String(n) });
    if (!taken.has(name.toLocaleLowerCase())) return name;
  }
}

/**
 * The color offered for a new group: the first one no group uses (they all in use: round again).
 * @param {{color_index: number}[]} groups The groups of the project.
 * @returns {number} The color, 0 to 7.
 */
export function freeColour(groups) {
  const used = new Set(groups.map((g) => g.color_index));
  for (let c = 0; c < GROUP_COLOURS; c += 1) if (!used.has(c)) return c;
  return groups.length % GROUP_COLOURS;
}

/**
 * What is wrong with a name, as the server would refuse it.
 * @param {string} name The name typed.
 * @param {{id: string, name: string}[]} groups The groups of the project.
 * @param {string} [id] The group renamed (empty for a new one).
 * @returns {string} The problem in words, or '' when the name is fine.
 */
export function nameProblem(name, groups, id = '') {
  const clean = name.trim();
  if (!clean) return t('error.group_name_empty');
  if (clean.length > NAME_MAX) return t('error.group_name_long', { max: num(NAME_MAX) });
  const folded = clean.toLocaleLowerCase();
  if (groups.some((g) => g.id !== id && g.name.toLocaleLowerCase() === folded)) return t('error.group_name_taken');
  return '';
}

/**
 * The drawing of a group over the map, the drawing again of the outline of a group and the editing of it.
 * @param {{points: () => *, groups: () => DrawnGroup[], limit: () => number,
 *   onDraft: () => void, onSave: (body: {name: string, color_index: number, polygon: number[][], ids: string[]}) => Promise<*>,
 *   onSaveOutline: (group: DrawnGroup, polygon: number[][]) => Promise<*>, onChanged: (id: string) => void,
 *   onMode: (on: boolean) => void, onSelect: (ids: string[], polygon: number[][]) => void,
 *   view?: () => import('./map_view.js').MapView, onPan?: (on: boolean) => void}} o The points of the map, its groups and the most a project has, what draws the
 *   map again (the images inside the outline changed), what saves a new group and a new outline of a group (both
 *   reject with the error of the server), what follows a group changed, what happens when a drawing or an
 *   editing starts or ends, what takes the images picked with the Box or the Lasso (#1406), the zoom and the pan of
 *   the map and what follows the Pan tool being picked or left (#2251).
 * @returns {{bar: HTMLElement, overlay: SVGSVGElement, edit: (group: DrawnGroup) => void,
 *   cancel: (why?: string) => void, active: () => boolean,
 *   allow: (on: boolean, reason?: string) => void, draft: () => Set<string>|null,
 *   tool: (tool: string) => void, tools: HTMLElement, panning: () => boolean, repaint: () => void, toolKey: (e: KeyboardEvent) => boolean, saveAs: (polygon: number[][], ids: string[]) => void,
 *   outline: (groups: DrawnGroup[], pickedId: string) => void}} The bar of the mode (its buttons), the SVG to lay over
 *   the canvas, how to edit the outline of a group and cancel any mode, whether one
 *   is on, whether one may start (not while the map is computed; `reason` is the id of the text that says why not), the images inside the outline being drawn, the
 *   images of the group drawn again (its guide), how to show the outlines of the groups, the segmented control of the
 *   tools (put on the bar of the map) and whether the Pan tool is on.
 */
export function drawTool(o) {
  const dw = { o, mode: '', pan: false, pts: /** @type {number[][]} */ ([]), aim: [0.5, 0.5], inside: /** @type {string[]} */ ([]), insideSet: null, allowed: true, reason: '', from: null, group: null };
  dw.api = { enter: (mode, label) => enter(dw, mode, label), cancel: (why, refocus) => cancel(dw, why, refocus), changed: () => { setInside(dw); paint(dw); }, paint: () => paint(dw) };
  dw.outlines = svgEl('g');
  dw.layer = svgEl('g', { class: 'sim-draft' });
  dw.overlay = /** @type {SVGSVGElement} */ (/** @type {unknown} */ (svgEl('svg', { class: 'sim-overlay', viewBox: `0 0 ${VIEW} ${VIEW}`, 'aria-hidden': 'true' }, dw.outlines, dw.layer)));
  dw.overlay.addEventListener('pointerdown', (e) => {
    if (dw.mode === 'edit') editDown(dw, e); else if (dw.mode === 'box') boxDown(dw, e); else if (dw.mode === 'draw') lassoDown(dw, e);
  });
  dw.overlay.addEventListener('pointermove', (e) => {
    if (dw.mode === 'draw') lassoMove(dw, e); else if (dw.mode === 'edit') editMove(dw, e); else if (dw.mode === 'box') boxMove(dw, e);
  });
  dw.overlay.addEventListener('pointerup', (e) => { if (dw.mode === 'edit') editUp(dw); else if (dw.mode === 'box') boxUp(dw, e); else if (dw.mode === 'draw') lassoUp(dw); });
  dw.overlay.addEventListener('pointercancel', () => {
    if (dw.mode === 'edit') editUp(dw); else if (dw.mode === 'box') { dw.boxA = null; dw.boxB = null; paint(dw); } else dw.press = null;
  });
  dw.overlay.addEventListener('click', (e) => onClick(dw, e));
  dw.overlay.addEventListener('dblclick', (e) => { e.preventDefault(); if (dw.mode === 'draw') finish(dw); });
  dw.overlay.addEventListener('keydown', (e) => {
    if (toolKey(dw, e)) return;
    if (dw.mode === 'edit') editKey(dw, e); else onKey(dw, e);
  });
  dw.tools = toolSwitch((tool) => pickTool(dw, tool));
  dw.status = el('div', { class: 'sim-mode-status' });
  const escape = (e) => { if (e.key === 'Escape' && dw.mode) { e.preventDefault(); cancel(dw); } };
  dw.tools.node.addEventListener('keydown', escape);
  dw.bar = el('div', { class: 'sim-mode', onkeydown: escape }, dw.status);
  return {
    bar: dw.bar, overlay: dw.overlay, cancel: (why) => cancel(dw, why), active: () => !!dw.mode,
    edit: (group) => { if (!dw.mode && dw.allowed) startEdit(dw, group); },
    allow: (on, reason = '') => { dw.allowed = on; dw.tools.disable(!on && !dw.mode); dw.reason = reason; describe(dw); },
    tool: (tool) => pickTool(dw, tool), tools: dw.tools.node, panning: () => dw.pan && !dw.mode, repaint: () => paint(dw), toolKey: (e) => toolKey(dw, e), saveAs: (polygon, ids) => saveAs(dw, polygon, ids),
    draft: () => (dw.mode ? dw.insideSet : null),
    outline: (groups, pickedId) => fill(dw.outlines, groupOutlines(groups.filter((g) => !dw.mode || g.id !== dw.group?.id), dw.mode ? '' : pickedId, viewOfTool(dw))),
  };
}

/** The tools that start a drawing name the text that says why they are off, while they are. */
function describe(dw) {
  if (dw.reason && !dw.allowed) dw.tools.node.setAttribute('aria-describedby', dw.reason); else dw.tools.node.removeAttribute('aria-describedby');
}

/** What picking a tool does: Select ends any tool, Box and Lasso start theirs (one selection, then Select again),
 *  Pan makes a drag on the map move it (#2251) until another tool is picked. */
function pickTool(dw, tool) {
  if (dw.mode && dw.mode !== 'draw' && dw.mode !== 'box') return;
  if (dw.mode) cancel(dw, '', tool === 'move' || tool === 'pan');
  dw.pan = tool === 'pan';
  dw.tools.press(dw.pan ? 'pan' : 'move');
  dw.o.onPan?.(dw.pan);
  if (tool === 'box') startBox(dw);
  else if (tool === 'lasso') start(dw);
}

/** V, B, L and H pick the tools (not with a modifier key, not while a name is typed or an outline edited). Returns
 *  whether the key was one. */
function toolKey(dw, e) {
  const tool = e.ctrlKey || e.metaKey || e.altKey || dw.mode === 'name' || dw.mode === 'edit' ? null : toolOfKey(e.key);
  if (!tool) return false;
  e.preventDefault();
  pickTool(dw, tool);
  return true;
}

/** Starts the Box: a drag over the map picks the images inside it. */
function startBox(dw) {
  if (dw.mode || !dw.allowed) return;
  dw.boxA = null;
  dw.boxB = null;
  dw.group = null;
  enter(dw, 'box', t('sel.box_label'));
  dw.tools.press('box');
  fill(dw.status, el('span', { class: 'sim-mode-count', title: t('sel.box_hint') }, t('sel.box_hint')));
  paint(dw);
}

/**
 * Starts the box of the box tool on the pointer going down.
 * @param {any} dw The state of the drawing tool.
 * @param {PointerEvent} e The event.
 */
function boxDown(dw, e) {
  if (e.button) return;
  dw.boxA = pointerOn(dw.overlay, e, viewOfTool(dw));
  dw.boxB = dw.boxA;
  dw.overlay.setPointerCapture?.(e.pointerId);
  paint(dw);
}

/**
 * Moves the far corner of the box with the pointer.
 * @param {any} dw The state of the drawing tool.
 * @param {PointerEvent} e The event.
 */
function boxMove(dw, e) {
  if (!dw.boxA) return;
  dw.boxB = pointerOn(dw.overlay, e, viewOfTool(dw));
  paint(dw);
}

/** Lets go of the box: a drag picks the images inside it and the tool ends; a click only is no selection. */
function boxUp(dw, e) {
  if (!dw.boxA) return;
  const b = pointerOn(dw.overlay, e, viewOfTool(dw));
  const width = (dw.overlay.getBoundingClientRect().width || VIEW) * viewOfTool(dw).zoom;   // map units to pixels, zoomed
  const moved = Math.hypot(b[0] - dw.boxA[0], b[1] - dw.boxA[1]) * width;
  const box = boxPolygon(dw.boxA, b);
  dw.boxA = null;
  dw.boxB = null;
  if (moved < MIN_BOX_PX) { paint(dw); return; }
  cancel(dw);
  dw.o.onSelect(idsInBox(dw.o.points(), box), box);
}

/**
 * The pointer goes down with the Lasso: a drag from here draws a free line (a click only marks a point).
 * @param {any} dw The state of the drawing tool.
 * @param {PointerEvent} e The event.
 */
function lassoDown(dw, e) {
  dw.dragged = false;
  if (e.button) return;
  dw.press = { x: e.clientX, y: e.clientY, last: [e.clientX, e.clientY], free: false };
  dw.overlay.setPointerCapture?.(e.pointerId);
}

/**
 * Moves the aim with the pointer; a press that moved far enough starts the free line, which takes a point each
 * time the pointer has moved a little (the points before it are dropped).
 * @param {any} dw The state of the drawing tool.
 * @param {PointerEvent} e The event.
 */
function lassoMove(dw, e) {
  dw.aim = pointerOn(dw.overlay, e, viewOfTool(dw));
  const press = dw.press;
  if (!press) { paint(dw); return; }
  if (!press.free && Math.hypot(e.clientX - press.x, e.clientY - press.y) >= DRAG_PX) {
    press.free = true;
    dw.pts = [];
    addPoint(dw, pointerOn(dw.overlay, { clientX: press.x, clientY: press.y }, viewOfTool(dw)));
  }
  if (press.free && Math.hypot(e.clientX - press.last[0], e.clientY - press.last[1]) >= SAMPLE_PX) {
    press.last = [e.clientX, e.clientY];
    addPoint(dw, dw.aim);
  } else paint(dw);
}

/**
 * Lets go with the Lasso: a free line closes and picks its images; one with no image inside or too few points
 * starts over (the click that follows a drag marks nothing).
 * @param {any} dw The state of the drawing tool.
 */
function lassoUp(dw) {
  const free = !!dw.press?.free;
  dw.press = null;
  if (!free) return;
  dw.dragged = true;
  if (dw.pts.length >= MIN_POINTS && dw.inside.length) { finish(dw); return; }
  const why = t(dw.pts.length < MIN_POINTS ? 'groups.min_points' : 'error.group_outline_empty');
  dw.pts = [];
  setInside(dw);
  drawStatus(dw);
  say(dw, why);
  paint(dw);
}

/** Starts the Lasso (refused while the map is computed). */
function start(dw) {
  if (dw.mode || !dw.allowed) return;
  dw.pts = [];
  dw.press = null;
  dw.dragged = false;
  dw.aim = [0.5, 0.5];
  dw.group = null;
  enter(dw, 'draw', t('sel.lassoing'));
  drawStatus(dw);
  pressMode(dw, true);
  setInside(dw);
  paint(dw);
}

/** Saves the images of a selection as a group of the map: asks for a name and a color; the group keeps the ids of
 *  the selection, with its outline as the one drawn. */
function saveAs(dw, polygon, ids) {
  if (dw.mode || !dw.allowed) return;
  if (dw.o.groups().length >= dw.o.limit()) { toast(t('error.group_limit', { max: num(dw.o.limit()) }), 'error', 6000); return; }
  dw.pts = polygon.map((p) => [...p]);
  dw.picked = ids;
  dw.group = null;
  enter(dw, 'name', t('sel.save'));
  setInside(dw);
  paint(dw);
  nameForm(dw);
}

/** The stroke of the drawing takes the color of the group (the one offered, or the one picked in the form). */
function tint(dw, colour) {
  dw.layer.style.setProperty('--c', groupColour(colour));
}

/** Turns a mode on: the overlay takes the pointer and the keys (its keys are told in the bar, #sim-draw-keys). */
function enter(dw, mode, label) {
  tint(dw, dw.group ? dw.group.color_index : freeColour(dw.o.groups()));
  dw.from = document.activeElement;
  dw.mode = mode;
  dw.overlay.classList.add('is-drawing');
  dw.overlay.removeAttribute('aria-hidden');
  dw.overlay.setAttribute('tabindex', '0');
  dw.overlay.setAttribute('role', 'application');
  dw.overlay.setAttribute('aria-label', label);
  dw.overlay.setAttribute('aria-describedby', 'sim-draw-keys');
  dw.o.onMode(true);
  dw.overlay.focus({ preventScroll: true });   // picking a tool never scrolls the page under the bar (#2247)
}

/** Ends the drawing or the editing (nothing is saved); `why` is said in a toast (the map changed under it). The focus
 *  goes back where it was, unless `refocus` is false (what follows puts it elsewhere). */
function cancel(dw, why = '', refocus = true) {
  if (!dw.mode) return;
  dw.mode = '';
  dw.picked = null;
  dw.pts = [];
  dw.group = null;
  dw.boxA = null;
  dw.boxB = null;
  setInside(dw);
  dw.overlay.classList.remove('is-drawing');
  dw.overlay.setAttribute('aria-hidden', 'true');
  for (const name of ['tabindex', 'role', 'aria-label', 'aria-describedby']) dw.overlay.removeAttribute(name);
  fill(dw.status);
  pressMode(dw, false);
  dw.tools.disable(!dw.allowed);
  describe(dw);
  paint(dw);
  dw.o.onMode(false);
  if (why) toast(why, 'info', 6000);
  if (refocus) returnFocus(dw.from, dw.tools.node.querySelector('button'));
}

/** Works out the images inside the outline and draws the map again with them standing out. */
function setInside(dw) {
  dw.inside = idsInside(dw.o.points(), dw.pts);
  dw.insideSet = new Set(dw.inside);
  dw.o.onDraft();
}

/** A click marks a point, or closes the outline on its first point; a click on the last point marks nothing (the
 *  second click of a double click, which closes the outline). */
function onClick(dw, e) {
  if (dw.mode !== 'draw') return;
  if (dw.dragged) { dw.dragged = false; return; }   // the click that ends a drag
  const p = pointerOn(dw.overlay, e, viewOfTool(dw));
  const width = (dw.overlay.getBoundingClientRect().width || VIEW) * viewOfTool(dw).zoom;   // map units to pixels, zoomed
  const near = (q) => !!q && Math.hypot(p[0] - q[0], p[1] - q[1]) * width <= CLOSE_PX;
  if (dw.pts.length >= MIN_POINTS && near(dw.pts[0])) { finish(dw); return; }
  if (!near(dw.pts[dw.pts.length - 1])) addPoint(dw, p);
}

/**
 * Adds a point to the outline, kept inside the image.
 * @param {any} dw The state of the drawing tool.
 * @param {number[]} p The relative `[x, y]`.
 */
function addPoint(dw, p) {
  dw.pts.push([Math.min(1, Math.max(0, p[0])), Math.min(1, Math.max(0, p[1]))]);
  setInside(dw);
  drawStatus(dw);
  paint(dw);
}

/**
 * Takes the last point off the outline.
 * @param {any} dw The state of the drawing tool.
 */
function undo(dw) {
  if (!dw.pts.length) return;
  dw.pts.pop();
  setInside(dw);
  drawStatus(dw);
  paint(dw);
}

/** The keys of the drawing: the arrows move the aim (Shift: a bigger step), Space marks it, Enter closes the outline,
 *  Backspace or Ctrl+Z take the last point back and Esc cancels. */
function onKey(dw, e) {
  if (dw.mode !== 'draw') return;
  const step = e.shiftKey ? BIG_STEP : STEP;
  const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
  if (e.key in moves) {
    const [dx, dy] = moves[e.key];
    dw.aim = [Math.min(1, Math.max(0, dw.aim[0] + dx)), Math.min(1, Math.max(0, dw.aim[1] + dy))];
    paint(dw);
  } else if (e.key === ' ') addPoint(dw, dw.aim);
  else if (e.key === 'Enter') finish(dw);
  else if (e.key === 'Backspace' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z')) undo(dw);
  else if (e.key === 'Escape') cancel(dw);
  else return;
  e.preventDefault();
}

/** Closes the outline: its images become the selection (it needs three points and an image inside). */
function finish(dw) {
  if (dw.pts.length < MIN_POINTS) { say(dw, t('groups.min_points')); return; }
  if (!dw.inside.length) { say(dw, t('error.group_outline_empty')); return; }
  const [ids, outline] = [dw.inside, dw.pts];
  cancel(dw);
  dw.o.onSelect(ids, outline);
}

/** Marks which tool is on: the Lasso while an outline is drawn, else Pan or Select. */
function pressMode(dw, drawing) {
  dw.tools.press(drawing ? 'lasso' : dw.pan ? 'pan' : 'move');
}

/** The bar while the outline is drawn: what is going on, the counter and the buttons. */
function drawStatus(dw) {
  const n = dw.pts.length;
  const inside = tn('groups.inside', dw.inside.length);
  const text = `${tn('groups.points', n)} · ${inside}`;
  const count = dw.status.querySelector('.sim-mode-count');
  if (count) {   // the buttons stay, so the focus stays on them
    count.textContent = text;
    /** @type {HTMLButtonElement} */ (dw.status.querySelector('.sim-undo')).disabled = !n;
    /** @type {HTMLButtonElement} */ (dw.status.querySelector('.sim-finish')).disabled = n < MIN_POINTS || !dw.inside.length;
    return;
  }
  fill(dw.status,
    el('strong', null, t('sel.lassoing')),
    el('span', { class: 'sim-mode-count', role: 'status', 'aria-live': 'polite' }, text),
    keysHint(t('groups.draw_keys')),
    el('button', { type: 'button', class: 'btn sim-undo', disabled: !n, onclick: () => undo(dw) }, t('groups.undo')),
    el('button', { type: 'button', class: 'btn primary sim-finish', disabled: n < MIN_POINTS || !dw.inside.length, onclick: () => finish(dw) }, t('groups.finish')),
    el('button', { type: 'button', class: 'btn', onclick: () => cancel(dw) }, t('common.cancel')));
}

/** The form that names the group, picks its color and saves it. */
function nameForm(dw) {
  const groups = dw.o.groups();
  let colour = freeColour(groups);
  const input = el('input', { id: 'grp-name', type: 'text', maxlength: String(NAME_MAX), autocomplete: 'off', value: suggestedName(groups), 'aria-describedby': 'grp-name-error' });
  const error = el('p', { class: 'tr-form-error', id: 'grp-name-error', role: 'alert', hidden: true });
  const fail = (text) => { error.textContent = text; error.hidden = false; input.setAttribute('aria-invalid', 'true'); input.focus(); };
  const save = el('button', { type: 'submit', class: 'btn primary' }, t('groups.save'));
  const submit = async (e) => {
    e.preventDefault();
    const problem = nameProblem(input.value, groups);
    if (problem) { fail(problem); return; }
    save.disabled = true;
    try {
      await dw.o.onSave({ name: input.value.trim(), color_index: colour, polygon: dw.pts, ids: dw.picked || dw.inside });
      dw.from = null;   // the new group is picked: the focus goes to the mode bar
      cancel(dw);
    } catch (err) {
      save.disabled = false;
      if (err.status === 409 && err.code === 'group_name_taken') fail(t('error.group_name_taken')); else toastError(err);
    }
  };
  fill(dw.status, el('form', { class: 'sim-name-form', novalidate: true, onsubmit: submit },
    el('strong', null, t('sel.save')),
    el('span', { class: 'sim-mode-count' }, tn('groups.inside', dw.inside.length)),
    el('label', { class: 'sim-name-field', for: 'grp-name' }, t('groups.name'), ' ', input),
    nameLimitNote(input, NAME_MAX),
    colourPicker(colour, (c) => { colour = c; tint(dw, c); }),
    save,
    el('button', { type: 'button', class: 'btn', onclick: () => cancel(dw) }, t('common.cancel')),
    error));
  input.addEventListener('input', () => { error.hidden = true; input.removeAttribute('aria-invalid'); });
  input.focus();
  input.select();
  dw.status.scrollIntoView?.({ block: 'nearest' });   // the whole form is on screen, under the map that stays where it is
}

/**
 * The eight colors of a group, as radio buttons (the arrow keys move between them).
 * @param {number} picked The color picked, 0 to 7.
 * @param {(c: number) => void} onPick What a pick does.
 * @returns {HTMLElement} The group of radio buttons.
 */
export function colourPicker(picked, onPick) {
  return el('div', { class: 'sim-colours', role: 'radiogroup', 'aria-label': t('groups.colour') },
    ...Array.from({ length: GROUP_COLOURS }, (_, c) => el('label', { class: 'sim-colour', style: `--c:${groupColour(c)}` },
      el('input', { type: 'radio', name: 'grp-colour', value: String(c), checked: c === picked, 'aria-label': t('groups.colour_n', { n: String(c + 1) }), onchange: () => onPick(c) }),
      el('span', { 'aria-hidden': 'true' }))));
}

/** Draws the outline being drawn: its points (the first larger, it closes the outline), its lines, the line to the
 *  aim and the aim itself. */
function paint(dw) {
  if (!dw.mode) { fill(dw.layer); return; }
  if (dw.mode === 'edit') { paintEdit(dw); return; }
  if (dw.mode === 'box') { fill(dw.layer, dw.boxA && dw.boxB ? svgEl('polygon', { points: pathOf(boxPolygon(dw.boxA, dw.boxB), viewOfTool(dw)) }) : null); return; }
  const closed = dw.mode !== 'draw';
  const pts = closed ? dw.pts : [...dw.pts, dw.aim];
  const view = viewOfTool(dw);
  const [ax, ay] = onView(dw.aim, view);
  fill(dw.layer,
    svgEl(pts.length >= MIN_POINTS ? 'polygon' : 'polyline', { points: pathOf(pts, view) }),
    ...dw.pts.map((p, i) => { const [x, y] = onView(p, view); return svgEl('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: i ? 4 : 6, class: i ? null : 'is-first' }); }),
    closed ? null : svgEl('g', { class: 'sim-aim' }, svgEl('line', { x1: ax - 8, y1: ay, x2: ax + 8, y2: ay }), svgEl('line', { x1: ax, y1: ay - 8, x2: ax, y2: ay + 8 })));
}
