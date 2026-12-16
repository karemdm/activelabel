// @ts-check
/* Drawing a group on the similarity map (#1290): a polygon marked point by point over the map (a click, or the arrow
 * keys and Space), closed on its first point, with a double click or Enter; the images inside it (even-odd rule, as
 * the server counts them) stand out while it grows. A name and a colour then save it. The same SVG laid over the
 * canvas shows the outlines of the groups (map_outline.js) and edits one (map_edit.js). A group whose outline is of
 * an older map is drawn again the same way, its images ringed as a guide, and saved without the name form. */
import { GROUP_COLOURS, groupColour } from './map_canvas.js';
import { MIN_POINTS, VIEW, groupOutlines, idsInside, onView, pathOf, pointerOn, svg } from './map_outline.js';
import { MIN_BOX_PX, boxPolygon, idsInBox, toolOfKey, toolSwitch } from './map_select.js';
import { editDown, editKey, editMove, editUp, paintEdit, saveOutline, startEdit } from './map_edit.js';
import { el, fill } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';
import { returnFocus } from '../shell/dialogs.js';
import { toast, toastError } from '../shell/toast.js';

export const NAME_MAX = 60;      // characters of a name
const CLOSE_PX = 10;             // a click this close to the first point closes the outline (CSS pixels)
const STEP = 0.01;               // an arrow key moves the aim this much (Shift: BIG_STEP)
const BIG_STEP = 0.05;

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
 * The colour offered for a new group: the first one no group uses (they all in use: round again).
 * @param {{color_index: number}[]} groups The groups of the project.
 * @returns {number} The colour, 0 to 7.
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
 *   onDraft: () => void, onSave: (body: {name: string, color_index: number, polygon: number[][]}) => Promise<*>,
 *   onSaveOutline: (group: DrawnGroup, polygon: number[][]) => Promise<*>, onChanged: (id: string) => void,
 *   onMode: (on: boolean) => void, onSelect: (ids: string[], polygon: number[][]) => void}} o The points of the map, its groups and the most a project has, what draws the
 *   map again (the images inside the outline changed), what saves a new group and a new outline of a group (both
 *   reject with the error of the server), what follows a group changed, what happens when a drawing or an
 *   editing starts or ends and what takes the images picked with the Box or the Lasso (#1406).
 * @returns {{bar: HTMLElement, overlay: SVGSVGElement, start: () => void, edit: (group: DrawnGroup) => void,
 *   redraw: (group: DrawnGroup) => void, cancel: (why?: string) => void, active: () => boolean,
 *   allow: (on: boolean, reason?: string) => void, draft: () => Set<string>|null, guide: () => Set<string>|null,
 *   tool: (tool: string) => void, toolKey: (e: KeyboardEvent) => boolean, saveAs: (polygon: number[][]) => void,
 *   outline: (groups: DrawnGroup[], pickedId: string) => void}} The bar of the mode (its buttons), the SVG to lay over
 *   the canvas, how to start a drawing, edit the outline of a group, draw it again and cancel any of them, whether one
 *   is on, whether one may start (not while the map is computed; `reason` is the id of the text that says why not), the images inside the outline being drawn, the
 *   images of the group drawn again (its guide) and how to show the outlines of the groups.
 */
export function drawTool(o) {
  const dw = { o, mode: '', pts: /** @type {number[][]} */ ([]), aim: [0.5, 0.5], inside: /** @type {string[]} */ ([]), insideSet: null, allowed: true, reason: '', from: null, group: null };
  dw.api = { enter: (mode, label) => enter(dw, mode, label), cancel: (why, refocus) => cancel(dw, why, refocus), changed: () => { setInside(dw); paint(dw); }, paint: () => paint(dw) };
  dw.outlines = svg('g');
  dw.layer = svg('g', { class: 'sim-draft' });
  dw.overlay = /** @type {SVGSVGElement} */ (/** @type {unknown} */ (svg('svg', { class: 'sim-overlay', viewBox: `0 0 ${VIEW} ${VIEW}`, 'aria-hidden': 'true' }, dw.outlines, dw.layer)));
  dw.overlay.addEventListener('pointerdown', (e) => { if (dw.mode === 'edit') editDown(dw, e); else if (dw.mode === 'box') boxDown(dw, e); });
  dw.overlay.addEventListener('pointermove', (e) => {
    if (dw.mode === 'draw') { dw.aim = pointerOn(dw.overlay, e); paint(dw); } else if (dw.mode === 'edit') editMove(dw, e); else if (dw.mode === 'box') boxMove(dw, e);
  });
  dw.overlay.addEventListener('pointerup', (e) => { if (dw.mode === 'edit') editUp(dw); else if (dw.mode === 'box') boxUp(dw, e); });
  dw.overlay.addEventListener('pointercancel', () => { if (dw.mode === 'edit') editUp(dw); else if (dw.mode === 'box') { dw.boxA = null; dw.boxB = null; paint(dw); } });
  dw.overlay.addEventListener('click', (e) => onClick(dw, e));
  dw.overlay.addEventListener('dblclick', (e) => { e.preventDefault(); if (dw.mode === 'draw') finish(dw); });
  dw.overlay.addEventListener('keydown', (e) => {
    if (toolKey(dw, e)) return;
    if (dw.mode === 'edit') editKey(dw, e); else onKey(dw, e);
  });
  dw.tools = toolSwitch((tool) => pickTool(dw, tool));
  dw.status = el('div', { class: 'sim-mode-status' });
  dw.bar = el('div', { class: 'sim-mode', onkeydown: (e) => { if (e.key === 'Escape' && dw.mode) { e.preventDefault(); cancel(dw); } } },
    dw.tools.node, dw.status);
  return {
    bar: dw.bar, overlay: dw.overlay, start: () => start(dw), cancel: (why) => cancel(dw, why), active: () => !!dw.mode,
    edit: (group) => { if (!dw.mode && dw.allowed) startEdit(dw, group); },
    redraw: (group) => start(dw, group),
    guide: () => (dw.mode === 'draw' && dw.group ? new Set(dw.group.ids || []) : null),
    allow: (on, reason = '') => { dw.allowed = on; dw.tools.disable(!on && !dw.mode); dw.reason = reason; describe(dw); },
    tool: (tool) => pickTool(dw, tool), toolKey: (e) => toolKey(dw, e), saveAs: (polygon) => saveAs(dw, polygon),
    draft: () => (dw.mode ? dw.insideSet : null),
    outline: (groups, pickedId) => fill(dw.outlines, groupOutlines(groups.filter((g) => !dw.mode || g.id !== dw.group?.id), dw.mode ? '' : pickedId)),
  };
}

/** The tools that start a drawing name the text that says why they are off, while they are. */
function describe(dw) {
  if (dw.reason && !dw.allowed) dw.tools.node.setAttribute('aria-describedby', dw.reason); else dw.tools.node.removeAttribute('aria-describedby');
}

/** What picking a tool does: Move ends any tool, Box and Lasso start theirs (one selection, then Move again). */
function pickTool(dw, tool) {
  if (dw.mode && dw.mode !== 'draw' && dw.mode !== 'box') return;
  if (dw.mode) cancel(dw, '', tool === 'move');
  if (tool === 'box') startBox(dw);
  else if (tool === 'lasso') start(dw, null, true);
}

/** V, B and L pick the tools (not with a modifier key, not while a name is typed or an outline edited). Returns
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
  dw.status.replaceChildren(el('span', { class: 'sim-mode-count' }, t('sel.box_hint')));
  paint(dw);
}

function boxDown(dw, e) {
  if (e.button) return;
  dw.boxA = pointerOn(dw.overlay, e);
  dw.boxB = dw.boxA;
  dw.overlay.setPointerCapture?.(e.pointerId);
  paint(dw);
}

function boxMove(dw, e) {
  if (!dw.boxA) return;
  dw.boxB = pointerOn(dw.overlay, e);
  paint(dw);
}

/** Lets go of the box: a drag picks the images inside it and the tool ends; a click only is no selection. */
function boxUp(dw, e) {
  if (!dw.boxA) return;
  const b = pointerOn(dw.overlay, e);
  const width = dw.overlay.getBoundingClientRect().width || VIEW;
  const moved = Math.hypot(b[0] - dw.boxA[0], b[1] - dw.boxA[1]) * width;
  const box = boxPolygon(dw.boxA, b);
  dw.boxA = null;
  dw.boxB = null;
  if (moved < MIN_BOX_PX) { paint(dw); return; }
  cancel(dw);
  dw.o.onSelect(idsInBox(dw.o.points(), box), box);
}

/** Starts drawing a new group (refused past the limit of groups or while the map is computed), or the outline of
 *  `group` again. */
function start(dw, group = null, transient = false) {
  if (dw.mode || !dw.allowed) return;
  dw.transient = transient;
  if (!group && !transient && dw.o.groups().length >= dw.o.limit()) { toast(t('error.group_limit', { max: num(dw.o.limit()) }), 'error', 6000); return; }
  dw.pts = [];
  dw.aim = [0.5, 0.5];
  dw.group = group;
  enter(dw, 'draw', drawingLabel(dw));
  drawStatus(dw);
  pressMode(dw, true);
  setInside(dw);
  paint(dw);
}

/** Saves the images of a selection as a group of the map: asks for a name and a colour with the outline of the
 *  selection as the group's. */
function saveAs(dw, polygon) {
  if (dw.mode || !dw.allowed) return;
  if (dw.o.groups().length >= dw.o.limit()) { toast(t('error.group_limit', { max: num(dw.o.limit()) }), 'error', 6000); return; }
  dw.pts = polygon.map((p) => [...p]);
  dw.group = null;
  dw.transient = false;
  enter(dw, 'name', t('groups.drawing'));
  setInside(dw);
  paint(dw);
  nameForm(dw);
}

/** The stroke of the drawing takes the colour of the group (the one offered, or the one picked in the form). */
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
  dw.overlay.focus();
}

