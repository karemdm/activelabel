// @ts-check
/* The tools of the shape layer (#1423) and their keys. A tool is an entry of TOOLS (its id, key and name); the tool
 * column of the annotator lists them and a key picks one. Select (V), Box (B, detection), Point (P, keypoints), Polygon (P, segmentation) and Hole (M, segmentation: a ring
 * cut out of a polygon, #1663; M again goes back to Polygon) and Segment by click (S, segmentation, #1666: sam_tool.js), Brush (R) and Eraser (E) (segmentation, #1664: brush_tool.js); a drawing tool is added as a new
 * entry plus the module that handles its pointer (box: shape_draw.js; point: point_editor.js; polygon: polygon_draw.js). While a shape is selected the scope `shapes` is active, on top of
 * the annotator's keys: the arrows nudge the shape (Shift: 10 pixels), Ctrl + the arrows resize a box from its bottom
 * right corner (#2059), Ctrl+D copies it, Delete takes it away and Esc lets it go; with
 * nothing selected the arrows go back to moving through the queue. Pan (every type, as in Continuous Learning) has no
 * letter: holding Space does the same with any tool. As in Continuous Learning, the column of a segmentation project
 * holds only tools (V P R E S, Pan): Hole (M) is not on it, it is "Cut a hole" in the options of the polygon tool
 * (tool_options.js, #4088), and its key still picks it. */
import { el, icon } from '../../../shell/dom.js';
import { t } from '../../../shell/i18n.js';

/** The scope of the keys that act on the selected shape. */
export const SHAPES_SCOPE = 'shapes';
/** Pixels an arrow key moves a shape with Shift held. */
export const BIG_STEP = 10;
/** How the help lists Ctrl + the arrows (one line for the four, Shift included in its text). */
export const RESIZE_LIST = 'Ctrl / ⌘ + ← ↑ → ↓';
/** How the help lists the arrows that move a shape: one line for the four, Shift included in its text (#3104). */
export const NUDGE_LIST = '← ↑ → ↓';
/** How the help lists Ctrl+D, as the other Ctrl or Command shortcuts (hotkeys.js `labelOf`). */
export const DUPLICATE_LIST = 'Ctrl / ⌘ + D';
/** How the help lists Delete, which Backspace does too, as in Continuous Learning ("Backspace or Delete"). */
export const DELETE_LIST = 'Del / Backspace';
/** How the help lists Shift + Delete (the whole pose or polygon), written as the other Shift keys (Shift + H, Shift + Enter). */
export const DELETE_WHOLE_LIST = 'Shift + Del';

/**
 * A tool of the shape layer: its id, key, the letter of the key (none for Pan), the key of the caption under the icon of a tool with no letter (Pan: Space, #3172), the key of its name, its icon and the
 * types it is for.
 * @typedef {{id: string, code?: string, label?: string, hint?: string, text: string, icon: string, tasks?: string[], rail?: boolean}} Tool
 *   `rail: false`: a mode of another tool, picked by its key and in the tool options, with no button on the column.
 */

/** @type {Tool[]} The tools, in the order of the column. */
export const TOOLS = [
  { id: 'select', code: 'KeyV', label: 'V', text: 'shapes.tool_select', icon: 'pointer' },
  { id: 'box', code: 'KeyB', label: 'B', text: 'shapes.tool_box', icon: 'box', tasks: ['detection'] },
  { id: 'point', code: 'KeyP', label: 'P', text: 'shapes.tool_point', icon: 'point', tasks: ['keypoints'] },
  { id: 'polygon', code: 'KeyP', label: 'P', text: 'shapes.tool_polygon', icon: 'polygon', tasks: ['segmentation'] },
  { id: 'hole', code: 'KeyM', label: 'M', text: 'shapes.tool_hole', icon: 'hole', tasks: ['segmentation'], rail: false },
  { id: 'brush', code: 'KeyR', label: 'R', text: 'shapes.tool_brush', icon: 'brush', tasks: ['segmentation'] },
  { id: 'eraser', code: 'KeyE', label: 'E', text: 'shapes.tool_eraser', icon: 'eraser', tasks: ['segmentation'] },
  { id: 'sam', code: 'KeyS', label: 'S', text: 'shapes.tool_sam', icon: 'wand', tasks: ['segmentation'] },
  { id: 'pan', text: 'shapes.tool_pan', hint: 'shapes.tool_pan_key', icon: 'hand' },
];

/** The tool whose button stands for a tool with no button of its own. */
const MODE_OF = /** @type {Record<string, string>} */ ({ hole: 'polygon' });

/**
 * The tools of a project type (the ones with no `tasks` are for every type).
 * @param {string} task The project type.
 * @returns {Tool[]} The tools, in the order of the column.
 */
export const toolsFor = (task) => TOOLS.filter((tool) => !tool.tasks || tool.tasks.includes(task));

