// @ts-check
/* Drawing a group on the similarity map (#1290): a polygon marked point by point over the map (a click, or the arrow
 * keys and Space), closed on its first point, with a double click or Enter; the images inside it (even-odd rule, as
 * the server counts them) stand out while it grows. A name and a colour then save it. The outlines of the groups
 * drawn are shown on an SVG laid over the canvas of the map. */
import { GROUP_COLOURS, groupColour, mapPoint, mapPosition } from './map_canvas.js';
import { el, fill } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';
import { returnFocus } from '../shell/dialogs.js';
import { toast, toastError } from '../shell/toast.js';

export const MIN_POINTS = 3;     // corners of an outline
export const NAME_MAX = 60;      // characters of a name
export const LABELS_UP_TO = 3;   // more groups than this: only the picked one has its name on the map
const VIEW = 400;                // the side of the overlay, as the square the map is laid out on
const CLOSE_PX = 10;             // a click this close to the first point closes the outline (CSS pixels)
const STEP = 0.01;               // an arrow key moves the aim this much (Shift: BIG_STEP)
const BIG_STEP = 0.05;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** @typedef {import('./cluster_scope.js').DrawnInfo} DrawnGroup */

/**
 * Whether a point is inside an outline, by the even-odd rule (where the outline crosses itself, the area crossed
 * twice is outside), as the server works it out.
 * @param {number[][]} polygon The corners of the outline.
 * @param {number} x The point.
 * @param {number} y The point.
 * @returns {boolean} True inside.
 */
export function insidePolygon(polygon, x, y) {
  let found = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) found = !found;
  }
  return found;
}

/**
 * The images of the map inside an outline (every point, not the sample drawn).
 * @param {{ids?: string[], xy?: number[][]}|null} points The points of the map.
 * @param {number[][]} polygon The corners of the outline.
 * @returns {string[]} Their ids, in the order of the map (none below MIN_POINTS corners).
 */
export function idsInside(points, polygon) {
  if (polygon.length < MIN_POINTS) return [];
  const xs = polygon.map((p) => p[0]);
  const ys = polygon.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const xy = (points && points.xy) || [];
  return ((points && points.ids) || []).filter((_, i) => {
    const p = xy[i];
    return !!p && p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1 && insidePolygon(polygon, p[0], p[1]);
  });
}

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

/** An SVG element (attributes left out when null). */
function svg(tag, attrs = {}, ...kids) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, String(v));
  node.append(...kids.filter((k) => k != null));
  return node;
}

/** A point of the map on the overlay. */
const onView = (p) => mapPosition(p, VIEW);

/** The `points` attribute of a polygon or polyline. */
const pathOf = (pts) => pts.map((p) => onView(p).map((v) => v.toFixed(1)).join(',')).join(' ');

/**
 * The outlines of the groups drawn, for the overlay: the groups with an outline on this map, each in its colour,
 * the picked one stronger; every name when there are a few groups, else only the picked one's.
 * @param {DrawnGroup[]} groups The groups of the project.
 * @param {string} pickedId The group picked ('' for none).
 * @returns {SVGElement} The outlines.
 */
export function groupOutlines(groups, pickedId) {
  const named = groups.length <= LABELS_UP_TO;
  const shown = groups.filter((g) => g.status === 'ok' && (g.polygon || []).length >= MIN_POINTS);
  return svg('g', { class: 'sim-outlines' }, ...shown.map((g) => {
    const picked = g.id === pickedId;
    const [x, y] = onView(/** @type {number[][]} */ (g.polygon).reduce((top, p) => (p[1] > top[1] ? p : top)));
    return svg('g', { class: `sim-outline${picked ? ' is-picked' : ''}`, style: `--c:${groupColour(g.color_index)}`, 'data-group': g.id },
      svg('polygon', { points: pathOf(/** @type {number[][]} */ (g.polygon)) }),
      named || picked ? svg('text', { x: x.toFixed(1), y: Math.max(14, y - 6).toFixed(1), 'text-anchor': 'middle' }, g.name) : null);
  }));
}

