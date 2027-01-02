// @ts-check
/* The Shapes tab of the annotator and what follows a shape selected (pages/annotator.js wires it): the rows of the
 * shapes of the image, the eye of a row, the attributes of the selected shape, the class list showing the class the
 * next shape gets (#4087, as the Label side panel of Continuous Learning), merging, splitting, cleaning up and deleting. */
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { classColour } from '../common/class_colors.js';
import { imageState } from './annotator_complete.js';
import { shapeRows } from './shape_list.js';
import { attributeForm, withAttribute } from './shape_attributes.js';
import { samApi } from './shapes/sam_api.js';
import { mergeSelected } from './shapes/polygon_merge.js';
import { openCleanUp } from './shapes/polygon_clean.js';
import { canSplit, cleanTargets, withSplit } from './shapes/polygon_pieces.js';

/**
 * The class a new shape gets: the one picked last, else the first of the project.
 * @param {any} a The state of the screen.
 * @returns {string|null} The class, or null when the project has none.
 */
export function currentClass(a) {
  return a.cls ?? a.project.classes[0] ?? null;
}

/**
 * Draws the Shapes tab again: the rows of the shapes of the image now and the one selected; the class list marks the
 * class the next shape gets.
 * @param {any} a The state of the screen.
 */
export function drawShapes(a) {
  if (!a.list) return;
  const item = a.items[a.at];
  a.float?.setSelection(a.shapes.selected() !== null && a.shapes.editable());
  if (a.pieces) a.options?.setPieces(piecesShown(a));
  const rows = shapeRows(a.project.task, a.shapes.labels(), item?.width ? item : null);
  a.hide.sync(`${item?.id ?? ''}|${a.shapes.labels().length}`, rows);   // another image or a shape added or removed: every shape shown again
  a.list.update(rows, a.shapes.selected(), { hidden: a.hide.places(), all: a.view?.hidden() ?? false });
  a.list.setDetails(selectedAttributes(a));
  a.tracks?.show();   // the Track of the selected box on a frame of a video, and its keyframes on the ruler (#4362)
  a.panel.refresh();
  const now = imageState(item, a.copy?.waiting() ? [] : a.shapes.labels());   // a copy that waits is not the image's yet: the strip says only the shapes kept (#4080)
  a.now = now;   // a change of the shapes reads it: an image not annotated yet stays in progress (#3563)
  const cls = currentClass(a);
  a.picker?.setCurrent(cls);   // the class the next shape gets is always marked in the list (#4087)
  a.state.set({ ...now, how: { tool: a.tool, task: a.project.task, cls, color: cls ? classColour(a.project, cls).color : '' } });
  a.complete?.set(now.state, a.loaded === item?.id);   // not before the labels of the image are read: they could be there
  a.copy?.refresh();   // Copy previous: off while the image has shapes or is read (#4080)
  a.geo?.refresh(item && a.loaded === item.id ? item.id : null, item?.width ? item : null);   // geometry checks of the image (#4079)
}

/**
 * A row of the Shapes tab chosen: a shape hidden from the tab comes back, since a selected shape is always on screen.
 * @param {any} a The state of the screen.
 * @param {number} place The place of the shape in the labels of the image.
 */
export function selectRow(a, place) {
  if (a.hide.isHidden(place)) a.hide.show(place);
  a.shapes.select(place);
  drawShapes(a);
}

/**
 * The eye of a row pressed (with Shift: only its class is shown); a selected shape that goes out of sight is let go.
 * @param {any} a The state of the screen.
 * @param {number} place The place of the shape in the labels of the image.
 * @param {boolean} alone Whether Shift was held: only the class of the row stays shown.
 */
export function pressEye(a, place, alone) {
  a.hide.eye(place, alone);
  const selected = a.shapes.selected();
  if (selected !== null && a.hide.isHidden(selected)) a.shapes.select(null);
  drawShapes(a);
}

/**
 * What the Shapes tab shows under the list for the selected shape: its attributes (#1667) and, for a pose whose box was adjusted by hand, "Fit to points" (#3373); null when there is nothing.
 * @param {any} a The state of the screen.
 * @returns {HTMLElement|null} The form of the attributes (with "Fit to points" for a pose), or null when no shape is selected.
 */
