// @ts-check
/* Drawing from the keyboard (#2059). With a drawing tool (Box, Point, Polygon, Hole), Enter shows a crosshair on the
 * image and the arrows move it (Shift: a bigger step); then Enter clicks where the crosshair is, so every tool draws as
 * it does with the pointer: a box starts at the first Enter and ends at the second, a point is placed, a polygon gets a
 * vertex (Shift + Enter closes it, as does Enter on its first vertex) and Esc lets the shape in progress go. The click
 * is a pointer press and release at the crosshair, handed to the canvas like a real one, so the tools need nothing
 * of their own. The crosshair is kept in image units (it stays on the same pixel through zoom and pan) and goes away
 * when the pointer moves over the canvas or the Select tool comes back; while it is shown the canvas has the class
 * `is-key-drawing` (the polygon leaves Enter alone then). */
import { el } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { clamp } from '../../../shell/numbers.js';

/** The scope of the keys that draw. */
export const DRAW_SCOPE = 'draw';
/** Screen pixels an arrow moves the crosshair (Shift: {@link KEY_BIG_STEP}). */
export const KEY_STEP = 2;
/** Screen pixels an arrow moves the crosshair with Shift held. */
export const KEY_BIG_STEP = 20;
/** The tools that draw. */
export const DRAWING_TOOLS = ['box', 'point', 'polygon', 'hole'];
/** The tools that draw a polygon (Shift + Enter closes it). */
const POLYGON_TOOLS = ['polygon', 'hole'];

/**
 * The state of the keyboard drawing.
 * @typedef {object} KeyDrawState
 * @property {{element: HTMLElement, layer: (name: string) => HTMLElement|undefined}} canvas The canvas.
 * @property {() => string} tool The tool now.
 * @property {(text: string) => void} announce Says a change to a screen reader.
 * @property {{x: number, y: number}|null} at Where the crosshair is (relative to the image), null when hidden.
 * @property {{x: number, y: number}|null} pointer Where the pointer last was over the image (relative).
 * @property {HTMLElement} mark The crosshair.
 */

/**
 * The frame of the image on screen.
 * @param {KeyDrawState} s The state.
 * @returns {DOMRect|null} Its rectangle, or null when it has no size.
 */
function frameOf(s) {
  const rect = s.canvas.layer('labels')?.getBoundingClientRect();
  return rect && rect.width > 0 && rect.height > 0 ? /** @type {DOMRect} */ (rect) : null;
}

/**
 * Where the crosshair starts: where the pointer last was, else the middle of the part of the image on screen.
 * @param {KeyDrawState} s The state.
 * @param {DOMRect} frame The frame of the image.
 * @returns {{x: number, y: number}} The place, relative to the image.
 */
function startAt(s, frame) {
  if (s.pointer) return s.pointer;
  const view = s.canvas.element.getBoundingClientRect();
  const left = Math.max(frame.left, view.left);
  const right = Math.min(frame.right ?? frame.left + frame.width, view.right ?? view.left + view.width);
  const top = Math.max(frame.top, view.top);
  const bottom = Math.min(frame.bottom ?? frame.top + frame.height, view.bottom ?? view.top + view.height);
  const x = right > left ? (left + right) / 2 : frame.left + frame.width / 2;
  const y = bottom > top ? (top + bottom) / 2 : frame.top + frame.height / 2;
  return { x: clamp((x - frame.left) / frame.width, 0, 1), y: clamp((y - frame.top) / frame.height, 0, 1) };
}

/**
 * Puts the crosshair where it is now, or takes it away.
 * @param {KeyDrawState} s The state.
 */
function paint(s) {
  const on = s.at !== null;
  s.canvas.element.classList.toggle('is-key-drawing', on);
  if (!on) { s.mark.remove(); return; }
  const at = /** @type {{x: number, y: number}} */ (s.at);
  Object.assign(s.mark.style, { left: `${at.x * 100}%`, top: `${at.y * 100}%` });
  const parent = s.canvas.layer('handles')?.parentElement;
  if (parent && s.mark.parentElement !== parent) parent.append(s.mark);
}

/**
 * Hands a pointer event at the crosshair to the canvas, as the pointer would.
 * @param {KeyDrawState} s The state.
 * @param {string} type The event type (pointerdown, pointermove, pointerup).
 */