/** Ends the drawing or the editing (nothing is saved); `why` is said in a toast (the map changed under it). The focus
 *  goes back where it was, unless `refocus` is false (what follows puts it elsewhere). */
function cancel(dw, why = '', refocus = true) {
  if (!dw.mode) return;
  dw.mode = '';
  dw.pts = [];
  dw.group = null;
  dw.transient = false;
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
  const p = pointerOn(dw.overlay, e);
  const width = dw.overlay.getBoundingClientRect().width || VIEW;
  const near = (q) => !!q && Math.hypot(p[0] - q[0], p[1] - q[1]) * width <= CLOSE_PX;
  if (dw.pts.length >= MIN_POINTS && near(dw.pts[0])) { finish(dw); return; }
  if (!near(dw.pts[dw.pts.length - 1])) addPoint(dw, p);
}

function addPoint(dw, p) {
  dw.pts.push([Math.min(1, Math.max(0, p[0])), Math.min(1, Math.max(0, p[1]))]);
  setInside(dw);
  drawStatus(dw);
  paint(dw);
}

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

/** What is going on, in the bar and for screen readers. */
function drawingLabel(dw) {
  return dw.group ? t('groups.redrawing', { name: dw.group.name }) : t('groups.drawing');
}

/** Closes the outline and asks for a name and a colour, or saves it as the new outline of the group drawn again (it
 *  needs three points and an image inside). */