/**
 * The drawing of a group over the map.
 * @param {{points: () => *, groups: () => DrawnGroup[], limit: () => number,
 *   onDraft: () => void, onSave: (body: {name: string, color_index: number, polygon: number[][]}) => Promise<*>,
 *   onMode: (on: boolean) => void}} o The points of the map, its groups and the most a project has, what draws the
 *   map again (the images inside the outline changed), what saves a new group (rejects with the error of the server)
 *   and what happens when the drawing starts or ends.
 * @returns {{bar: HTMLElement, overlay: SVGSVGElement, start: () => void, cancel: (why?: string) => void,
 *   active: () => boolean, allow: (on: boolean) => void, draft: () => Set<string>|null,
 *   outline: (groups: DrawnGroup[], pickedId: string) => void}} The bar of the mode (its buttons), the SVG to lay
 *   over the canvas, how to start and cancel a drawing, whether one is on, whether one may start (not while the map
 *   is computed), the images inside the outline being drawn and how to show the outlines of the groups.
 */
export function drawTool(o) {
  const dw = { o, mode: '', pts: /** @type {number[][]} */ ([]), aim: [0.5, 0.5], inside: /** @type {string[]} */ ([]), insideSet: null, allowed: true, from: null };
  dw.outlines = svg('g');
  dw.layer = svg('g', { class: 'sim-draft' });
  dw.overlay = /** @type {SVGSVGElement} */ (/** @type {unknown} */ (svg('svg', { class: 'sim-overlay', viewBox: `0 0 ${VIEW} ${VIEW}`, 'aria-hidden': 'true' }, dw.outlines, dw.layer)));
  dw.overlay.addEventListener('pointermove', (e) => { if (dw.mode === 'draw') { dw.aim = pointerAt(dw, e); paint(dw); } });
  dw.overlay.addEventListener('click', (e) => onClick(dw, e));
  dw.overlay.addEventListener('dblclick', (e) => { e.preventDefault(); if (dw.mode === 'draw') finish(dw); });
  dw.overlay.addEventListener('keydown', (e) => onKey(dw, e));
  dw.select = el('button', { type: 'button', class: 'tab active', 'aria-pressed': 'true', onclick: () => cancel(dw) }, t('groups.select'));
  dw.drawBtn = el('button', { type: 'button', class: 'tab', 'aria-pressed': 'false', onclick: () => start(dw) }, t('groups.draw'));
  dw.status = el('div', { class: 'sim-mode-status' });
  dw.bar = el('div', { class: 'sim-mode', onkeydown: (e) => { if (e.key === 'Escape' && dw.mode) { e.preventDefault(); cancel(dw); } } },
    el('div', { class: 'tabs', role: 'group', 'aria-label': t('groups.mode') }, dw.select, dw.drawBtn), dw.status);
  return {
    bar: dw.bar, overlay: dw.overlay, start: () => start(dw), cancel: (why) => cancel(dw, why), active: () => !!dw.mode,
    allow: (on) => { dw.allowed = on; dw.drawBtn.disabled = !on && !dw.mode; },
    draft: () => (dw.mode ? dw.insideSet : null),
    outline: (groups, pickedId) => fill(dw.outlines, groupOutlines(groups, dw.mode ? '' : pickedId)),
  };
}

/** Starts drawing a new group (refused past the limit of groups or while the map is computed). */
function start(dw) {
  if (dw.mode || !dw.allowed) return;
  if (dw.o.groups().length >= dw.o.limit()) { toast(t('error.group_limit', { max: num(dw.o.limit()) }), 'error', 6000); return; }
  dw.from = document.activeElement;
  dw.mode = 'draw';
  dw.pts = [];
  dw.aim = [0.5, 0.5];
  setInside(dw);
  dw.overlay.classList.add('is-drawing');
  dw.overlay.removeAttribute('aria-hidden');
  dw.overlay.setAttribute('tabindex', '0');
  dw.overlay.setAttribute('role', 'application');
  dw.overlay.setAttribute('aria-label', t('groups.drawing'));
  dw.overlay.setAttribute('aria-describedby', 'sim-draw-keys');
  drawStatus(dw);
  paint(dw);
  dw.o.onMode(true);
  dw.overlay.focus();
}

