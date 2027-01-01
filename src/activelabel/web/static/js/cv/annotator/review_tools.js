// @ts-check
/* The tool column of the review of pre-annotations (#3566): the column of the labeling screen, so a box, polygon or
 * pose the model missed is drawn on the image under review and saved as the person's; Segment by click (S) refines the
 * suggestion selected (#1674). pages/annotator_review.js makes the state `a` and wires these to it. */
import { samApi } from './shapes/sam_api.js';
import { toolBar, toolsFor } from './shapes/tools.js';
import { createToolOptions } from './shapes/tool_options.js';
import { createBrushTool } from './shapes/brush_tool.js';
import { pendingIndexes } from './review_queue.js';

/**
 * Turns Segment by click on or off; the canvas stops taking the presses of the shapes while it is on, and the
 * decision bar steps aside, so only the tool's own Keep (Enter) shows (#2770).
 * @param {any} a The state of the screen.
 * @param {boolean} on Whether the tool is on.
 */
export function toggleSam(a, on) {
  if (!a.sam || on === a.sam.state.on) return;
  a.sam.setOn(on);
  a.decide.element.hidden = on || !pendingIndexes(a.labels).length;
  if (!on && a.tool === 'sam') pickTool(a, 'select');
  else if (on && a.tool !== 'sam') pickTool(a, 'sam');
}

/**
 * The tool column of the review, the one of the labeling screen (#3566): with a drawing tool a shape the model missed
 * is drawn on the image under review; Segment by click (S) refines the suggestion selected.
 * @param {any} a The state of the screen.
 */
export function addTools(a) {
  a.tool = 'select';
  if (a.project.task === 'segmentation') {
    a.brush = createBrushTool({
      canvas: a.canvas, api: samApi(a.project.id), image: () => a.items[a.at]?.id ?? null, size: () => (a.items[a.at]?.width ? a.items[a.at] : null),
      labels: () => a.shapes.labels(), selected: () => a.shapes.selected(), editable: () => a.shapes.editable(), currentClass: () => a.drawClass ?? a.project.classes[0] ?? null,
      commit: (/** @type {any[]} */ labels, /** @type {number} */ last) => { a.shapes.add(labels); a.shapes.select(last); },
    });
  }
  a.options = createToolOptions({ pick: (id) => pickTool(a, id), shapes: a.shapes, brush: a.brush });   // over the image, as on the labeling screen (#4088)
  a.tools = toolBar({ current: 'select', tools: toolsFor(a.project.task), onPick: (id) => pickTool(a, id), options: a.options });
}

/**
 * A tool picked (by a click or its key): the column, the shape layer and Segment by click follow; the Hole tool picked
 * again goes back to Polygon, as on the labeling screen.
 * @param {any} a The state of the screen.
 * @param {string} id The tool picked (select, pan, box, point, polygon, hole, sam, brush, eraser).
 */
export function pickTool(a, id) {
  const tool = id === 'hole' && a.tool === 'hole' ? 'polygon' : id;
  a.tool = tool;
  if (a.sam && (tool === 'sam') !== a.sam.state.on) toggleSam(a, tool === 'sam');
  a.tools?.setCurrent(tool);
  a.canvas.setPanTool(tool === 'pan');   // Pan: a press drags the image, the shapes stay as they are
  a.shapes.setTool(tool === 'pan' ? 'select' : tool);
  a.brush?.setTool(tool);
}

/**
 * Delete: a shape of the person selected, drawn here or accepted, is taken away, as on the labeling screen (#3566); a
 * suggestion is answered with X, never with Delete (#4073).
 * @param {any} a The state of the screen.
 */
export function removeOwn(a) {
  if (a.selected !== null && a.labels[a.selected] && !pendingIndexes(a.labels).includes(a.selected)) a.shapes.remove();
}