function send(s, type) {
  const frame = frameOf(s);
  if (!frame || !s.at) return;
  const clientX = frame.left + s.at.x * frame.width;
  const clientY = frame.top + s.at.y * frame.height;
  const doc = s.canvas.element.ownerDocument;
  const win = /** @type {any} */ (doc.defaultView);
  const under = doc.elementFromPoint?.(clientX, clientY);
  const target = under && s.canvas.element.contains(under) ? under : s.canvas.layer('labels') ?? s.canvas.element;
  const Kind = win.PointerEvent || win.MouseEvent;   // the tests' DOM has no PointerEvent
  const event = new Kind(type, { bubbles: true, cancelable: true, composed: true, clientX, clientY, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, pointerType: 'mouse', isPrimary: true });
  if (event.pointerId === undefined) Object.defineProperty(event, 'pointerId', { value: 1 });
  target.dispatchEvent(event);
}

/**
 * Enter: shows the crosshair, or clicks where it is.
 * @param {KeyDrawState} s The state.
 */
function press(s) {
  if (s.at === null) {
    const frame = frameOf(s);
    if (!frame) return;
    s.at = startAt(s, frame);
    paint(s);
    s.announce(t('shapes.key_draw_on'));
    return;
  }
  send(s, 'pointerdown');
  send(s, 'pointerup');
}

/**
 * An arrow: moves the crosshair by screen pixels (shown first when it was not), and the shape in progress follows.
 * @param {KeyDrawState} s The state.
 * @param {number} dx Screen pixels to the right.
 * @param {number} dy Screen pixels down.
 */
function aim(s, dx, dy) {
  const frame = frameOf(s);
  if (!frame) return;
  const from = s.at ?? startAt(s, frame);
  s.at = { x: clamp(from.x + dx / frame.width, 0, 1), y: clamp(from.y + dy / frame.height, 0, 1) };
  paint(s);
  send(s, 'pointermove');
}

/**
 * Takes the crosshair away (the pointer took over, or the tool changed).
 * @param {KeyDrawState} s The state.
 */
function hide(s) {
  if (s.at === null) return;
  s.at = null;
  paint(s);
}

/**
 * The keys that draw: Enter, Shift + Enter (listed only) and the arrows with and without Shift.
 * @param {KeyDrawState} s The state.
 * @param {() => void} raise Puts the scope on top of the others again (after a shape is drawn and selected).
 * @returns {import('../../../shell/hotkeys.js').Binding[]} The bindings.
 */
export function drawBindings(s, raise) {
  const drawing = () => DRAWING_TOOLS.includes(s.tool());
  // the arrows aim only while the crosshair is shown; without it they keep their other meanings (#3599)
  const aiming = () => drawing() && s.at !== null;
  const arrows = [['ArrowLeft', -1, 0, '←'], ['ArrowRight', 1, 0, '→'], ['ArrowUp', 0, -1, '↑'], ['ArrowDown', 0, 1, '↓']];
  const aims = arrows.flatMap(([code, x, y, arrow]) => [false, true].map((shift) => {
    const step = shift ? KEY_BIG_STEP : KEY_STEP;
    return {
      id: `shapes.aim.${code}${shift ? '.big' : ''}`, codes: [String(code)], shift, repeat: true, when: aiming, label: `${shift ? 'Shift + ' : ''}${arrow}`,
      listLabel: shift ? '' : AIM_LIST, description: () => t('shapes.key_aim'), handler: () => aim(s, Number(x) * step, Number(y) * step),
    };
  }));
  return [
    { id: 'shapes.key_click', codes: ['Enter', 'NumpadEnter'], label: 'Enter', when: drawing, description: () => t(clickText(s.tool())), handler: () => { press(s); raise(); } },
    // listed for the polygon: the polygon editor closes the polygon on Shift + Enter before this is reached
    { id: 'shapes.key_close', codes: ['Enter', 'NumpadEnter'], shift: true, label: 'Shift + Enter', listLabel: () => (POLYGON_TOOLS.includes(s.tool()) ? 'Shift + Enter' : ''), when: () => false, description: () => t('shapes.key_close'), handler: () => {} },
    ...aims,
  ];
}

/** How the help lists the arrows of keyboard drawing (one line for the four, Shift included in its text). */
export const AIM_LIST = '← ↑ → ↓';

/** The text of Enter for each drawing tool: what a click of the crosshair does with it. */
const CLICK_TEXTS = { box: 'shapes.key_click', point: 'shapes.key_click_point', polygon: 'shapes.key_click_vertex', hole: 'shapes.key_click_vertex' };

/** The drawing tool of each project type (what the help names before a tool is picked). */
const TASK_TOOLS = { detection: 'box', keypoints: 'point', segmentation: 'polygon' };