/** Ends the drawing (nothing is saved); `why` is said in a toast (the map changed under the drawing). */
function cancel(dw, why = '') {
  if (!dw.mode) return;
  dw.mode = '';
  dw.pts = [];
  setInside(dw);
  dw.overlay.classList.remove('is-drawing');
  dw.overlay.setAttribute('aria-hidden', 'true');
  for (const name of ['tabindex', 'role', 'aria-label', 'aria-describedby']) dw.overlay.removeAttribute(name);
  fill(dw.status);
  pressMode(dw, false);
  dw.drawBtn.disabled = !dw.allowed;
  paint(dw);
  dw.o.onMode(false);
  if (why) toast(why, 'info', 6000);
  returnFocus(dw.from, dw.drawBtn);
}

/** Works out the images inside the outline and draws the map again with them standing out. */
function setInside(dw) {
  dw.inside = idsInside(dw.o.points(), dw.pts);
  dw.insideSet = new Set(dw.inside);
  dw.o.onDraft();
}

/** The point of the map under a pointer event. */
function pointerAt(dw, e) {
  const box = dw.overlay.getBoundingClientRect();
  return mapPoint([e.clientX - box.left, e.clientY - box.top], box.width || VIEW);
}

/** A click marks a point, or closes the outline on its first point; a click on the last point marks nothing (the
 *  second click of a double click, which closes the outline). */
function onClick(dw, e) {
  if (dw.mode !== 'draw') return;
  const p = pointerAt(dw, e);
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

/** Closes the outline and asks for a name and a colour (it needs three points and an image inside). */
function finish(dw) {
  if (dw.pts.length < MIN_POINTS) { say(dw, t('groups.min_points')); return; }
  if (!dw.inside.length) { say(dw, t('error.group_outline_empty')); return; }
  dw.mode = 'name';
  paint(dw);
  nameForm(dw);
}

/** Says a refusal in the counter of the bar (read out by screen readers). */
function say(dw, text) {
  const count = dw.status.querySelector('.sim-mode-count');
  if (count) count.textContent = text;
}

/** Marks which of Select and Draw a group is on. */
function pressMode(dw, drawing) {
  for (const [button, on] of [[dw.select, !drawing], [dw.drawBtn, drawing]]) {
    button.setAttribute('aria-pressed', String(on));
    button.classList.toggle('active', on);
  }
}

/** The bar while the outline is drawn: what is going on, the counter and the buttons. */
function drawStatus(dw) {
  pressMode(dw, true);
  const n = dw.pts.length;
  const text = `${tn('groups.points', n)} · ${tn('groups.inside', dw.inside.length)}`;
  const count = dw.status.querySelector('.sim-mode-count');
  if (count) {   // the buttons stay, so the focus stays on them
    count.textContent = text;
    /** @type {HTMLButtonElement} */ (dw.status.querySelector('.sim-undo')).disabled = !n;
    /** @type {HTMLButtonElement} */ (dw.status.querySelector('.sim-finish')).disabled = n < MIN_POINTS || !dw.inside.length;
    return;
  }
  fill(dw.status,
    el('strong', null, t('groups.drawing')),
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
    colourPicker(colour, (c) => { colour = c; }),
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
  const closed = dw.mode !== 'draw';
  const pts = closed ? dw.pts : [...dw.pts, dw.aim];
  const [ax, ay] = onView(dw.aim);
  fill(dw.layer,
    svg(pts.length >= MIN_POINTS ? 'polygon' : 'polyline', { points: pathOf(pts) }),
    ...dw.pts.map((p, i) => { const [x, y] = onView(p); return svg('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: i ? 4 : 6, class: i ? null : 'is-first' }); }),
    closed ? null : svg('g', { class: 'sim-aim' }, svg('line', { x1: ax - 8, y1: ay, x2: ax + 8, y2: ay }), svg('line', { x1: ax, y1: ay - 8, x2: ax, y2: ay + 8 })));
}
