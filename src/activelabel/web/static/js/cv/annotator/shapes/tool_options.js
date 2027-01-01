// @ts-check
/* The options of the tool in use, in the line over the image (#4088), as the option strip of Continuous Learning
 * (components/shapes/polygon-dom.js `buildPolygonOptions`, css/label-shapes.css): with Polygon or Hole, "New shape |
 * Cut a hole (M)" and "Snap to edges" (kept in the browser). A tool with no options leaves the strip empty. Snap to
 * edges is a toggle button, not a checkbox, so the keys of the tools still work after a click on it. With Brush or
 * Eraser, the options of the brush (brush_tool.js: size, Smooth strokes, Fill holes). With any other tool, as the strip
 * of Continuous Learning (polygon-dom.js, mask-actions.js, #4469): Split (Shift + J) while a polygon in several pieces is
 * selected, and Clean up… while the image has a polygon. */
import { el } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { readItem, writeItem } from '../../../shell/storage.js';

/** Where "Snap to edges" is kept in the browser. */
export const SNAP_EDGES_KEY = 'activelabel.snap_edges';
/** The tools whose options are those of the polygon. */
const POLYGON_TOOLS = ['polygon', 'hole'];
/** The tools whose options are those of the brush. */
const BRUSH_TOOLS = ['brush', 'eraser'];
/** The tools whose options take the strip: Split and Clean up stay away while they are in use (#4469). */
const OWN_OPTIONS = [...BRUSH_TOOLS, 'sam'];

/**
 * One button of "New shape | Cut a hole": the tool it picks, pressed while that tool is in use.
 * @param {string} id The tool (`polygon` or `hole`).
 * @param {string} text The key of its name.
 * @param {string} hint The key of its tooltip.
 * @param {(id: string) => void} pick Picks a tool.
 * @param {string|null} key The letter of its key, shown small beside the name, or null.
 * @returns {HTMLButtonElement} The button.
 */
function modeButton(id, text, hint, pick, key) {
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'tool-mode', 'data-tool': id, 'aria-pressed': 'false', title: t(hint), 'aria-keyshortcuts': key, onclick: () => pick(id) },
    t(text), key ? el('kbd', { 'aria-hidden': 'true' }, key) : null));
}

/**
 * Makes the options of the tools.
 * @param {object} o What they work with.
 * @param {(id: string) => void} o.pick Picks a tool (as its key does).
 * @param {{setSnapEdges?: (on: boolean) => void}|null} [o.shapes] The polygon editor ("Snap to edges").
 * @param {{panel: HTMLElement}|null} [o.brush] The brush, whose options show with Brush and Eraser (it shows and hides them).
 * @param {{split?: () => void, clean: () => void}|null} [o.pieces] Split and Clean up of the polygons (#4469): no
 *   such buttons without it, no Split without `split` (a semantic region is one per class).
 * @param {import('../../../shell/storage.js').Store} [o.store] Where the choices are kept (default: localStorage).
 * @returns {{element: HTMLElement, setTool: (id: string) => void, snapEdges: () => boolean,
 *   setPieces: (on: {split: boolean, clean: boolean}) => void}} The strip, what follows the tool picked, whether Snap to
 *   edges is on, and which of Split and Clean up can act now (they show with a tool that has no options of its own).
 */
export function createToolOptions({ pick, shapes = null, brush = null, pieces = null, store = undefined }) {
  const add = modeButton('polygon', 'shapes.mode_add', 'shapes.mode_add_hint', pick, null);
  const cut = modeButton('hole', 'shapes.mode_cut', 'shapes.mode_cut_hint', pick, 'M');
  let snapOn = readItem(SNAP_EDGES_KEY, '0', store) === '1';
  shapes?.setSnapEdges?.(snapOn);
  const snap = el('button', { type: 'button', class: 'tool-option tool-snap', 'aria-pressed': String(snapOn), title: t('shapes.snap_edges_hint') }, t('shapes.snap_edges'));
  snap.addEventListener('click', () => {
    snapOn = !snapOn;
    snap.setAttribute('aria-pressed', String(snapOn));
    writeItem(SNAP_EDGES_KEY, snapOn ? '1' : '0', store);
    shapes?.setSnapEdges?.(snapOn);
  });
  const polygon = el('div', { class: 'tool-options-group', hidden: true },
    el('div', { class: 'tool-modes', role: 'group', 'aria-label': t('shapes.tool_polygon') }, add, cut), snap);
  const split = pieces?.split ? el('button', { type: 'button', class: 'btn btn-sm tool-split', hidden: true, title: t('shapes.split_named'), 'aria-keyshortcuts': 'Shift+J', onclick: pieces.split }, t('shapes.split')) : null;
  const clean = pieces ? el('button', { type: 'button', class: 'btn btn-sm tool-clean', hidden: true, title: t('shapes.clean_hint'), onclick: pieces.clean }, t('shapes.clean')) : null;
  const actions = pieces ? el('div', { class: 'tool-options-group tool-pieces', hidden: true }, split, clean) : null;
  const element = el('div', { class: 'tool-options', role: 'group', 'aria-label': t('shapes.tool_options'), hidden: true }, polygon, brush?.panel ?? null, actions);
  let toolShown = false;
  let tool = '';
  let wanted = { split: false, clean: false };
  const show = () => {
    const on = actions && !OWN_OPTIONS.includes(tool) ? wanted : { split: false, clean: false };
    if (split) split.hidden = !on.split;
    if (clean) clean.hidden = !on.clean;
    if (actions) actions.hidden = !on.split && !on.clean;
    element.hidden = !toolShown && (!actions || actions.hidden);
  };
  return {
    element,
    setTool(id) {
      const onPolygon = POLYGON_TOOLS.includes(id);
      polygon.hidden = !onPolygon;
      add.setAttribute('aria-pressed', String(id === 'polygon'));
      cut.setAttribute('aria-pressed', String(id === 'hole'));
      toolShown = onPolygon || Boolean(brush && BRUSH_TOOLS.includes(id));
      tool = id;
      show();
    },
    snapEdges: () => snapOn,
    setPieces(on) {
      wanted = on;
      show();
    },
  };
}
