// @ts-check
/* The strip of the geometry checks under the image (#4079), as in Continuous Learning (components/geometry-strip.js):
 * one line per finding ("dog #4: the outline crosses itself."), "1 of 3" with an arrow to the next one, Fix (selects the
 * object), Ignore this (with Undo in the message) and an X that hides the strip for this image. The object of the
 * finding (and the other one of a pair, dashed) gets a warning outline on the image. It never blocks saving and never
 * changes a label. What was ignored is kept on the server with the image, by the kind of the finding and the object's
 * class and outline (labels/geometry_ignores.py, as Continuous Learning data/media/geometry_ignores.py), so it stays
 * ignored while the object does not change and leaves the count of the queue. */
import { api } from '../../../shell/api.js';
import { el, fill, icon } from '../../../shell/dom.js';
import { nf2, nf4, num, t } from '../../../shell/i18n.js';
import { toast, toastError } from '../../../shell/toast.js';
import { geometryIssues } from './geometry_checks.js';

const SVG = 'http://www.w3.org/2000/svg';

/** @typedef {{kind: string, shape: any[]}} Ignore One ignored finding: its kind and the object as it was. */

/**
 * A number at the precision the labels are stored with (six decimals), as the server compares it.
 * @param {any} value A number, or lists of them (or null, or the class).
 * @returns {any} The same value, numbers rounded.
 */
const rounded = (value) => (Array.isArray(value) ? value.map(rounded) : typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value);

/**
 * A part of the outline of an object as an ignore keeps it: an empty one is none.
 * @param {any} part The box, the outlines or the holes.
 * @returns {any} The part, or null.
 */
const part = (part) => (Array.isArray(part) && part.length ? part : null);

/**
 * What names an object in an ignore: its class, box, outlines and holes (labels/geometry_ignores.py shape_of).
 * @param {any} label The object.
 * @returns {any[]} `[class, box, outlines, holes]`, rounded.
 */
export const shapeOf = (label) => rounded([label?.label ?? null, part(label?.bbox), part(label?.polygons), part(label?.holes)]);

/**
 * What names one finding of one object while the object stays as it is: its kind and the object.
 * @param {{kind: string}} issue The finding.
 * @param {any} label The label it is about.
 * @returns {string} The name an ignore of it has.
 */
export const ignoreSign = (issue, label) => `${issue.kind}:${JSON.stringify(shapeOf(label))}`;

/**
 * The name of a kept ignore, as {@link ignoreSign} names a finding.
 * @param {Ignore} entry The ignore.
 * @returns {string} Its name.
 */
const signOf = (entry) => `${entry.kind}:${JSON.stringify(rounded((entry.shape ?? []).map((p, i) => (i ? part(p) : p ?? null))))}`;

/**
 * The findings of the labels of an image that are not ignored: what the strip lists and the queue counts.
 * @param {any[]} labels The labels of the image.
 * @param {{width: number, height: number}|null} size The image, in pixels.
 * @param {import('./geometry_checks.js').Limits|undefined} limits The thresholds.
 * @param {Ignore[]} [ignored] The findings of the image ignored.
 * @returns {import('./geometry_checks.js').Issue[]} The findings shown.
 */
export function shownIssues(labels, size, limits, ignored = []) {
  const signs = new Set(ignored.map(signOf));
  return geometryIssues(labels, size, limits).filter((issue) => !signs.has(ignoreSign(issue, labels[issue.place])));
}

/**
 * The words of one finding.
 * @param {{kind: string, place: number, values: Record<string, number>}} issue The finding.
 * @param {any[]} labels The labels of the image.
 * @returns {string} The sentence.
 */
