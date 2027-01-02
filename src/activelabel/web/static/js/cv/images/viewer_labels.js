// @ts-check
/* The annotations drawn over the image of the lightbox (read-only, #339): boxes, polygons, keypoints and image
   classes with the color of their class, a legend, and pre-annotations (dashed, with their score) told apart
   from ground truth. The geometry and color logic is plain functions; the DOM parts only place what they return. */
import { api } from '../../shell/api.js';
import { el, fill, svgEl } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { clamp } from '../../shell/numbers.js';
import { labelValues, valueText } from '../annotations/attributes.js';
import { classColour } from '../common/class_colors.js';
import { readItem, writeItem } from '../../shell/storage.js';
import { fitTags, fitTagsOnResize } from '../annotator/shapes/shape_tags.js';

const PREF_KEY = 'al-lightbox-annotations';
/** The names over the shapes of the viewer (not the ones of the legend in the corner). */
const CHIPS = '.lb-chip:not(.static)';

/**
 * Where an image of `imgW` x `imgH` is drawn inside a box of `boxW` x `boxH` with `object-fit: contain`
 * (centered, scaled to fit): the rectangle, in the box's pixels, the annotation layer must cover.
 * @param {number} boxW Width of the box.
 * @param {number} boxH Height of the box.
 * @param {number} imgW Natural width of the image.
 * @param {number} imgH Natural height of the image.
 * @returns {{x: number, y: number, w: number, h: number}} The rectangle (the whole box when a size is missing).
 */
export function containedRect(boxW, boxH, imgW, imgH) {
  if (!(boxW > 0 && boxH > 0 && imgW > 0 && imgH > 0)) return { x: 0, y: 0, w: boxW || 0, h: boxH || 0 };
  const scale = Math.min(boxW / imgW, boxH / imgH);
  const w = imgW * scale;
  const h = imgH * scale;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}

/**
 * A relative value (0 to 1) as a percent with two decimals, kept inside 0 to 100.
 * @param {number} v The relative value.
 * @returns {number} The percent.
 */
const pct = (v) => Math.round(clamp(v, 0, 1) * 1e4) / 100;   // relative 0..1 -> percent, two decimals

/**
 * A relative box `[x, y, w, h]` in percent of the image, cut so it stays inside it.
 * @param {any} bbox The box of the label.
 * @returns {object|null} The box, or null when it is not four numbers.
 */
function boxOf(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const x = pct(bbox[0]);
  const y = pct(bbox[1]);
  return { x, y, w: Math.min(100 - x, pct(bbox[2])), h: Math.min(100 - y, pct(bbox[3])) };
}

/**
 * The shapes to draw for the labels of one image (the API's `labels`), in percent of the image: `kind` is
 * `box`, `polygon`, `keypoints` or `class` (a class of the whole image); regression values are not drawn.
 * A label with a `score` is a pre-annotation (`pre`). `bbox` is `{x, y, w, h}`, `rings` lists of `[x, y]`, `points`
 * `{x, y, v, name?}` (v: 1 hidden, 2 visible; points not labeled, v 0, are left out; `name` when the project names
 * its points) and `lines` of a keypoints shape `{from: {x, y}, to: {x, y}}`: the project's skeleton lines whose two
 * points are both labeled (#315). `schema` is the project's `{names, skeleton}` (the API's `keypoints`). Each shape
 * has the `values` of the project's label attributes for its class (#702, see `labelValues`; empty without any) and the
 * color of its class (#1503, see `classColour`): `colour` for the photo (the dark variant), `swatch` for the legend.
 * `colors` is the project's `class_colors`.
 * @param {any[]|undefined} labels The labels of the image.
 * @param {string[]} classes The classes of the project.
 * @param {{names?: string[], skeleton?: number[][]}|null|undefined} schema The keypoints of the project.
 * @param {any} attributes The label attributes of the project.
 * @param {Record<string, string>} [colors] The `class_colors` of the project.
 * @returns {any[]} The shapes to draw.
 */
