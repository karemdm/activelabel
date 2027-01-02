// @ts-check
/* The shape layers and the tool column of the annotator (pages/annotator.js wires them): the boxes of a detection
 * project, the poses of a keypoints project, the polygons of a segmentation project with Segment by click and the
 * Brush, the tool column ended by the view adjustments, and the tool picked. */
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { isPrediction } from '../common/labels.js';
import { segModeOf } from '../common/seg_mode.js';
import { saveShapes } from './annotator_complete.js';
import { cleanNow, currentClass, drawShapes, mergeNow, selectBox, splitNow } from './annotator_shapes.js';
import { createImageTune } from './image_tune.js';
import { createBrushTool } from './shapes/brush_tool.js';
import { createPointEditor } from './shapes/point_editor.js';
import { createPolygonEditor } from './shapes/polygon_editor.js';
import { samApi } from './shapes/sam_api.js';
import { createSamTool } from './shapes/sam_tool.js';
import { createShapeEditor } from './shapes/shape_editor.js';
import { createToolOptions } from './shapes/tool_options.js';
import { toolBar, toolsFor } from './shapes/tools.js';

/**
 * The shape layer of a detection project: the boxes on the canvas and the tool column.
 * @param {any} a The state of the screen.
 */
export function addShapes(a) {
  a.shapes = createShapeEditor({ canvas: a.canvas, classes: a.project.classes, colors: () => a.project.class_colors, onChange: (labels, id) => { if (id) { a.copy?.edited(); saveShapes(a, a.items[a.at], id, labels); } drawShapes(a); }, onSelect: (place) => selectBox(a, place), currentClass: () => currentClass(a) });
  addTools(a);
}

/**
 * The shape layer of a keypoints project: the poses on the canvas and the tool column.
 * @param {any} a The state of the screen.
 */
export function addPoints(a) {
  const { keypoint_names: names = [], keypoint_skeleton: skeleton = [] } = a.project;
  a.shapes = createPointEditor({ canvas: a.canvas, classes: a.project.classes, colors: () => a.project.class_colors, names, skeleton, onChange: (labels, id) => { if (id) { a.copy?.edited(); saveShapes(a, a.items[a.at], id, labels); } drawShapes(a); }, onSelect: (place) => selectBox(a, place), currentClass: () => currentClass(a) });
  addTools(a);
}

/**
 * The shape layer of a segmentation project: the polygons on the canvas and the tool column.
 * @param {any} a The state of the screen.
 */
export function addPolygons(a) {
  a.canMerge = segModeOf(a.project) !== 'semantic';   // a semantic region is one per class already
  a.shapes = createPolygonEditor({ canvas: a.canvas, classes: a.project.classes, colors: () => a.project.class_colors, semantic: !a.canMerge, onCut: () => pickTool(a, 'polygon'), onChange: (labels, id) => { if (id) { a.copy?.edited(); saveShapes(a, a.items[a.at], id, labels); } drawShapes(a); }, onSelect: (place) => selectBox(a, place), currentClass: () => currentClass(a) });
  a.sam = createSamTool({
    canvas: a.canvas, api: samApi(a.project.id), image: () => a.items[a.at]?.id ?? null, upcoming: () => a.items.slice(a.at + 1).map((i) => i.id),
    currentClass: () => currentClass(a), labels: () => a.shapes.labels(), commit: (labels, place) => { a.shapes.add(labels); if (place !== undefined) a.shapes.select(place); },
    target: () => suggestionAt(a.shapes),
    loading: (on) => samLoading(a, on), nextReady: (on) => a.float?.setNextReady(on),
  });
  a.brush = createBrushTool({
    canvas: a.canvas, api: samApi(a.project.id), image: () => a.items[a.at]?.id ?? null, size: () => (a.items[a.at]?.width ? a.items[a.at] : null),
    labels: () => a.shapes.labels(), selected: () => a.shapes.selected(), editable: () => a.shapes.editable(), currentClass: () => currentClass(a),
    commit: (labels, last) => { a.shapes.add(labels); a.shapes.select(last); },
  });
  a.pieces = {   // the actions on the polygons side by side in the strip over the image (#4469, #4489)
    merge: a.canMerge ? () => { mergeNow(a); } : undefined, split: a.canMerge ? () => { splitNow(a); } : undefined,
    holes: () => { a.brush.fillHoles(); }, clean: () => { cleanNow(a); }, regions: !a.canMerge,
  };
  window.addEventListener('pagehide', () => { a.sam.close(); leave(a); });
  window.addEventListener('beforeunload', (event) => { if (a.session.unsaved()) event.preventDefault(); });
  addTools(a);
  pickTool(a, 'polygon');   // the first tool of a segmentation project, as in Continuous Learning (#4088)
}