export function issueText(issue, labels) {
  const name = (/** @type {number} */ place) => t('shapes.geo_name', { label: labels[place]?.label ?? '?', n: num(place + 1) });
  const v = issue.values;
  const words = { name: name(issue.place), other: v.other === undefined ? '' : name(v.other), area: `${nf4.format(v.area * 100)}%`, limit: `${nf4.format(v.limit * 100)}%`, iou: nf2.format(v.iou ?? 0), tiny: num(v.tiny ?? 0), pixels: num(v.pixels ?? 0) };
  return t(`shapes.geo_${issue.kind}`, words);
}

/**
 * The outline of one label on the image: its box, or its rings.
 * @param {any} label The label.
 * @param {boolean} other Whether it is the other object of a pair (dashed).
 * @returns {SVGElement[]} The halo and the line.
 */
function markOf(label, other) {
  const rings = Array.isArray(label?.polygons) && label.polygons.length ? [...label.polygons, ...(label.holes ?? [])] : null;
  const [x, y, w, h] = label?.bbox ?? [0, 0, 0, 0];
  const d = rings ? rings.map((ring) => `${ring.map(([px, py], i) => `${i ? 'L' : 'M'}${px} ${py}`).join('')}Z`).join('') : `M${x} ${y}h${w}v${h}h${-w}Z`;
  return ['geo-halo', 'geo-line'].map((cls) => {
    const path = document.createElementNS(SVG, 'path');
    for (const [name, value] of [['d', d], ['class', `${cls}${other ? ' geo-other' : ''}`], ['vector-effect', 'non-scaling-stroke']]) path.setAttribute(name, value);
    return path;
  });
}

/**
 * Draws the strip and the outline of the finding shown.
 * @param {object} s The state of the strip.
 */
function paint(s) {
  const labels = s.o.shapes.labels();
  s.issues = s.imageId === null ? [] : shownIssues(labels, s.size, s.o.limits?.(), s.o.ignored?.(s.imageId) ?? []);
  s.index = Math.min(s.index, Math.max(s.issues.length - 1, 0));
  const issue = s.issues[s.index];
  s.element.hidden = !issue || s.hidden.has(s.imageId);
  fill(s.drawing);
  if (s.element.hidden) return;
  s.text.textContent = issueText(issue, labels);
  s.count.textContent = t('shapes.geo_count', { index: num(s.index + 1), total: num(s.issues.length) });
  s.count.hidden = s.issues.length < 2;
  s.next.hidden = s.issues.length < 2;
  const other = issue.values.other;
  s.drawing.append(...markOf(labels[issue.place], false), ...(other === undefined ? [] : markOf(labels[other], true)));
}

/**
 * Ignores a finding, or takes the ignore back: the image shows it at once, and the server keeps it.
 * @param {object} s The state of the strip.
 * @param {string} imageId The image.
 * @param {{kind: string}} issue The finding.
 * @param {any} label The object it is about.
 * @param {boolean} on True to ignore it.
 * @returns {Promise<void>} Once the server answered.
 */
async function setIgnored(s, imageId, issue, label, on) {
  const before = s.o.ignored?.(imageId) ?? [];
  const sign = ignoreSign(issue, label);
  const entry = { kind: issue.kind, shape: shapeOf(label) };
  const changed = (/** @type {Ignore[]} */ list) => { s.o.onIgnored?.(imageId, list); if (imageId === s.imageId) paint(s); };
  changed([...before.filter((e) => signOf(e) !== sign), ...(on ? [entry] : [])]);
  try {
    const answer = await api('POST', `/projects/${s.o.projectId}/geometry-ignored`, { json: { id: imageId, kind: issue.kind, shape: entry.shape, on } });
    changed(answer.ignored ?? []);
  } catch (err) {
    toastError(err);
    changed(before);
  }
}

/**
 * "Ignore this": the finding goes, and the message offers Undo.
 * @param {object} s The state of the strip.
 */