export function selectedAttributes(a) {
  const place = a.shapes.selected();
  const label = place === null ? null : a.shapes.labels()[place];
  if (!label) return null;
  const form = attributeForm({ specs: a.project.attributes, label, editable: a.shapes.editable(), onChange: (spec, value) => a.shapes.replace(withAttribute(a.shapes.labels(), place, spec, value)) });
  if (!a.shapes.boxFixed?.() || !a.shapes.editable()) return form;
  const fit = el('div', { class: 'annot-pose-fixed' }, el('span', {}, t('shapes.box_fixed')),
    el('button', { type: 'button', class: 'btn small', title: t('shapes.fit_box_named'), 'aria-keyshortcuts': 'Shift+B', onclick: () => { a.shapes.fitBox?.(); a.canvas.element.focus?.({ preventScroll: true }); } }, t('shapes.fit_box')));
  return el('div', { 'data-key': `${form?.dataset.key ?? ''}|fixed` }, form, fit);   // a pose box adjusted by hand (#3373)
}

/**
 * A box or pose selected (or let go): its keys follow, its row in the Shapes tab, and the class list shows its class.
 * @param {any} a The state of the screen.
 * @param {number|null} place The place of the shape selected, or null when none is.
 */
export function selectBox(a, place) {
  a.follow?.(place);
  if (place !== null) a.cls = a.shapes.labels()[place]?.label ?? a.cls;
  drawShapes(a);
}

/**
 * Merges the polygons selected (the selected one and those added with Shift + click) into one (#3337).
 * @param {any} a The state of the screen.
 * @returns {Promise<void>} Resolves when merged, or when it said why not.
 */
export async function mergeNow(a) {
  try {
    const item = () => a.items[a.at];
    await mergeSelected({ editor: a.shapes, api: samApi(a.project.id), size: () => (item()?.width ? item() : null), image: () => item()?.id ?? null, warn: (text) => toast(text, 'warning') });
  } catch (err) {
    toastError(err);
  }
}

/**
 * Which actions on the polygons the strip over the image shows (#4469, #4489): Merge while two polygons or more are
 * selected, Split while one polygon in several pieces is selected, Fill holes while the one selected has a hole, Clean
 * up while the image has a polygon.
 * @param {any} a The state of the screen.
 * @returns {{merge: boolean, split: boolean, holes: boolean, clean: boolean}} Whether each shows.
 */
export function piecesShown(a) {
  if (!a.shapes.editable()) return { merge: false, split: false, holes: false, clean: false };
  const labels = a.shapes.labels();
  const selection = a.shapes.selection?.() ?? [];
  const one = selection.length === 1 ? labels[selection[0]] : null;
  return {
    merge: Boolean(a.pieces?.merge) && selection.length > 1,
    split: Boolean(a.pieces?.split) && Boolean(one) && canSplit(one),
    holes: Boolean(a.pieces?.holes) && (one?.holes?.length ?? 0) > 0,
    clean: cleanTargets(labels, []).places.length > 0,
  };
}

/**
 * Splits the selected polygon into one polygon per piece (Split, Shift + J, #4469): the largest keeps the place and
 * stays selected. One change, so one Ctrl + Z gives the polygon back.
 * @param {any} a The state of the screen.
 * @returns {boolean} Whether it was split.
 */
export function splitNow(a) {
  const place = a.shapes.selected();
  const single = (a.shapes.selection?.().length ?? 0) <= 1;
  const split = a.shapes.editable() && place !== null && single ? withSplit(a.shapes.labels(), place) : null;
  if (!split) { toast(t('shapes.split_pick'), 'warning', 4000); return false; }
  a.shapes.add(split.labels);
  a.shapes.select(place);
  toast(tn('shapes.split_done', split.parts), 'info', 4000);
  return true;
}

/**
 * Opens Clean up on the selected polygons, or on every polygon of the image (#4469); the cleaned polygons are one
 * change, so one Ctrl + Z gives them back, and the selection stays.
 * @param {any} a The state of the screen.
 * @returns {boolean} Whether the dialog opened.
 */
export function cleanNow(a) {
  if (!a.shapes.editable()) return false;
  const item = a.items[a.at];
  if (!item?.width || !item?.height) { toast(t('shapes.clean_no_size'), 'warning', 4000); return false; }
  const selected = a.shapes.selected();
  const regions = a.canMerge === false;   // a semantic project speaks of regions (#4492)
  const view = openCleanUp({
    labels: a.shapes.labels(), selection: a.shapes.selection?.() ?? [], size: item, regions,
    apply: (labels) => { a.shapes.add(labels); a.shapes.select(selected); toast(t(regions ? 'shapes.cleaned_regions' : 'shapes.cleaned'), 'info', 4000); },
  });
  if (!view) toast(t(regions ? 'shapes.clean_none_regions' : 'shapes.clean_none'), 'warning', 4000);
  return view !== null;
}

/**
 * Deletes the selected shape: the whole pose or polygon where one point or vertex could be meant (the list, the bar).
 * @param {any} a The state of the screen.
 */
export function removeSelected(a) {
  if (a.shapes.removePose) a.shapes.removePose();
  else a.shapes.remove();
}