export function shapesOf(labels, classes, schema, attributes, colors = {}) {
  const names = (schema && schema.names) || [];
  const skeleton = (schema && schema.skeleton) || [];
  const project = { classes, class_colors: colors };
  const shapes = [];
  for (const lb of labels || []) {
    if (typeof lb.value === 'number') continue;
    const shape = { label: lb.label, colour: classColour(project, lb.label, true).color, swatch: classColour(project, lb.label).color, pre: typeof lb.score === 'number', score: lb.score ?? null,
      values: labelValues(attributes, lb) };
    if (Array.isArray(lb.keypoints) && lb.keypoints.length) {
      const placed = lb.keypoints.map((p, i) => (p[2] > 0 ? { x: pct(p[0]), y: pct(p[1]), v: p[2], ...(names[i] ? { name: names[i] } : {}) } : null));
      const lines = skeleton.filter(([a, b]) => placed[a] && placed[b]).map(([a, b]) => ({ from: placed[a], to: placed[b] }));
      shapes.push({ ...shape, kind: 'keypoints', points: placed.filter(Boolean), lines, bbox: boxOf(lb.bbox) });
    } else if (Array.isArray(lb.polygons) && lb.polygons.length) {
      shapes.push({ ...shape, kind: 'polygon', rings: lb.polygons.map((ring) => ring.map((p) => [pct(p[0]), pct(p[1])])) });
    } else if (Array.isArray(lb.bbox) && lb.bbox.length === 4) {
      shapes.push({ ...shape, kind: 'box', bbox: boxOf(lb.bbox) });
    } else {
      shapes.push({ ...shape, kind: 'class' });
    }
  }
  return shapes;
}

/**
 * Where the name chip of a shape goes (percent of the image): the top-left of the box, of the polygon's
 * bounds, or of the keypoints. Null for a class of the whole image (those stack in a corner).
 * @param {any} shape A shape of `shapesOf`.
 * @returns {{x: number, y: number}|null} The corner, in percent of the image.
 */
export function anchorOf(shape) {
  if (shape.kind === 'box') return { x: shape.bbox.x, y: shape.bbox.y };
  if (shape.kind === 'polygon') {
    const all = shape.rings.flat();
    return all.length ? { x: Math.min(...all.map((p) => p[0])), y: Math.min(...all.map((p) => p[1])) } : null;
  }
  if (shape.kind === 'keypoints') {
    if (shape.bbox) return { x: shape.bbox.x, y: shape.bbox.y };
    return shape.points.length ? { x: Math.min(...shape.points.map((p) => p.x)), y: Math.min(...shape.points.map((p) => p.y)) } : null;
  }
  return null;
}

/**
 * One entry per class present: `{name, color, swatch, count, pre, whole}` (pre: how many are pre-annotations; whole:
 * only classes of the whole image, which are not counted on screen), most frequent first.
 * @param {any[]} shapes The shapes of `shapesOf`.
 * @returns {{name: string, colour: string, swatch: string, count: number, pre: number, whole: boolean}[]} The entries.
 */
