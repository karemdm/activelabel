// @ts-check
/* The view keys of the annotator, as in the Continuous Learning (#1662): Space held drags the image whatever the tool,
   H hides every shape (a tap turns them off or on, a key held shows them again when it is let go), O steps the fill of
   the shapes (0, 20, 35, 70 and 100%, #4082), Tab / Shift + Tab go through the shapes of the image and Esc goes back
   to the Select tool once nothing is drawn or selected. The state is kept on the canvas as `data-shapes`, `data-fill`
   and `--fill`, which the style reads. */
import { isTypingTarget } from '../../shell/hotkeys.js';
import { num, t } from '../../shell/i18n.js';

/** @type {number} A press of H longer than this (ms) is a hold: the shapes come back when the key is let go. */
export const HOLD_MS = 300;

/**
 * Whether a key press comes from the canvas or from no control at all (the page itself), where Tab may take the shapes.
 * @param {KeyboardEvent} event The key press.
 * @returns {boolean} True on the page body or inside the canvas.
 */
export function onCanvas(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return true;
  return target === target.ownerDocument.body || target.closest('.canvas') !== null;
}

/**
 * The shape Tab goes to.
 * @param {number} count How many shapes the image has.
 * @param {number|null} current The selected one, or null.
 * @param {boolean} back Shift + Tab: the one before.
 * @returns {number|null} Its place (round the list), or null when there is none.
 */
export function nextPlace(count, current, back) {
  if (count < 1) return null;
  if (current === null || current < 0 || current >= count) return back ? count - 1 : 0;
  return (current + (back ? -1 : 1) + count) % count;
}

/** The steps of the fill of the shapes, in percent, as in Continuous Learning (#4082): O and the Fill button go round them. */
export const FILL_STEPS = [0, 20, 35, 70, 100];

/**
 * The fill a project type starts with: polygons are filled, boxes are not.
 * @param {string} task The project type.
 * @returns {number} The step, in percent: 0 for detection, 20 for the others.
 */
export const fillAtStart = (task) => (task === 'detection' ? 0 : 20);

/**
 * The next step of the fill, back to none after the last.
 * @param {number} value The step now, in percent.
 * @returns {number} The next step.
 */
export const nextFill = (value) => FILL_STEPS.find((step) => step > value) ?? FILL_STEPS[0];

/**
 * Writes the state on the canvas.
 * @param {object} s The state.
 */
function apply(s) {
  s.canvas.element.dataset.shapes = s.hidden ? 'hidden' : 'shown';
  s.canvas.element.dataset.fill = s.fill ? 'on' : 'off';
  s.canvas.element.style.setProperty('--fill', `${s.fill}%`);   // the style mixes the class colour by it
  s.onFill(s.fill);
}

/**
 * Hides or shows the shapes.
 * @param {object} s The state.
 * @param {boolean} [say] Whether to tell it (a hold let go says nothing: the person sees the shapes again).
 */
function toggleHidden(s, say = true) {
  s.hidden = !s.hidden;
  apply(s);
  s.onHidden(s.hidden);
  if (say) s.announce(t(s.hidden ? 'annotator.shapes_hidden' : 'annotator.shapes_shown'));
}

/**
 * Moves the fill to its next step (O, the Fill button).
 * @param {object} s The state.
 */
function stepFill(s) {
  s.fill = nextFill(s.fill);
  apply(s);
  s.announce(t('annotator.fill_value', { value: num(s.fill) }));
}

/**
 * Turns the pan on or off.
 * @param {object} s The state.
 * @param {boolean} on Whether Space is held.
 */
function setPan(s, on) {
  if (s.panning === on) return;
  s.panning = on;
  s.canvas.setPan(on);
}

/**
 * Selects the next or previous shape and puts the focus on it, so the keys of a selected shape follow.
 * @param {object} s The state.
 * @param {boolean} back Shift + Tab.
 */
function stepShape(s, back) {
  if (s.hidden) return;   // nothing on screen to go to
  const count = s.shapes.labels().length;
  let place = nextPlace(count, s.shapes.selected(), back);
  for (let tries = 1; place !== null && !s.visible(place); tries += 1) place = tries < count ? nextPlace(count, place, back) : null;   // a shape hidden from the Shapes tab is skipped
  if (place === null) return;
  s.shapes.select(place);
  /** @type {HTMLElement|null} */ (s.canvas.element.querySelector(`[data-place="${place}"][tabindex]`))?.focus({ preventScroll: true });
}

/**
 * Space pressed on a shape: the shape is a button, which the shortcuts leave alone for Space, so the pan is taken here.
 * @param {object} s The state.
 * @param {KeyboardEvent} event The key press.
 */
