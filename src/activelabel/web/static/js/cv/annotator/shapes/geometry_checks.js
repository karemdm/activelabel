// @ts-check
/* The geometry checks of the labels of an image (#4079), as in Continuous Learning (labeling/checks/issues.py,
 * box_checks.py, shape_checks.py): a very small box or polygon, two boxes of one class almost the same, a box inside
 * another of its class, an outline that crosses itself, and a polygon in many tiny loose pieces. They only point at an
 * object: a label never changes by itself, and saving is never blocked. A box cut by the edge of the image is no
 * finding, as in Continuous Learning (the editor clips boxes to the image). Suggestions of a model are left out: the
 * checks read the labels of the person. Pure functions over relative coordinates. */
import { ringCrosses } from './polygon_crossing.js';

/** A box, polygon or mask under this share of the image is very small (0.05%, issues.py `MIN_AREA_SHARE`). */
export const MIN_AREA = 0.0005;
/** Two boxes of one class with an IoU above this are duplicates (issues.py `DUPLICATE_IOU`). */
export const DUPLICATE_IOU = 0.9;
/** A piece of a polygon with fewer pixels than this is a tiny loose piece (issues.py `ISLAND_PIXELS`). */
export const ISLAND_PIXELS = 16;
/** A polygon with this many tiny loose pieces or more is flagged (issues.py `ISLAND_COUNT`). */
export const ISLAND_COUNT = 5;
/** The rounding of stored coordinates: a side on another side may read this much off (issues.py `EDGE_EPSILON`). */
const EDGE = 1e-6;

/** The kinds, in the order the strip lists them. */
export const KINDS = Object.freeze(['tiny', 'duplicate', 'inside', 'self_intersection', 'islands']);

/** @typedef {{minArea: number, duplicateIou: number, islandPixels: number, islandCount: number}} Limits */
/** @typedef {{place: number, kind: string, values: Record<string, number>}} Issue One finding about the label at
 *   `place` (`values.other`: the place of the other label of a pair). */

/** The limits used when the project sets none. */
export const LIMITS = Object.freeze({ minArea: MIN_AREA, duplicateIou: DUPLICATE_IOU, islandPixels: ISLAND_PIXELS, islandCount: ISLAND_COUNT });

/** The key of each threshold in the project (`geometry_limits`, set in the settings) and here. */
export const LIMIT_KEYS = Object.freeze({ min_area: 'minArea', duplicate_iou: 'duplicateIou', island_pixels: 'islandPixels', island_count: 'islandCount' });

/**
 * The thresholds of a project (#4079): those it keeps, the default for each other one.
 * @param {{geometry_limits?: Record<string, number>}|null|undefined} project The project.
 * @returns {Limits} The thresholds.
 */
export function projectLimits(project) {
  const kept = project?.geometry_limits ?? {};
  return /** @type {Limits} */ (Object.fromEntries(Object.entries(LIMIT_KEYS).map(([key, limit]) => [limit, Number.isFinite(kept[key]) ? kept[key] : LIMITS[/** @type {keyof Limits} */ (limit)]])));
}

/**
 * The area of a ring, by the shoelace formula, always positive.
 * @param {number[][]} ring The vertices.
 * @returns {number} The area, in the unit of the vertices squared.
 */