function ignore(s) {
  const issue = s.issues[s.index];
  if (!issue || s.imageId === null) return;
  const labels = s.o.shapes.labels();
  const imageId = s.imageId;
  const label = labels[issue.place];
  const name = t('shapes.geo_name', { label: labels[issue.place]?.label ?? '?', n: num(issue.place + 1) });
  setIgnored(s, imageId, issue, label, true);
  const undo = el('button', { type: 'button', class: 'btn small', onclick: (/** @type {Event} */ e) => { setIgnored(s, imageId, issue, label, false); /** @type {HTMLElement} */ (e.currentTarget).closest('.toast')?.remove(); } }, t('shapes.geo_undo'));
  toast(el('div', { class: 'toast-lines' }, el('span', null, t('shapes.geo_ignored', { name })), el('span', { class: 'toast-actions' }, undo)), 'success', 10000);
}

/**
 * Makes the strip of the geometry checks.
 * @param {object} o What it works with.
 * @param {string|number} o.projectId The project (the server keeps the ignored findings with its images).
 * @param {(imageId: string) => Ignore[]} [o.ignored] The findings of an image ignored (its `geometry_ignored`).
 * @param {(imageId: string, ignored: Ignore[]) => void} [o.onIgnored] Keeps what an image ignores now.
 * @param {{labels: () => any[], select: (place: number|null) => void}} o.shapes The editor of the shapes.
 * @param {{layer: (name: string) => HTMLElement, element: HTMLElement}} o.canvas The canvas (its `errors` layer takes the outline).
 * @param {() => import('./geometry_checks.js').Limits} [o.limits] The thresholds (default: those of Continuous Learning).
 * @returns {{element: HTMLElement, refresh: (imageId: string|null, size: {width: number, height: number}|null) => void,
 *   issues: () => object[]}} The strip, what draws it for the image on screen, and the findings shown.
 */
export function createGeometryStrip(o) {
  const s = /** @type {any} */ ({ o, imageId: null, size: null, issues: [], index: 0, hidden: new Set() });
  s.text = el('p', { class: 'geo-text' });
  s.count = el('span', { class: 'geo-count' });
  s.next = el('button', { type: 'button', class: 'icon-btn small geo-next', 'aria-label': t('shapes.geo_next'), title: t('shapes.geo_next'), onclick: () => { s.index = (s.index + 1) % Math.max(s.issues.length, 1); paint(s); } }, icon('chevron', 16));
  const fix = el('button', { type: 'button', class: 'btn small geo-fix', title: t('shapes.geo_fix_hint'), onclick: () => { const issue = s.issues[s.index]; if (issue) { o.shapes.select(issue.place); o.canvas.element.focus({ preventScroll: true }); } } }, t('shapes.geo_fix'));
  const skip = el('button', { type: 'button', class: 'btn small geo-ignore', title: t('shapes.geo_ignore_hint'), onclick: () => ignore(s) }, t('shapes.geo_ignore'));
  const close = el('button', { type: 'button', class: 'icon-btn small geo-close', 'aria-label': t('shapes.geo_hide'), title: t('shapes.geo_hide'), onclick: () => { s.hidden.add(s.imageId); paint(s); o.canvas.element.focus({ preventScroll: true }); } }, icon('close', 16));
  s.element = el('section', { class: 'geo-strip', role: 'status', 'aria-label': t('shapes.geo_strip'), hidden: true },
    icon('warning', 16), s.text, el('div', { class: 'geo-actions' }, s.count, s.next, fix, skip, close));
  s.drawing = document.createElementNS(SVG, 'svg');
  for (const [name, value] of [['class', 'geo-surface'], ['viewBox', '0 0 1 1'], ['preserveAspectRatio', 'none'], ['aria-hidden', 'true']]) s.drawing.setAttribute(name, value);
  o.canvas.layer('errors').append(s.drawing);
  return {
    element: s.element,
    refresh(imageId, size) {
      if (imageId !== s.imageId) s.index = 0;
      s.imageId = imageId;
      s.size = size;
      paint(s);
    },
    issues: () => s.issues,
  };
}