/**
 * The text of Enter for a tool: a click of the crosshair starts or ends a box, places a point or adds a vertex.
 * @param {string} tool The tool.
 * @returns {string} The key of the text.
 */
export const clickText = (tool) => CLICK_TEXTS[/** @type {keyof typeof CLICK_TEXTS} */ (tool)] ?? 'shapes.key_click';

/**
 * The line of the help for keyboard drawing, for the page's own scope: Enter works only with a drawing tool, but the
 * help lists it before one is picked (the scope above lists it once), with the text of the project type's drawing
 * tool. Its text names the arrows that move the crosshair; their own line shows only while a drawing tool is in use,
 * since without one the arrows move the selected shape or go through the queue (#2792). Segmentation adds the keys
 * of its drawing tools, {@link SEGMENTATION_HELP}.
 * @param {string} [task] The project type (default: detection).
 * @returns {import('../../../shell/hotkeys.js').Binding[]} A binding with no key, only listed.
 */
export const drawHelp = (task = 'detection') => [
  { id: 'shapes.help_click', codes: [], label: 'Enter', description: () => t(clickText(TASK_TOOLS[/** @type {keyof typeof TASK_TOOLS} */ (task)] ?? 'box')), handler: () => {} },
  ...(task === 'segmentation' ? SEGMENTATION_HELP : []).map(({ id, label, key, text }) => ({ id, codes: [], label, ...(key ? { listLabel: () => t(key) } : {}), description: () => t(text), handler: () => {} })),
];

/**
 * The lines of the help for the drawing keys of segmentation that their tools read themselves: the polygon being drawn
 * (polygon_editor.js), Segment by click (sam_tool.js) and the brush (brush_tool.js). A mouse gesture has a `key` of
 * the i18n, so the help names it in the language of the page.
 */
const SEGMENTATION_HELP = [
    { id: 'shapes.help_back', label: 'Backspace', text: 'shapes.key_back' },
    { id: 'shapes.help_sam_negative', label: 'Alt + click', key: 'shapes.label_alt_click', text: 'shapes.key_sam_negative' },
    { id: 'shapes.help_sam_box', label: 'Drag', key: 'shapes.label_drag', text: 'shapes.key_sam_box' },
    { id: 'shapes.help_sam_candidates', label: '. / ,', text: 'shapes.key_sam_candidates' },
    { id: 'shapes.help_brush_size', label: '[ / ]', text: 'shapes.key_brush_size' },
    { id: 'shapes.help_brush_line', label: 'Shift + click', key: 'shapes.label_shift_click', text: 'shapes.key_brush_line' },
];

/**
 * Makes the keyboard drawing of a canvas; its scope is active while a drawing tool is in use.
 * @param {object} o What it draws on.
 * @param {{element: HTMLElement, layer: (name: string) => HTMLElement|undefined}} o.canvas The canvas.
 * @param {{register: Function, activate: (scope: string) => () => void}} o.keys The shortcuts of the page.
 * @param {() => string} o.tool The tool now.
 * @param {(text: string) => void} [o.announce] Says a change to a screen reader.
 * @returns {{toolChanged: () => void, shown: () => boolean, at: () => {x: number, y: number}|null}} What to call when
 *   the tool changes, and whether (and where) the crosshair is shown.
 */
export function createKeyDraw({ canvas, keys, tool, announce = () => {} }) {
  /** @type {KeyDrawState} */
  const s = { canvas, tool, announce, at: null, pointer: null, mark: el('div', { class: 'shape-crosshair', 'aria-hidden': 'true' }) };
  /** @type {(() => void)|null} */
  let off = null;
  const raise = () => {
    off?.();
    off = DRAWING_TOOLS.includes(tool()) ? keys.activate(DRAW_SCOPE) : null;
  };
  keys.register(DRAW_SCOPE, drawBindings(s, raise));
  canvas.element.addEventListener('pointermove', (/** @type {PointerEvent} */ event) => {
    if (!event.isTrusted) return;   // the crosshair's own moves
    const frame = frameOf(s);
    if (frame) s.pointer = { x: clamp((event.clientX - frame.left) / frame.width, 0, 1), y: clamp((event.clientY - frame.top) / frame.height, 0, 1) };
    hide(s);
  });
  return {
    toolChanged() {
      if (!DRAWING_TOOLS.includes(tool())) hide(s);
      raise();
    },
    shown: () => s.at !== null,
    at: () => s.at,
  };
}