/**
 * The tool column: each tool is its icon with the letter of its key in the corner (#2081); the name and the key are
 * its tooltip and its accessible name.
 * @param {object} o The tool in use, what a click does, the tools and what ends the column.
 * @param {string} o.current The id of the tool in use.
 * @param {(id: string) => void} o.onPick Runs with the id of the tool a click picks.
 * @param {Tool[]} [o.tools] The tools (default: {@link TOOLS}).
 * @param {HTMLElement[]} [o.end] What ends the column (the view adjustments).
 * @param {{setTool: (id: string) => void}} [o.options] The options of the tools (tool_options.js), told each tool picked.
 * @returns {{element: HTMLElement, setCurrent: (id: string) => void}} The column and its update (a tool with no button
 *   presses the one of the tool it is a mode of: Hole presses Polygon).
 */
export function toolBar({ current, onPick, tools = TOOLS, end = [], options }) {
  const buttons = tools.filter((tool) => tool.rail !== false).map((tool) => el('button', {
    type: 'button', class: 'shape-tool', 'data-tool': tool.id, 'aria-label': tool.label ? `${tool.label} ${t(tool.text)}` : t(tool.text), 'aria-keyshortcuts': tool.label ?? null, 'aria-pressed': String(tool.id === current), title: tool.label ? `${t(tool.text)} (${tool.label})` : t(tool.text),
    onclick: () => onPick(tool.id),
  }, icon(tool.icon, 20), tool.label || tool.hint ? el('span', { class: 'shape-tool-key', 'aria-hidden': 'true' }, tool.label ?? t(String(tool.hint))) : null));
  return {
    element: el('nav', { class: 'shape-tools', 'aria-label': t('shapes.tools') }, ...buttons, ...(end.length && buttons.length ? [el('span', { class: 'shape-tools-sep', 'aria-hidden': 'true' })] : []), ...end),
    setCurrent(id) {
      const shown = MODE_OF[id] ?? id;
      for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.tool === shown));
      options?.setTool(id);
    },
  };
}

/**
 * The keys that pick a tool (in the annotator's own scope).
 * @param {(id: string) => void} onPick What a key does.
 * @param {Tool[]} [tools] The tools (default: {@link TOOLS}).
 * @returns {import('../../../shell/hotkeys.js').Binding[]} One binding per tool with a key (Pan has none).
 */
export const toolBindings = (onPick, tools = TOOLS) => tools.filter((tool) => tool.code).map((tool) => ({
  id: `shapes.tool.${tool.id}`, codes: [String(tool.code)], label: tool.label, description: () => t(tool.text), handler: () => onPick(tool.id),
}));

/**
 * The keys that act on the selected shape.
 * @param {{nudge: (px: number, py: number) => boolean, resize?: (px: number, py: number) => boolean, remove: () => boolean, duplicate?: () => boolean, select: (place: number|null) => void,
 *   toggleVisible?: () => boolean, skip?: () => boolean, removePose?: () => boolean, insertVertex?: () => boolean,
 *   fitBox?: () => boolean}} editor
 *   The shape editor.
 * @param {{remove?: boolean}} [o] `remove: false` leaves Delete to the page (the review rejects with it).
 * @returns {import('../../../shell/hotkeys.js').Binding[]} The bindings.
 */