function onSpaceDown(s, event) {
  if (event.code !== 'Space' || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
  if (!s.enabled() || isTypingTarget(event.target) || !(event.target instanceof HTMLElement) || !event.target.closest('.canvas')) return;
  event.preventDefault();
  setPan(s, true);
}

/**
 * A key let go: Space ends the pan, H held long enough shows the shapes again.
 * @param {object} s The state.
 * @param {KeyboardEvent} event The key release.
 */
function onKeyUp(s, event) {
  if (event.code === 'Space') setPan(s, false);
  if (event.code === 'KeyH' && s.pressed) {
    if (s.now() - s.pressed >= HOLD_MS) toggleHidden(s, false);
    s.pressed = 0;
  }
}

/**
 * The bindings of the shapes: H, O, Tab and Esc.
 * @param {object} s The state.
 * @returns {import('../../shell/hotkeys.js').Binding[]} The bindings; none without shapes.
 */
function shapeKeys(s) {
  if (!s.shapes) return [];
  const anyShape = (/** @type {KeyboardEvent} */ e) => onCanvas(e) && s.shapes.labels().length > 0;
  const out = [
    { id: 'annotator.hide', codes: ['KeyH'], label: 'H', description: () => t('annotator.key_hide'), handler: () => { toggleHidden(s); s.pressed = s.now(); } },
    { id: 'annotator.shape_next', codes: ['Tab'], label: 'Tab', listLabel: 'Tab / Shift + Tab', when: anyShape, description: () => t('annotator.key_tab'), handler: () => stepShape(s, false) },
    { id: 'annotator.shape_prev', codes: ['Tab'], shift: true, label: 'Shift + Tab', listLabel: 'Tab / Shift + Tab', when: anyShape, description: () => t('annotator.key_tab'), handler: () => stepShape(s, true) },
    { id: 'annotator.tool_back', codes: ['Escape'], label: 'Esc', when: () => s.tool() !== 'select', description: () => t('annotator.key_tool_back'), handler: () => s.pickTool('select') },
  ];
  if (s.task !== 'keypoints') out.push({ id: 'annotator.fill', codes: ['KeyO'], label: 'O', description: () => t('annotator.key_fill'), handler: () => stepFill(s) });
  return out;
}

/**
 * Makes the view keys of an annotator.
 * @param {object} o What they act on.
 * @param {{element: HTMLElement, setPan: (on: boolean) => void}} o.canvas The canvas.
 * @param {string} o.task The project type (O is not offered for keypoints).
 * @param {{labels: () => unknown[], selected: () => number|null, select: (place: number|null) => void}} [o.shapes] The
 *   shape editor; without it only Space is offered.
 * @param {() => string} [o.tool] The tool now.
 * @param {(id: string) => void} [o.pickTool] Picks a tool.
 * @param {(text: string) => void} [o.announce] Says a change to a screen reader.
 * @param {() => boolean} [o.enabled] Whether the one-key shortcuts are on.
 * @param {Document} [o.doc] The document.
 * @param {() => number} [o.now] The clock (ms).
 * @param {(place: number) => boolean} [o.visible] Whether a shape is on screen (one hidden from the Shapes tab is not):
 *   Tab skips the others.
 * @param {(hidden: boolean) => void} [o.onHidden] Told when every shape is hidden or shown again (H or `toggleHidden`).
 * @param {(value: number) => void} [o.onFill] Told the step of the fill, at the start and after each change (the Fill button).
 * @returns {{bindings: import('../../shell/hotkeys.js').Binding[], hidden: () => boolean, fill: () => number,
 *   stepFill: () => void, toggleHidden: () => void, destroy: () => void}} The bindings to register on the page, the
 *   state, the next step of the fill (as O), the eye of the Shapes tab (as H) and a way to stop listening.
 */
export function createViewKeys(o) {
  const s = {
    canvas: o.canvas, task: o.task, shapes: o.shapes, tool: o.tool || (() => 'select'), pickTool: o.pickTool || (() => {}),
    announce: o.announce || (() => {}), enabled: o.enabled || (() => true), now: o.now || Date.now,
    visible: o.visible || (() => true), onHidden: o.onHidden || (() => {}), onFill: o.onFill || (() => {}),
    hidden: false, fill: fillAtStart(o.task), pressed: 0, panning: false,
  };
  const doc = o.doc || document;
  apply(s);
  const down = (/** @type {KeyboardEvent} */ event) => onSpaceDown(s, event);
  const up = (/** @type {KeyboardEvent} */ event) => onKeyUp(s, event);
  const blur = () => { setPan(s, false); s.pressed = 0; };
  doc.addEventListener('keydown', down, true);
  doc.addEventListener('keyup', up);
  doc.defaultView?.addEventListener('blur', blur);
  const bindings = [
    { id: 'annotator.pan', codes: ['Space'], label: 'Space', listLabel: () => t('annotator.key_space'), description: () => t(s.shapes ? 'annotator.key_pan' : 'annotator.key_pan_image'), handler: () => setPan(s, true) },   // no tool to name in classification
    ...shapeKeys(s),
  ];
  return {
    bindings,
    hidden: () => s.hidden,
    fill: () => s.fill,
    stepFill: () => stepFill(s),
    toggleHidden: () => toggleHidden(s),
    destroy() {
      doc.removeEventListener('keydown', down, true);
      doc.removeEventListener('keyup', up);
      doc.defaultView?.removeEventListener('blur', blur);
      setPan(s, false);
    },
  };
}
