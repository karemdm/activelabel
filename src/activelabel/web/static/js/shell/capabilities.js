// @ts-check
/* What the task of a project supports (#1915). The server says it once (`Task.capabilities`) and sends it with
   the project as `capabilities`; the screens read it here instead of comparing the task by name, so a rule that
   changes on the server changes on every screen. */

/**
 * @typedef {Object} Capabilities
 * @property {string[]} export_formats The formats a dataset version of the task exports to.
 * @property {boolean} cvat CVAT can hold the labels.
 * @property {boolean} fiftyone_edit The FiftyOne App can edit the labels.
 * @property {boolean} numeric_targets The classes are numeric targets, one number per image and target.
 * @property {boolean} single_class One class for the whole image.
 * @property {boolean} objects The labels are objects drawn on the image (boxes, masks or points).
 * @property {boolean} keypoint_schema The project has named points per object.
 * @property {boolean} segmentation_mode The project chooses between instance and semantic segmentation.
 */

/** @type {Readonly<Capabilities>} What a missing project (or one the server did not describe) supports: nothing. */
const NONE = Object.freeze({
  export_formats: [], cvat: false, fiftyone_edit: false, numeric_targets: false, single_class: false,
  objects: false, keypoint_schema: false, segmentation_mode: false,
});

/**
 * The capabilities of a project.
 *
 * @param {Record<string, any>|null|undefined} project The project as the server sent it.
 * @returns {Readonly<Capabilities>} Its capabilities; none without a project.
 */
export function capabilitiesOf(project) {
  return (project && project.capabilities) || NONE;
}

/**
 * Whether a project supports one capability.
 *
 * @param {Record<string, any>|null|undefined} project The project.
 * @param {'cvat'|'fiftyone_edit'|'numeric_targets'|'single_class'|'objects'|'keypoint_schema'|'segmentation_mode'} name The capability.
 * @returns {boolean} True when the task of the project supports it.
 */
export function can(project, name) {
  return capabilitiesOf(project)[name] === true;
}

/**
 * The numeric targets of a project whose classes are targets (regression), for the filters and columns of values.
 *
 * @param {Record<string, any>|null|undefined} project The project.
 * @returns {string[]|null} Its targets; null when its classes are not targets (or it has none listed).
 */
export function targetsOf(project) {
  return project && can(project, 'numeric_targets') ? project.classes || null : null;
}
