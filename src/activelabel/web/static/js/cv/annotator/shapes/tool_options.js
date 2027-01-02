// @ts-check
/* The options of the tool in use, in the line over the image (#4088), as the option strip of Continuous Learning
 * (components/shapes/polygon-dom.js `buildPolygonOptions`, css/label-shapes.css): with Polygon or Hole, "New shape |
 * Cut a hole (M)" and "Snap to edges" (kept in the browser). A tool with no options leaves the strip empty. Snap to
 * edges is a toggle button, not a checkbox, so the keys of the tools still work after a click on it. With Brush or
 * Eraser, the options of the brush (brush_tool.js: size, Smooth strokes, Fill holes). With any other tool, the actions on
 * the polygons side by side, as the strip of Continuous Learning (polygon-dom.js `buildPolygonOptions`: poly-merge,
 * poly-split, poly-clean; #4469, #4489): Merge (J) while two polygons or more are selected, Split (Shift + J) while a
 * polygon in several pieces is selected, Fill holes (Shift + F) while the selected polygon has a hole, and Clean up…
 * while the image has a polygon. In segmentation (a brush or actions given) the strip is a row of its own that stays,
 * empty when nothing shows, as Continuous Learning's "always shown: no jump of the image on a change of tool" (#4491). */
import { el } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';
import { readItem, writeItem } from '../../../shell/storage.js';

/** Where "Snap to edges" is kept in the browser. */
export const SNAP_EDGES_KEY = 'activelabel.snap_edges';
/** The tools whose options are those of the polygon. */
const POLYGON_TOOLS = ['polygon', 'hole'];
/** The tools whose options are those of the brush. */
const BRUSH_TOOLS = ['brush', 'eraser'];
/** The tools whose options take the strip: the actions on the polygons stay away while they are in use (#4469). */
const OWN_OPTIONS = [...BRUSH_TOOLS, 'sam'];
/** The actions on the polygons, in the order of the strip: the key of the name, of the tooltip, the key shown beside the
 * name (none: only in the tooltip) and the shortcut told to assistive technology. */
const PIECES = /** @type {const} */ ([
  ['merge', 'shapes.merge', 'shapes.merge_named', 'J', 'J'],
  ['split', 'shapes.split', 'shapes.split_named', 'Shift + J', 'Shift+J'],
  ['holes', 'shapes.holes_fill', 'shapes.holes_named', null, 'Shift+F'],
  ['clean', 'shapes.clean', 'shapes.clean_hint', null, null],
]);
/** No action on the polygons can act. */
const NO_PIECES = { merge: false, split: false, holes: false, clean: false };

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
 * The buttons of the actions on the polygons that the screen gives, hidden until they can act.
 * @param {{merge?: () => void, split?: () => void, holes?: () => void, clean?: () => void, regions?: boolean}} pieces What
 *   each does (none: no such button) and whether the shapes are the regions of a semantic project (#4492).
 * @returns {Array<[string, HTMLButtonElement]>} Each action and its button, in the order of the strip.
 */
function pieceButtons(pieces) {
  const hintOf = (/** @type {string} */ id, /** @type {string} */ hint) => (id === 'clean' && pieces.regions ? 'shapes.clean_hint_regions' : hint);
  return PIECES.filter(([id]) => pieces[id]).map(([id, text, hint, kbd, keys]) => [id, /** @type {HTMLButtonElement} */ (el('button', {
    type: 'button', class: `btn btn-sm tool-${id}`, hidden: true, title: t(hintOf(id, hint)), 'aria-keyshortcuts': keys, onclick: pieces[id],
  }, t(text), kbd ? el('kbd', { 'aria-hidden': 'true' }, kbd) : null))]);
}

/**
 * Makes the options of the tools.
 * @param {object} o What they work with.
 * @param {(id: string) => void} o.pick Picks a tool (as its key does).
 * @param {{setSnapEdges?: (on: boolean) => void}|null} [o.shapes] The polygon editor ("Snap to edges").
 * @param {{panel: HTMLElement}|null} [o.brush] The brush, whose options show with Brush and Eraser (it shows and hides them).
 * @param {{merge?: () => void, split?: () => void, holes?: () => void, clean: () => void, regions?: boolean}|null} [o.pieces]
 *   The actions on the polygons (#4469, #4489): no such buttons without it, no Merge nor Split without `merge` and
 *   `split` (a semantic region is one per class), no Fill holes without `holes`; `regions`: the tooltip of Clean up
 *   speaks of regions (#4492).
 * @param {import('../../../shell/storage.js').Store} [o.store] Where the choices are kept (default: localStorage).
 * @returns {{element: HTMLElement, setTool: (id: string) => void, snapEdges: () => boolean,
 *   setPieces: (on: {merge?: boolean, split: boolean, holes?: boolean, clean: boolean}) => void}} The strip, what follows
 *   the tool picked, whether Snap to edges is on, and which actions on the polygons can act now (they show with a tool
 *   that has no options of its own).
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
  const buttons = pieces ? pieceButtons(pieces) : [];
  const actions = pieces ? el('div', { class: 'tool-options-group tool-pieces', hidden: true }, ...buttons.map(([, button]) => button)) : null;
  const element = el('div', { class: 'tool-options', role: 'group', 'aria-label': t('shapes.tool_options'), hidden: true }, polygon, brush?.panel ?? null, actions);
  const kept = Boolean(brush || pieces);   // segmentation: the row stays, so the image never moves (#4491)
  element.classList.toggle('is-kept', kept);
  let toolShown = false;
  let tool = '';
  /** @type {Partial<Record<string, boolean>>} */
  let wanted = NO_PIECES;
  const show = () => {
    const on = actions && !OWN_OPTIONS.includes(tool) ? wanted : NO_PIECES;
    for (const [id, button] of buttons) button.hidden = !on[id];
    if (actions) actions.hidden = buttons.every(([, button]) => button.hidden);
    const empty = !toolShown && (!actions || actions.hidden);
    element.classList.toggle('is-empty', empty);
    element.hidden = empty && !kept;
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