export function shapeBindings(editor, { remove = true } = {}) {
  const arrows = [['ArrowLeft', -1, 0, '←'], ['ArrowRight', 1, 0, '→'], ['ArrowUp', 0, -1, '↑'], ['ArrowDown', 0, 1, '↓']];
  const nudges = arrows.flatMap(([code, x, y, arrow]) => [false, true].map((shift) => {
    const step = shift ? BIG_STEP : 1;
    return {
      id: `shapes.nudge.${code}${shift ? '.big' : ''}`, codes: [String(code)], shift, repeat: true, label: `${shift ? 'Shift + ' : ''}${arrow}`,
      listLabel: shift ? '' : NUDGE_LIST, description: () => t(shift ? 'shapes.key_nudge_big' : 'shapes.key_nudge'), handler: () => { editor.nudge(Number(x) * step, Number(y) * step); },
    };
  }));
  const resizes = editor.resize ? arrows.flatMap(([code, x, y, arrow]) => [false, true].map((shift) => {
    const step = shift ? BIG_STEP : 1;
    return {
      id: `shapes.resize.${code}${shift ? '.big' : ''}`, codes: [String(code)], mod: true, shift, repeat: true, label: `Ctrl / ⌘ + ${shift ? 'Shift + ' : ''}${arrow}`,
      listLabel: shift ? '' : RESIZE_LIST, description: () => t('shapes.key_resize'), handler: () => { editor.resize?.(Number(x) * step, Number(y) * step); },
    };
  })) : [];
  const out = [...nudges, ...resizes,
    { id: 'shapes.duplicate', codes: ['KeyD'], mod: true, description: () => t('shapes.key_duplicate'), handler: () => { editor.duplicate?.(); } }, { id: 'shapes.deselect', codes: ['Escape'], label: 'Esc', description: () => t('shapes.key_deselect'), handler: () => editor.select(null) }];
  // Shift + H: H alone hides every shape, as in the Continuous Learning (#1662)
  if (editor.toggleVisible) out.push({ id: 'shapes.visibility', codes: ['KeyH'], shift: true, label: 'Shift + H', description: () => t('shapes.key_visibility'), handler: () => { editor.toggleVisible?.(); } });
  if (editor.fitBox) out.push({ id: 'shapes.fit_box', codes: ['KeyB'], shift: true, label: 'Shift + B', description: () => t('shapes.key_fit_box'), handler: () => { editor.fitBox?.(); } });
  if (editor.skip) out.push({ id: 'shapes.skip', codes: ['KeyN'], label: 'N', description: () => t('shapes.key_skip'), handler: () => { editor.skip?.(); } });
  if (editor.insertVertex) out.push({ id: 'shapes.insert_vertex', codes: ['KeyI'], label: 'I', description: () => t('shapes.key_insert'), handler: () => { editor.insertVertex?.(); } });
  const parts = editor.insertVertex ? 'polygon' : 'pose';   // the polygon editor adds vertices, the keypoint one has none
  if (editor.removePose && remove) out.push({ id: 'shapes.delete_pose', codes: ['Delete', 'Backspace'], shift: true, label: DELETE_WHOLE_LIST, description: () => t(`shapes.key_delete_whole_${parts}`), handler: () => { editor.removePose?.(); } });
  if (remove) out.push({ id: 'shapes.delete', codes: ['Delete', 'Backspace'], label: DELETE_LIST, description: () => t(editor.removePose ? `shapes.key_delete_part_${parts}` : 'shapes.key_delete'), handler: () => { editor.remove(); } });
  return out;
}

/**
 * The lines of the help for the keys of a selected shape, for the page's own scope: they work only once a shape is
 * selected, but the help lists them before (#2792), as Continuous Learning does; the `shapes` scope above lists each of
 * them once while a shape is selected.
 * @param {string} task The project type (detection: Ctrl + the arrows resize the box; segmentation and keypoints have
 *   keys of their own, {@link TASK_HELP}).
 * @returns {import('../../../shell/hotkeys.js').Binding[]} Bindings with no key, only listed.
 */
export const shapeHelp = (task) => [
  { id: 'annotator.nudge', label: NUDGE_LIST, text: 'shapes.key_nudge' },
  ...(task === 'detection' ? [{ id: 'annotator.resize', label: RESIZE_LIST, text: 'shapes.key_resize' }] : []),
  { id: 'annotator.duplicate', label: DUPLICATE_LIST, text: 'shapes.key_duplicate' },
  ...(TASK_HELP[task] ?? []),
].map(({ id, label, text }) => ({ id, codes: [], label, description: () => t(text), handler: () => {} }));

/**
 * The lines of the help that only one project type has: the keys of a selected polygon or pose, listed before one is
 * selected, as the others. The labels are those of the `shapes` scope, so a selected shape lists each key once.
 * @type {Record<string, Array<{id: string, label: string, text: string}>>}
 */
const TASK_HELP = {
  segmentation: [
    { id: 'shapes.insert_vertex', label: 'I', text: 'shapes.key_insert' },
    { id: 'shapes.delete_pose', label: DELETE_WHOLE_LIST, text: 'shapes.key_delete_whole_polygon' },
  ],
  keypoints: [
    { id: 'shapes.help_skip', label: 'N', text: 'shapes.key_skip' },
    { id: 'shapes.visibility', label: 'Shift + H', text: 'shapes.key_visibility' },
    { id: 'shapes.fit_box', label: 'Shift + B', text: 'shapes.key_fit_box' },
    { id: 'shapes.delete_pose', label: DELETE_WHOLE_LIST, text: 'shapes.key_delete_whole_pose' },
  ],
};

/**
 * Makes the `shapes` scope follow the selection: active while a shape is selected, off otherwise.
 * @param {{register: Function, activate: (scope: string) => () => void}} keys The shortcuts of the page.
 * @param {Parameters<typeof shapeBindings>[0]} editor The shape editor.
 * @param {{remove?: boolean}} [o] As for {@link shapeBindings}.
 * @returns {(place: number|null) => void} What to call when the selection changes.
 */
export function followSelection(keys, editor, o = {}) {
  keys.register(SHAPES_SCOPE, shapeBindings(editor, o));
  /** @type {(() => void)|null} */
  let off = null;
  return (place) => {
    if (place !== null && !off) off = keys.activate(SHAPES_SCOPE);
    else if (place === null && off) { off(); off = null; }
  };
}