export function ringArea(ring) {
  let twice = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

/**
 * The IoU of two boxes.
 * @param {number[]} a `[x, y, w, h]`.
 * @param {number[]} b `[x, y, w, h]`.
 * @returns {number} From 0 to 1.
 */
export function boxIou(a, b) {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  const inter = Math.max(0, w) * Math.max(0, h);
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Whether a box lies fully inside another (sharing a side counts as inside).
 * @param {number[]} outer `[x, y, w, h]`.
 * @param {number[]} inner `[x, y, w, h]`.
 * @returns {boolean} True when every side of `inner` is within `outer`.
 */
export const contains = (outer, inner) => inner[0] >= outer[0] - EDGE && inner[1] >= outer[1] - EDGE
  && inner[0] + inner[2] <= outer[0] + outer[2] + EDGE && inner[1] + inner[3] <= outer[1] + outer[3] + EDGE;

const isRing = (/** @type {any} */ ring) => Array.isArray(ring) && ring.length >= 3;
const isBox = (/** @type {any} */ box) => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite);

/**
 * The checks of the boxes (labels with a box and no outline): very small, duplicate, inside another.
 * @param {Array<{place: number, label: string, bbox: number[]}>} boxes The boxes.
 * @param {Limits} limits The thresholds.
 * @returns {Issue[]} The findings.
 */
function boxIssues(boxes, limits) {
  /** @type {Issue[]} */
  const found = [];
  for (const b of boxes) {
    const area = Math.max(b.bbox[2], 0) * Math.max(b.bbox[3], 0);
    if (area < limits.minArea) found.push({ place: b.place, kind: 'tiny', values: { area, limit: limits.minArea } });
  }
  boxes.forEach((b, later) => {
    for (const other of boxes.slice(0, later)) {
      const iou = boxIou(b.bbox, other.bbox);
      if (other.label === b.label && iou > limits.duplicateIou) found.push({ place: b.place, kind: 'duplicate', values: { other: other.place, iou } });
    }
  });
  for (const b of boxes) {
    for (const other of boxes) {
      if (other === b || other.label !== b.label || !contains(other.bbox, b.bbox) || boxIou(b.bbox, other.bbox) > limits.duplicateIou) continue;
      found.push({ place: b.place, kind: 'inside', values: { other: other.place } });
    }
  }
  return found;
}

/**
 * The checks of one polygon: very small (its outer rings less its holes), an outline that crosses itself, and many
 * tiny loose pieces (the largest piece never counts as one).
 * @param {number} place The place of the label.
 * @param {number[][][]} rings Its outer rings.
 * @param {number[][][]} holes Its holes.
 * @param {{width: number, height: number}|null} size The image in pixels (no loose piece check without it).
 * @param {Limits} limits The thresholds.
 * @returns {Issue[]} The findings.
 */
function polygonIssues(place, rings, holes, size, limits) {
  /** @type {Issue[]} */
  const found = [];
  const areas = rings.map(ringArea);
  const area = Math.max(0, areas.reduce((sum, a) => sum + a, 0) - holes.map(ringArea).reduce((sum, a) => sum + a, 0));
  if (area < limits.minArea) found.push({ place, kind: 'tiny', values: { area, limit: limits.minArea } });
  if ([...rings, ...holes].some(ringCrosses)) found.push({ place, kind: 'self_intersection', values: {} });
  if (size?.width && size?.height && rings.length > 1) {
    const pixels = areas.map((a) => a * size.width * size.height);
    const largest = pixels.indexOf(Math.max(...pixels));
    const tiny = pixels.filter((p, i) => i !== largest && p < limits.islandPixels).length;
    if (tiny >= limits.islandCount) found.push({ place, kind: 'islands', values: { tiny, pixels: limits.islandPixels } });
  }
  return found;
}

/**
 * Runs every check on the labels of an image.
 * @param {any[]} labels The labels, in their order on screen.
 * @param {{width: number, height: number}|null} size The image in pixels.
 * @param {Limits} [limits] The thresholds (default {@link LIMITS}).
 * @returns {Issue[]} The findings, by place, then in the order of {@link KINDS}.
 */
export function geometryIssues(labels, size, limits = LIMITS) {
  const mine = labels.map((label, place) => ({ label, place })).filter(({ label }) => label && label.score == null && label.model == null);
  const shaped = mine.filter(({ label }) => Array.isArray(label.polygons) && label.polygons.some(isRing));
  const boxes = mine.filter(({ label }) => !shaped.some((s) => s.label === label) && isBox(label.bbox)).map(({ label, place }) => ({ place, label: String(label.label), bbox: label.bbox }));
  const found = [
    ...boxIssues(boxes, limits),
    ...shaped.flatMap(({ label, place }) => polygonIssues(place, label.polygons.filter(isRing), (label.holes ?? []).filter(isRing), size, limits)),
  ];
  return found.sort((a, b) => a.place - b.place || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
}