export function legendOf(shapes) {
  const byName = new Map();
  for (const s of shapes) {
    const entry = byName.get(s.label) || { name: s.label, colour: s.colour, swatch: s.swatch ?? s.colour, count: 0, pre: 0, whole: true };
    entry.count += 1;
    if (s.pre) entry.pre += 1;
    if (s.kind !== 'class') entry.whole = false;
    byName.set(s.label, entry);
  }
  return [...byName.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * A shape's text on the image: the class, with the confidence of a pre-annotation ("cat 87%").
 * @param {any} shape A shape of `shapesOf`.
 * @returns {string} The text of its chip.
 */
export const chipText = (shape) => (shape.pre ? `${shape.label} ${Math.round(shape.score * 100)}%` : shape.label);

/**
 * The points of a ring as the text of a `points` attribute.
 * @param {number[][]} ring The `[x, y]` points.
 * @returns {string} The text.
 */
const ringPoints = (ring) => ring.map((p) => `${p[0]},${p[1]}`).join(' ');

/**
 * The layer over the image: an SVG of boxes and polygons in a 0..100 box (strokes keep their width when it
 * scales), HTML dots for keypoints and name chips. It fills its parent, so the caller sizes the parent to the
 * drawn image (see containedRect).
 * @param {any[]} shapes The shapes of `shapesOf`.
 * @returns {HTMLElement} The layer.
 */
export function annotationLayer(shapes) {
  const drawing = svgEl('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'lb-svg', 'aria-hidden': 'true' });
  const layer = el('div', { class: 'lb-layer', 'aria-hidden': 'true' }, drawing);
  const corner = el('div', { class: 'lb-corner' });
  for (const s of shapes) {
    const style = `--c:${s.colour}`;
    const common = { class: `lb-shape${s.pre ? ' is-pre' : ''}`, style, 'vector-effect': 'non-scaling-stroke', 'data-label': s.label };
    if (s.kind === 'box') {
      drawing.appendChild(svgEl('rect', { ...common, x: s.bbox.x, y: s.bbox.y, width: s.bbox.w, height: s.bbox.h }));
    } else if (s.kind === 'polygon') {
      for (const ring of s.rings) drawing.appendChild(svgEl('polygon', { ...common, points: ringPoints(ring) }));
    } else if (s.kind === 'keypoints') {
      if (s.bbox) drawing.appendChild(svgEl('rect', { ...common, x: s.bbox.x, y: s.bbox.y, width: s.bbox.w, height: s.bbox.h }));
      for (const line of s.lines || []) {
        drawing.appendChild(svgEl('line', { class: `lb-line${s.pre ? ' is-pre' : ''}`, style, 'vector-effect': 'non-scaling-stroke', 'data-label': s.label, x1: line.from.x, y1: line.from.y, x2: line.to.x, y2: line.to.y }));
      }
      s.points.forEach((p) => layer.appendChild(el('span', { class: `lb-dot${p.v === 1 ? ' is-hidden' : ''}${s.pre ? ' is-pre' : ''}`, 'data-label': s.label, title: p.name || null, style: `${style};left:${p.x}%;top:${p.y}%` })));
    }
    const at = anchorOf(s);
    if (at) layer.appendChild(el('span', { class: `lb-chip${s.pre ? ' is-pre' : ''}${at.y < 8 ? ' is-low' : ''}${at.x > 70 ? ' is-right' : ''}`, translate: 'no', 'data-label': s.label, style: `${style};left:${at.x}%;top:${at.y}%` }, chipText(s)));
    else if (s.kind === 'class') corner.appendChild(el('span', { class: `lb-chip static${s.pre ? ' is-pre' : ''}`, translate: 'no', 'data-label': s.label, style }, chipText(s)));
  }
  if (corner.childNodes.length) layer.appendChild(corner);
  return layer;
}

/**
 * Shows or hides the shapes, dots and names of one class on the layer in `host` (#864).
 * @param {HTMLElement} host The layer over the image.
 * @param {string} name The class.
 * @param {boolean} on Shown or hidden.
 */
export function showClass(host, name, on) {
  host.querySelectorAll('[data-label]').forEach((node) => {
    if (node.getAttribute('data-label') === name) node.classList.toggle('is-cls-off', !on);
  });
}

/**
 * The text list of the annotations (also for a screen reader): a color swatch, the class, how many objects (not for
 * the class of the whole image); a note for the
 * pre-annotations (dashed on the image) among them. Given the layer, each class has a checkbox that shows or hides
 * its objects on the image (#864).
 * @param {*[]} shapes The shapes of the image.
 * @param {HTMLElement|null} [host] The layer over the image, when the classes can be hidden.
 * @returns {HTMLElement} The list.
 */
export function legendList(shapes, host = null) {
  const entries = legendOf(shapes);
  return el('ul', { class: 'lb-legend' }, ...entries.map((e, i) => {
    const swatch = el('span', { class: 'lb-swatch', style: `--c:${e.swatch}`, 'aria-hidden': 'true' });
    const name = el('span', { class: 'lb-legend-name' }, e.name);
    const count = e.whole ? null : el('span', { class: 'muted' }, `× ${e.count}`);   // the class of an image is not counted (#4599)
    const pre = e.pre ? el('span', { class: 'tag tag-pre' }, t('lightbox.annot_pre', { n: e.pre })) : null;
    if (!host) return el('li', null, swatch, name, count, pre);
    const id = `lb-cls-${i}`;
    return el('li', null,
      el('input', { type: 'checkbox', id, checked: true, onchange: (ev) => showClass(host, e.name, ev.target.checked) }),
      el('label', { for: id, class: 'lb-legend-label' }, swatch, name, count), pre);
  }));
}

/**
 * The attribute values of each object (#702): "cat 1" then `name: value` pairs, a default value muted. Null when no
 * object has an attribute.
 * @param {any[]} shapes The shapes of `shapesOf`.
 * @returns {HTMLElement|null} The list, or null.
 */
export function attributeList(shapes) {
  const seen = new Map();
  const rows = shapes.map((s) => {
    const n = (seen.get(s.label) || 0) + 1;
    seen.set(s.label, n);
    return { s, n };
  }).filter(({ s }) => (s.values || []).length);
  if (!rows.length) return null;
  return el('div', { class: 'lb-attrs' }, el('h4', null, t('lightbox.attributes')),
    el('ul', { class: 'plain lb-attr-list' }, ...rows.map(({ s, n }) => el('li', null,
      el('span', { class: 'lb-swatch', style: `--c:${s.swatch ?? s.colour}`, 'aria-hidden': 'true' }),
      el('strong', null, `${s.label} ${n}`),
      el('span', { class: 'lb-attr-values' }, ...s.values.map((v) => el('span', { class: `lb-attr${v.isDefault ? ' is-default' : ''}`,
        title: v.isDefault ? t('lightbox.attr_default') : null }, `${v.name}: ${valueText(v.value)}`)))))));
}

/**
 * Whether the person wants the annotations shown in a project (remembered per project; on by default, #1686).
 * @param {number|string} projectId The project.
 * @returns {boolean} False once they were hidden there.
 */
export function showAnnotations(projectId) {
  return readItem(`${PREF_KEY}.${projectId}`) !== 'off';
}

/**
 * Remembers whether the annotations are shown in a project.
 * @param {number|string} projectId The project.
 * @param {boolean} on Whether they are shown.
 */
export function rememberShow(projectId, on) {
  writeItem(`${PREF_KEY}.${projectId}`, on ? 'on' : 'off');
}

/**
 * Puts the layer exactly over the drawn image: `object-fit: contain` leaves bars when the box and the image have
 * other proportions, and the shapes are relative to the image, not to the box.
 * @param {HTMLImageElement} photo The image shown.
 * @param {HTMLElement} host The layer over it.
 * @param {{w: number, h: number}} size The size of the image when the browser does not know it yet.
 */
export function placeLayer(photo, host, size) {
  const r = containedRect(photo.clientWidth, photo.clientHeight, photo.naturalWidth || size.w, photo.naturalHeight || size.h);
  Object.assign(host.style, { left: `${photo.offsetLeft + r.x}px`, top: `${photo.offsetTop + r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
}

/**
 * Keeps `host` over the image while it loads and whenever the window or the lightbox is resized.
 * @param {HTMLImageElement} photo The image shown.
 * @param {HTMLElement} host The layer over it.
 * @param {{w: number, h: number}} size The size of the image when the browser does not know it yet.
 */
export function followImage(photo, host, size) {
  const place = () => placeLayer(photo, host, size);
  photo.addEventListener('load', place);
  if (typeof ResizeObserver === 'function') new ResizeObserver(place).observe(photo);
  place();
}

/**
 * The button that shows or hides the annotations over the image; the choice is kept per project in this browser.
 * @param {HTMLElement} host The element that holds the image and the layer.
 * @param {any} projectId The project.
 * @returns {HTMLElement} The button.
 */
export const toggleButton = (host, projectId) => {
  let on = showAnnotations(projectId);
  /* the name says what a click does (a toggle with a fixed name does not tell its state); the choice is kept for every
     image of the project in this browser, and the tooltip says so */
  const apply = () => { host.classList.toggle('is-off', !on); button.textContent = t(on ? 'lightbox.annot_hide' : 'lightbox.annot_show'); };
  const button = el('button', { type: 'button', class: 'chip-btn', 'data-action': 'toggle-annotations', title: t('lightbox.annot_pref'), onclick: () => { on = !on; rememberShow(projectId, on); apply(); } });
  apply();
  return button;
};

/**
 * Reads the labels of the image (one request) and draws them: the layer goes into `host` (over the image), the
 * toggle, the legend and the key of pre-annotations into `panel`. Returns the AbortController of the request, so
 * moving to another image cancels it. `onListed` is called once the panel lists the annotations. A failure is said in the panel; the image stays as it was.
 * @param {any} projectId The project.
 * @param {any} imageId The image.
 * @param {HTMLElement} host Where the layer goes (over the image).
 * @param {HTMLElement} panel Where the toggle, the legend and the key go.
 * @param {(() => void)|null} [onListed] Called once the panel lists the annotations.
 * @returns {AbortController} The controller of the request.
 */
export function mountAnnotations(projectId, imageId, host, panel, onListed = null) {
  const controller = new AbortController();
  api('GET', `/projects/${projectId}/images/${imageId}/labels`, { signal: controller.signal }).then((data) => {
    const shapes = shapesOf(data.labels, data.classes, data.keypoints, data.attributes, data.class_colors);
    if (!shapes.length) {
      fill(panel, (data.labels || []).length ? null : el('p', { class: 'muted' }, t('lightbox.annot_none')));
      return;
    }
    const layer = annotationLayer(shapes);
    fill(host, layer);
    fitTags(layer, host, CHIPS);   // names and scores that would cover each other fold into a tick, as in the annotator (#3592)
    fitTagsOnResize(layer, host, CHIPS);
    fill(panel,
      el('div', { class: 'lb-annots-head' }, el('h3', null, t('lightbox.annots')), toggleButton(host, projectId)),
      legendList(shapes, host),
      attributeList(shapes),
      shapes.some((s) => s.pre) ? el('p', { class: 'muted small lb-pre-key' }, t('lightbox.annot_pre_key')) : null);
    if (onListed) onListed();
  }).catch((err) => {
    if (!err || err.name !== 'AbortError') fill(panel, el('p', { class: 'muted' }, t('lightbox.annot_error')));
  });
  return controller;
}
