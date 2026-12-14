// @ts-check
/* The annotations drawn over the image of the lightbox (read-only, #339): boxes, polygons, keypoints and image
   classes with the colour of their class, a legend, and pre-annotations (dashed, with their score) told apart
   from ground truth. The geometry and colour logic is plain functions; the DOM parts only place what they return. */
import { api } from '../shell/api.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { labelValues, valueText } from './attributes.js';

const CLASS_COLOURS = 12;   // --cls-1..12 in tokens.css; a project with more classes reuses the colours
const SVG_NS = 'http://www.w3.org/2000/svg';
const PREF_KEY = 'al-lightbox-annotations';

/** The colour token of a class: its place in the project's class list picks one of the palette, so the same class
 *  has the same colour in every image; a class the project does not list gets the neutral colour. */
export function classColour(classes, name) {
  const at = (classes || []).indexOf(name);
  return at < 0 ? 'var(--cls-none)' : `var(--cls-${(at % CLASS_COLOURS) + 1})`;
}

/** The CSS class of a class chip: `is-repeat` (dashed edge) from the 13th class on, whose colour repeats one of the
 *  first twelve, so two classes never look identical in a legend; empty for the others. */
export function classChipClass(classes, name) {
  return (classes || []).indexOf(name) >= CLASS_COLOURS ? 'is-repeat' : '';
}

/** Where an image of `imgW` x `imgH` is drawn inside a box of `boxW` x `boxH` with `object-fit: contain`
 *  (centred, scaled to fit): the rectangle, in the box's pixels, the annotation layer must cover. */
export function containedRect(boxW, boxH, imgW, imgH) {
  if (!(boxW > 0 && boxH > 0 && imgW > 0 && imgH > 0)) return { x: 0, y: 0, w: boxW || 0, h: boxH || 0 };
  const scale = Math.min(boxW / imgW, boxH / imgH);
  const w = imgW * scale;
  const h = imgH * scale;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}

const pct = (v) => Math.round(Math.min(1, Math.max(0, v)) * 1e4) / 100;   // relative 0..1 -> percent, two decimals

function boxOf(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const x = pct(bbox[0]);
  const y = pct(bbox[1]);
  return { x, y, w: Math.min(100 - x, pct(bbox[2])), h: Math.min(100 - y, pct(bbox[3])) };
}

/** The shapes to draw for the labels of one image (the API's `labels`), in percent of the image: `kind` is
 *  `box`, `polygon`, `keypoints` or `class` (a class of the whole image); regression values are not drawn.
 *  A label with a `score` is a pre-annotation (`pre`). `bbox` is `{x, y, w, h}`, `rings` lists of `[x, y]`, `points`
 *  `{x, y, v, name?}` (v: 1 hidden, 2 visible; points not labeled, v 0, are left out; `name` when the project names
 *  its points) and `lines` of a keypoints shape `{from: {x, y}, to: {x, y}}`: the project's skeleton lines whose two
 *  points are both labeled (#315). `schema` is the project's `{names, skeleton}` (the API's `keypoints`). Each shape
 *  has the `values` of the project's label attributes for its class (#702, see `labelValues`; empty without any). */