function finish(dw) {
  if (dw.pts.length < MIN_POINTS) { say(dw, t('groups.min_points')); return; }
  if (!dw.inside.length) { say(dw, t('error.group_outline_empty')); return; }
  if (dw.transient) { const [ids, outline] = [dw.inside, dw.pts]; cancel(dw); dw.o.onSelect(ids, outline); return; }
  if (dw.group) { saveOutline(dw, true); return; }
  dw.mode = 'name';
  paint(dw);
  nameForm(dw);
}

/** Says a refusal in the counter of the bar (read out by screen readers). */
function say(dw, text) {
  const count = dw.status.querySelector('.sim-mode-count');
  if (count) count.textContent = text;
}

/** Marks which tool is on: the Lasso while an outline is drawn, else Move. */
function pressMode(dw, drawing) {
  dw.tools.press(drawing ? 'lasso' : 'move');
}

/** The bar while the outline is drawn: what is going on, the counter and the buttons. */
function drawStatus(dw) {
  const n = dw.pts.length;
  const inside = dw.group ? tn('groups.edit_count', dw.inside.length, { before: num(dw.group.size) }) : tn('groups.inside', dw.inside.length);
  const text = `${tn('groups.points', n)} · ${inside}`;
  const count = dw.status.querySelector('.sim-mode-count');
  if (count) {   // the buttons stay, so the focus stays on them
    count.textContent = text;
    /** @type {HTMLButtonElement} */ (dw.status.querySelector('.sim-undo')).disabled = !n;
    /** @type {HTMLButtonElement} */ (dw.status.querySelector('.sim-finish')).disabled = n < MIN_POINTS || !dw.inside.length;
    return;
  }
  fill(dw.status,
    el('strong', null, drawingLabel(dw)),
    el('span', { class: 'sim-mode-count', role: 'status', 'aria-live': 'polite' }, text),
    el('p', { class: 'hint', id: 'sim-draw-keys' }, t('groups.draw_keys')),
    el('button', { type: 'button', class: 'btn sim-undo', disabled: !n, onclick: () => undo(dw) }, t('groups.undo')),
    el('button', { type: 'button', class: 'btn primary sim-finish', disabled: n < MIN_POINTS || !dw.inside.length, onclick: () => finish(dw) }, t('groups.finish')),
    el('button', { type: 'button', class: 'btn', onclick: () => cancel(dw) }, t('common.cancel')));
}