/**
 * The model's suggestion selected on the canvas, which Segment by click refines when it is picked (#1674).
 * @param {any} shapes The polygon layer.
 * @returns {{place: number, label: any}|null} The suggestion and its place, or null when none is selected.
 */
export function suggestionAt(shapes) {
  const place = shapes.selected();
  const label = place === null || place === undefined ? null : shapes.labels()[place];
  return label && isPrediction(label) ? { place, label } : null;
}

/**
 * The tool column of the project type, ended by the view adjustments (brightness and contrast) as in Continuous Learning.
 * @param {object} a The annotator.
 * @param {import('./shapes/tools.js').Tool[]} [tools] The tools (default: those of the project type).
 */
export function addTools(a, tools = toolsFor(a.project.task)) {
  const adjust = el('button', { type: 'button', class: 'shape-tool annot-tune-btn', 'aria-pressed': 'false', 'aria-label': t('annotator.tune_open'), title: t('annotator.tune_open'), onclick: () => a.tune.toggle() }, icon('sliders', 20));
  a.tune = createImageTune({ projectId: a.project.id, target: a.canvas.element, onToggle: (open) => adjust.setAttribute('aria-pressed', String(open)), onAdjusted: (on) => adjust.classList.toggle('is-adjusted', on) });
  a.options = createToolOptions({ pick: (id) => pickTool(a, id), shapes: a.shapes, brush: a.brush, pieces: a.pieces ?? null });   // over the image: the options of the tool in use (#4088)
  a.tools = toolBar({ current: 'select', tools, onPick: (id) => pickTool(a, id), end: [adjust], options: a.options });
}

/**
 * The S button while the decoder of Segment by click loads (#3411): busy, with the reason in its title.
 * @param {any} a The state of the screen.
 * @param {boolean} on Whether the decoder is loading now.
 */
function samLoading(a, on) {
  const button = a.tools?.element.querySelector('[data-tool="sam"]');
  if (!button) return;
  button.classList.toggle('is-loading', on);
  button.setAttribute('aria-busy', String(on));
  button.title = on ? t('shapes.sam_loading') : `${t('shapes.tool_sam')} (S)`;
}

/**
 * A tool picked (by a click or its key): the column and the shape layer follow; the Hole tool picked again goes back to Polygon.
 * @param {any} a The state of the screen.
 * @param {string} id The tool picked (select, pan, polygon, hole, sam, brush, eraser, box, point...).
 */
export function pickTool(a, id) {
  a.tool = id === 'hole' && a.tool === 'hole' ? 'polygon' : id;
  id = a.tool;
  a.tools.setCurrent(id);
  a.canvas.setPanTool(id === 'pan');   // Pan: a press drags the image, the shapes stay as they are
  a.shapes.setTool(id === 'pan' ? 'select' : id);
  a.sam?.setOn(id === 'sam');
  a.brush?.setTool(id);
  a.keyDraw?.toolChanged();
  drawShapes(a);   // the strip of an image with no shape says what the tool does (#3524)
}

/**
 * The page goes: the change being made is saved, and the saves are sent so that they finish without the page.
 * @param {any} a The state of the screen.
 */
export function leave(a) {
  a.session.leave();
  a.shapes?.flush();
}
