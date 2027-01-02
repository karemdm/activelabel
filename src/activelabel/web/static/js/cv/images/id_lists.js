// @ts-check
/* Long lists of image ids (#4533): "Select all" of a large filter, the worst images of an evaluation. A list never goes
 * in an address (past some kilobytes a request fails): the image list takes it in the body of a POST, and a list
 * longer than one request carries is sent in parts of ID_LIST_MAX, the same limit as the server's
 * (`ID_LIST_MAX` of web/core/api_common.py). */
import { api } from '../../shell/api.js';

/** The most ids one request carries (the server refuses more). */
export const ID_LIST_MAX = 200000;

/**
 * A list cut in parts one request carries each.
 * @param {string[]} ids The ids.
 * @param {number} [size] The ids of a part.
 * @returns {string[][]} The parts, in order (one empty part for an empty list).
 */
export function inParts(ids, size = ID_LIST_MAX) {
  if (!ids.length) return [[]];
  const parts = [];
  for (let at = 0; at < ids.length; at += size) parts.push(ids.slice(at, at + size));
  return parts;
}

/**
 * Reads a page of the image list (or its ids), with the ids of the filter in the body of a POST when there are any.
 * @param {number} projectId The project.
 * @param {URLSearchParams} params The filter, the order and the page (its `ids` is left aside).
 * @param {string[]|null|undefined} ids The images to keep, in order; null for no such filter.
 * @returns {Promise<any>} The answer of the image list.
 */
export function readImages(projectId, params, ids) {
  if (ids == null) return api('GET', `/projects/${projectId}/images?${params}`);
  const rest = new URLSearchParams(params);
  rest.delete('ids');
  return api('POST', `/projects/${projectId}/images/list?${rest}`, { json: { ids: ids.slice(0, ID_LIST_MAX) } });
}

/**
 * Sends a change of some images in parts one request carries each, one after the other.
 * @param {string[]} ids The images.
 * @param {(part: string[]) => Promise<any>} send Sends one part.
 * @returns {Promise<{changed: number, ids: string[]}>} The images changed, summed over the parts.
 */
export async function sendInParts(ids, send) {
  let changed = 0;
  const done = [];
  for (const part of inParts(ids)) {
    const r = (await send(part)) || {};
    changed += Number(r.changed) || 0;
    if (Array.isArray(r.ids)) done.push(...r.ids);
  }
  return { changed, ids: done };
}

/**
 * What deleting some images does to the split versions, asked in parts and joined (the confirmation of Delete).
 * @param {number} projectId The project.
 * @param {string[]} ids The images.
 * @returns {Promise<{versions: number[], images: number, runs: number[], models: number[]}>} The versions, runs and
 *   models named once each, and the images the versions hold.
 */
export async function deleteImpact(projectId, ids) {
  const joined = { versions: new Set(), images: 0, runs: new Set(), models: new Set() };
  for (const part of inParts(ids)) {
    const r = (await api('POST', `/projects/${projectId}/images/delete-impact`, { json: { ids: part } })) || {};
    (r.versions || []).forEach((/** @type {number} */ v) => joined.versions.add(v));
    (r.runs || []).forEach((/** @type {number} */ v) => joined.runs.add(v));
    (r.models || []).forEach((/** @type {number} */ v) => joined.models.add(v));
    joined.images += Number(r.images) || 0;   // the parts hold different images: their counts add up
  }
  const sorted = (/** @type {Set<number>} */ s) => [...s].sort((a, b) => a - b);
  return { versions: sorted(joined.versions), images: joined.images, runs: sorted(joined.runs), models: sorted(joined.models) };
}