/** The form that names the group, picks its colour and saves it. */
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
      await dw.o.onSave({ name: input.value.trim(), color_index: colour, polygon: dw.pts });
      dw.from = null;   // the new group is picked: the focus goes to the mode bar
      cancel(dw);
    } catch (err) {
      save.disabled = false;
      if (err.status === 409 && err.code === 'group_name_taken') fail(t('error.group_name_taken')); else toastError(err);
    }
  };
  fill(dw.status, el('form', { class: 'sim-name-form', novalidate: true, onsubmit: submit },
    el('strong', null, t('groups.drawing')),
    el('span', { class: 'sim-mode-count' }, tn('groups.inside', dw.inside.length)),
    el('label', { class: 'sim-name-field', for: 'grp-name' }, t('groups.name'), ' ', input),
    colourPicker(colour, (c) => { colour = c; tint(dw, c); }),
    save,
    el('button', { type: 'button', class: 'btn', onclick: () => cancel(dw) }, t('common.cancel')),
    error));
  input.addEventListener('input', () => { error.hidden = true; input.removeAttribute('aria-invalid'); });
  input.focus();
  input.select();
}

/**
 * The eight colours of a group, as radio buttons (the arrow keys move between them).
 * @param {number} picked The colour picked, 0 to 7.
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
  if (dw.mode === 'box') { fill(dw.layer, dw.boxA && dw.boxB ? svg('polygon', { points: pathOf(boxPolygon(dw.boxA, dw.boxB)) }) : null); return; }
  const closed = dw.mode !== 'draw';
  const pts = closed ? dw.pts : [...dw.pts, dw.aim];
  const [ax, ay] = onView(dw.aim);
  fill(dw.layer,
    svg(pts.length >= MIN_POINTS ? 'polygon' : 'polyline', { points: pathOf(pts) }),
    ...dw.pts.map((p, i) => { const [x, y] = onView(p); return svg('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: i ? 4 : 6, class: i ? null : 'is-first' }); }),
    closed ? null : svg('g', { class: 'sim-aim' }, svg('line', { x1: ax - 8, y1: ay, x2: ax + 8, y2: ay }), svg('line', { x1: ax, y1: ay - 8, x2: ax, y2: ay + 8 })));
}