export function shapesOf(labels, classes, schema, attributes) {
  const names = (schema && schema.names) || [];
  const skeleton = (schema && schema.skeleton) || [];
  const shapes = [];
  for (const lb of labels || []) {
    if (typeof lb.value === 'number') continue;
    const shape = { label: lb.label, colour: classColour(classes, lb.label), pre: typeof lb.score === 'number', score: lb.score ?? null,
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

/** Where the name chip of a shape goes (percent of the image): the top-left of the box, of the polygon's
 *  bounds, or of the keypoints. Null for a class of the whole image (those stack in a corner). */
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

/** One entry per class present: `{name, colour, count, pre}` (pre: how many are pre-annotations), most frequent first. */
export function legendOf(shapes) {
  const byName = new Map();
  for (const s of shapes) {
    const entry = byName.get(s.label) || { name: s.label, colour: s.colour, count: 0, pre: 0 };
    entry.count += 1;
    if (s.pre) entry.pre += 1;
    byName.set(s.label, entry);
  }
  return [...byName.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** A shape's text on the image: the class, with the confidence of a pre-annotation ("cat 87%"). */
export const chipText = (shape) => (shape.pre ? `${shape.label} ${Math.round(shape.score * 100)}%` : shape.label);

const svg = (tag, attrs) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
};

const ringPoints = (ring) => ring.map((p) => `${p[0]},${p[1]}`).join(' ');

/** The layer over the image: an SVG of boxes and polygons in a 0..100 box (strokes keep their width when it
 *  scales), HTML dots for keypoints and name chips. It fills its parent, so the caller sizes the parent to the
 *  drawn image (see containedRect). */
export function annotationLayer(shapes) {
  const drawing = svg('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'lb-svg', 'aria-hidden': 'true' });
  const layer = el('div', { class: 'lb-layer', 'aria-hidden': 'true' }, drawing);
  const corner = el('div', { class: 'lb-corner' });
  for (const s of shapes) {
    const style = `--c:${s.colour}`;
    const common = { class: `lb-shape${s.pre ? ' is-pre' : ''}`, style, 'vector-effect': 'non-scaling-stroke', 'data-label': s.label };
    if (s.kind === 'box') {
      drawing.appendChild(svg('rect', { ...common, x: s.bbox.x, y: s.bbox.y, width: s.bbox.w, height: s.bbox.h }));
    } else if (s.kind === 'polygon') {
      for (const ring of s.rings) drawing.appendChild(svg('polygon', { ...common, points: ringPoints(ring) }));
    } else if (s.kind === 'keypoints') {
      if (s.bbox) drawing.appendChild(svg('rect', { ...common, x: s.bbox.x, y: s.bbox.y, width: s.bbox.w, height: s.bbox.h }));
      for (const line of s.lines || []) {
        drawing.appendChild(svg('line', { class: `lb-line${s.pre ? ' is-pre' : ''}`, style, 'vector-effect': 'non-scaling-stroke', 'data-label': s.label, x1: line.from.x, y1: line.from.y, x2: line.to.x, y2: line.to.y }));
      }
      s.points.forEach((p) => layer.appendChild(el('span', { class: `lb-dot${p.v === 1 ? ' is-hidden' : ''}${s.pre ? ' is-pre' : ''}`, 'data-label': s.label, title: p.name || null, style: `${style};left:${p.x}%;top:${p.y}%` })));
    }
    const at = anchorOf(s);
    if (at) layer.appendChild(el('span', { class: `lb-chip${s.pre ? ' is-pre' : ''}${at.y < 8 ? ' is-low' : ''}${at.x > 70 ? ' is-right' : ''}`, 'data-label': s.label, style: `${style};left:${at.x}%;top:${at.y}%` }, chipText(s)));
    else if (s.kind === 'class') corner.appendChild(el('span', { class: `lb-chip static${s.pre ? ' is-pre' : ''}`, 'data-label': s.label, style }, chipText(s)));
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
 * The text list of the annotations (also for a screen reader): a colour swatch, the class, how many; a note for the
 * pre-annotations (dashed on the image) among them. Given the layer, each class has a checkbox that shows or hides
 * its objects on the image (#864).
 * @param {*[]} shapes The shapes of the image.
 * @param {HTMLElement|null} [host] The layer over the image, when the classes can be hidden.
 * @returns {HTMLElement} The list.
 */
export function legendList(shapes, host = null) {
  const entries = legendOf(shapes);
  return el('ul', { class: 'lb-legend' }, ...entries.map((e, i) => {
    const swatch = el('span', { class: 'lb-swatch', style: `--c:${e.colour}`, 'aria-hidden': 'true' });
    const name = el('span', { class: 'lb-legend-name' }, e.name);
    const count = el('span', { class: 'muted' }, `× ${e.count}`);
    const pre = e.pre ? el('span', { class: 'tag tag-pre' }, t('lightbox.annot_pre', { n: e.pre })) : null;
    if (!host) return el('li', null, swatch, name, count, pre);
    const id = `lb-cls-${i}`;
    return el('li', null,
      el('input', { type: 'checkbox', id, checked: true, onchange: (ev) => showClass(host, e.name, ev.target.checked) }),
      el('label', { for: id, class: 'lb-legend-label' }, swatch, name, count), pre);
  }));
}

/** The attribute values of each object (#702): "cat 1" then `name: value` pairs, a default value muted. Null when no
 *  object has an attribute. */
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
      el('span', { class: 'lb-swatch', style: `--c:${s.colour}`, 'aria-hidden': 'true' }),
      el('strong', null, `${s.label} ${n}`),
      el('span', { class: 'lb-attr-values' }, ...s.values.map((v) => el('span', { class: `lb-attr${v.isDefault ? ' is-default' : ''}`,
        title: v.isDefault ? t('lightbox.attr_default') : null }, `${v.name}: ${valueText(v.value)}`)))))));
}

/** Whether the person wants the annotations shown (remembered; on by default). */
export function showAnnotations() {
  try { return localStorage.getItem(PREF_KEY) !== 'off'; } catch (err) { return true; }
}

/** Remembers whether the annotations are shown. */
export function rememberShow(on) {
  try { localStorage.setItem(PREF_KEY, on ? 'on' : 'off'); } catch (err) { /* not remembered */ }
}

/** Puts the layer exactly over the drawn image: `object-fit: contain` leaves bars when the box and the image have
 *  other proportions, and the shapes are relative to the image, not to the box. */
export function placeLayer(photo, host, size) {
  const r = containedRect(photo.clientWidth, photo.clientHeight, photo.naturalWidth || size.w, photo.naturalHeight || size.h);
  Object.assign(host.style, { left: `${photo.offsetLeft + r.x}px`, top: `${photo.offsetTop + r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
}

/** Keeps `host` over the image while it loads and whenever the window or the lightbox is resized. */
export function followImage(photo, host, size) {
  const place = () => placeLayer(photo, host, size);
  photo.addEventListener('load', place);
  if (typeof ResizeObserver === 'function') new ResizeObserver(place).observe(photo);
  place();
}

const toggleButton = (host) => {
  let on = showAnnotations();
  /* the name says what a click does (a toggle with a fixed name does not tell its state); the choice is kept for every
     image and project in this browser, and the tooltip says so */
  const apply = () => { host.classList.toggle('is-off', !on); button.textContent = t(on ? 'lightbox.annot_hide' : 'lightbox.annot_show'); };
  const button = el('button', { type: 'button', class: 'chip-btn', 'data-action': 'toggle-annotations', title: t('lightbox.annot_pref'), onclick: () => { on = !on; rememberShow(on); apply(); } });
  apply();
  return button;
};

/** Reads the labels of the image (one request) and draws them: the layer goes into `host` (over the image), the
 *  toggle, the legend and the key of pre-annotations into `panel`. Returns the AbortController of the request, so
 *  moving to another image cancels it. A failure is said in the panel; the image stays as it was. */
export function mountAnnotations(projectId, imageId, host, panel) {
  const controller = new AbortController();
  api('GET', `/projects/${projectId}/images/${imageId}/labels`, { signal: controller.signal }).then((data) => {
    const shapes = shapesOf(data.labels, data.classes, data.keypoints, data.attributes);
    if (!shapes.length) {
      fill(panel, (data.labels || []).length ? null : el('p', { class: 'muted' }, t('lightbox.annot_none')));
      return;
    }
    fill(host, annotationLayer(shapes));
    fill(panel,
      el('div', { class: 'lb-annots-head' }, el('h3', null, t('lightbox.annots')), toggleButton(host)),
      legendList(shapes, host),
      attributeList(shapes),
      shapes.some((s) => s.pre) ? el('p', { class: 'muted small lb-pre-key' }, t('lightbox.annot_pre_key')) : null);
  }).catch((err) => {
    if (!err || err.name !== 'AbortError') fill(panel, el('p', { class: 'muted' }, t('lightbox.annot_error')));
  });
  return controller;
}
