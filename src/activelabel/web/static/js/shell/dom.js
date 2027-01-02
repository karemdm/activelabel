// @ts-check
/* Building and redrawing DOM nodes without HTML parsing of server text, and the icon set. */

/** The namespace of SVG elements, for `document.createElementNS`. */
export const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Escapes the characters that matter in HTML.
 * @param {*} s The value (turned into text first).
 * @returns {string} The escaped text.
 */
export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Appends children to a node: nodes as they are, arrays flattened, null/undefined/false skipped, anything else as text.
 * @template {Node} N
 * @param {N} node The parent.
 * @param {Array<*>} kids The children.
 * @returns {N} The parent, for chaining.
 */
export function append(node, kids) {
  for (const k of kids) {
    if (k == null || k === false) continue;
    if (Array.isArray(k)) append(node, k);
    else if (k instanceof Node) node.appendChild(k);
    else node.appendChild(document.createTextNode(String(k)));
  }
  return node;
}

/**
 * The address for the `href` of a link built from a saved or received URL (a CVAT or FiftyOne address, a job
 * result), only when it is an absolute http(s) one (#903): `javascript:`, `data:`, a relative path or anything
 * else gives null, so the link has no address (el() leaves it out) and cannot run or open anything.
 * @param {*} url The URL.
 * @returns {string|null} The URL, or null.
 */
export function safeHref(url) {
  const text = typeof url === 'string' ? url : '';
  return /^https?:\/\/[^\s]/i.test(text) ? text : null;
}

/**
 * A link that opens a saved or received URL in a new tab; without a safe address (see safeHref) it stays as a
 * disabled link with the same text, so the screen does not change shape.
 * @param {*} url The URL.
 * @param {object} props The other attributes (class, id...).
 * @param {...*} kids The text and icons of the link.
 * @returns {HTMLAnchorElement} The link.
 */
export function externalLink(url, props, ...kids) {
  const href = safeHref(url);
  return el('a', { ...props, href, target: href ? '_blank' : null, rel: href ? 'noopener' : null, 'aria-disabled': href ? null : 'true' }, ...kids);
}

/**
 * Builds a DOM element. Strings become text nodes, so server text is never parsed as HTML. `style` goes through
 *  the CSSOM (the Content-Security-Policy refuses a style attribute, #2102).
 * @param {string} tag The tag name.
 * @param {object|null} [props] The attributes (`class`, `html`, `style`, `on...` listeners); null or false ones are skipped.
 * @param {...*} kids The children: nodes, text or arrays of them.
 * @returns {any} The element (its type is that of the tag: input, button...).
 */
export function el(tag, props, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v; // only used with fixed, trusted markup (icons)
    else if (k === 'style') node.style.cssText = v; // through the CSSOM: the Content-Security-Policy refuses a style attribute
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  return append(node, kids);
}

/**
 * Sets the attributes of an element (an SVG one too), skipping null ones. `style` goes through the CSSOM: the
 * Content-Security-Policy refuses a style attribute (#2102).
 * @param {Element} node The element.
 * @param {Record<string, any>} attrs The attributes.
 * @returns {void}
 */
export function setAttrs(node, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'style') /** @type {HTMLElement | SVGElement} */ (node).style.cssText = String(v);
    else node.setAttribute(k, String(v));
  }
}

/**
 * Creates an SVG element: its attributes (null ones left out) and its children (like el(): nodes, texts, arrays;
 * null, undefined and false left out).
 * @param {string} tag The tag.
 * @param {Record<string, any> | null} [attrs] The attributes.
 * @param {...any} kids The children.
 * @returns {SVGElement} The element.
 */
export function svgEl(tag, attrs = null, ...kids) {
  const node = /** @type {SVGElement} */ (document.createElementNS(SVG_NS, tag));
  setAttrs(node, attrs || {});
  return append(node, kids);
}

/** Replaces a node's children. Optional parts are written `cond ? node : null`: like el(), this skips them
 *  (the DOM's own replaceChildren would print "null").
 * @template {Element} N
 * @param {N} node The node to empty and fill.
 * @param {any[]} nodes The new children (strings, nodes, arrays, or null to skip).
 * @returns {N} The same node.
 */
export const fill = (node, ...nodes) => {
  node.replaceChildren();
  return append(node, nodes);
};

/**
 * Adds children to a node, skipping null/undefined/false like el() does.
 * @template {Node} N
 * @param {N} node The node to add to.
 * @param {any[]} nodes The children (strings, nodes, arrays, or null to skip).
 * @returns {N} The same node.
 */
export const add = (node, ...nodes) => append(node, nodes);

/** The SVG paths of the icon set, by name (drawn by `icon`, 24 by 24 grid, stroke only). */
export const ICONS = {
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  wand: '<path d="m4 20 11-11"/><path d="m13 7 4 4"/><path d="M18 3v3M16.5 4.5h3M7 3v2M6 4h2"/>',   // pre-annotate: the model draws the suggestions
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',   // suggest the images worth labeling next
  filter: '<path d="M4 5h16l-6 7v6l-4 2v-8z"/>',   // Curation: sift the images and the labels
  star: '<path d="m12 4 2.5 5 5.5.8-4 3.9.9 5.5L12 16.6l-4.9 2.6.9-5.5-4-3.9 5.5-.8z"/>',
  classification: '<path d="M4 4h8l8 8-8 8-8-8z"/><circle cx="8.5" cy="8.5" r="1.2"/>',
  detection: '<rect x="4" y="6" width="16" height="12" rx="1" stroke-dasharray="3 2"/><path d="M4 6h4M4 6v4M20 18h-4M20 18v-4"/>',
  segmentation: '<path d="M5 15 3 8l6-4 5 3 6 1-2 8-7 3z"/>',
  keypoints: '<circle cx="12" cy="5" r="1.8"/><circle cx="6" cy="12" r="1.8"/><circle cx="18" cy="12" r="1.8"/><circle cx="9" cy="20" r="1.8"/><circle cx="15" cy="20" r="1.8"/><path d="M12 7v5M7.6 12H16.4M12 12l-2.2 6.5M12 12l2.2 6.5"/>',
  regression: '<path d="M4 4v16h16"/><circle cx="8" cy="15" r="1.2"/><circle cx="12" cy="11" r="1.2"/><circle cx="16" cy="12.5" r="1.2"/><circle cx="19" cy="7" r="1.2"/><path d="M6 17 19 6"/>',
  warning: '<path d="M12 3 2 20h20z"/><path d="M12 10v5M12 17.5v.5"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 3 3 5-6"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 16v4h16v-4"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5"/>',
  moon: '<path d="M20 14A8 8 0 0 1 10 4a8 8 0 1 0 10 10z"/>',
  monitor: '<rect x="3" y="5" width="18" height="12" rx="1"/><path d="M9 21h6M12 17v4"/>',   // the theme of the system, as in Continuous Learning (theme_system)
  fiftyone: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>',
  cvat: '<path d="M4 8V4h4M20 8V4h-4M4 16v4h4M20 16v4h-4"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5H5V6h5"/>',
  mix: '<circle cx="9" cy="12" r="5"/><circle cx="15" cy="12" r="5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',   // the zoom of the map (#2251)
  keyboard: '<path d="M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10"/>',   // the shortcuts of the annotator, as in Continuous Learning
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.4a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.2.9-1.2 1.7v.4M12 16.8v.2"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  chart: '<path d="M4 20V4M4 20h16M8 15l4-5 3 3 5-7"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  duplicate: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9M14.5 12v5M12 14.5h5"/>',   // a copy of the selected shape: the copy with a plus, so it is not read as Copy previous beside it
  chevron: '<path d="m6 9 6 6 6-6"/>',
  up: '<path d="m6 15 6-6 6 6"/>',   // move a class up in the settings (#4066), as in the Continuous Learning
  down: '<path d="m6 9 6 6 6-6"/>',
  merge: '<path d="M7 4v4a5 5 0 0 0 5 5h0a5 5 0 0 1 5 5v2"/><path d="M17 4v4a5 5 0 0 1-5 5"/><path d="m14 17 3 3 3-3"/>',   // merge a class into another (#4066)
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  trash: '<path d="M4 7h16M10 7V4h4v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
  images: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m21 16-5-5-8 8"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="5" cy="6" r="1"/><circle cx="5" cy="12" r="1"/><circle cx="5" cy="18" r="1"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/>',
  grip: '<circle cx="9" cy="6" r="1.3"/><circle cx="15" cy="6" r="1.3"/><circle cx="9" cy="12" r="1.3"/><circle cx="15" cy="12" r="1.3"/><circle cx="9" cy="18" r="1.3"/><circle cx="15" cy="18" r="1.3"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',   // Projects, as in the sidebar
  pulse: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',   // Activity, as in the sidebar and the top bar
  tick: '<path d="m5 12.5 4.5 4.5L19 7"/>',   // the choice in use in a menu
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  pointer: '<path d="M5 3l14 8-6 2-3 6z"/>',   // the annotator tools (#2081), as in Continuous Learning
  box: '<path d="M7 4H4v3M17 4h3v3M7 20H4v-3M17 20h3v-3M8 8h8v8H8z"/>',
  polygon: '<path d="M5 8l7-4 7 5-3 10-9-2z"/><circle cx="5" cy="8" r="1.6"/><circle cx="12" cy="4" r="1.6"/><circle cx="19" cy="9" r="1.6"/><circle cx="16" cy="19" r="1.6"/><circle cx="7" cy="17" r="1.6"/>',
  hole: '<path d="M5 8l7-4 7 5-3 10-9-2z"/><path d="M10 10.5l3-1.5 2.5 2.5-1.5 3-3.5-.5z" stroke-dasharray="2 1.6"/>',
  brush: '<path d="M14.5 4.5l5 5-7.5 7.5-5-5z"/><path d="M7 12l-2.5 2.5c-1.5 1.5-1 4.5-2 5.5 2.5 0 5-.5 6.5-2L11.5 16.5"/>',
  eraser: '<path d="M14 4l6 6-9 9H6l-3-3z"/><path d="M9 9l6 6M11 19h9"/>',
  point: '<circle cx="12" cy="12" r="3"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',   // the view adjustments of the annotator, as in Continuous Learning
  hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11M11 10V4.5a1.5 1.5 0 0 1 3 0V11M14 10.5V6a1.5 1.5 0 0 1 3 0v8a7 7 0 0 1-7 7h-.5a6 6 0 0 1-4.6-2.2L3.3 16a1.6 1.6 0 0 1 2.4-2.1L8 16"/>',
  expand: '<path d="M14 4h6v6M20 4l-6 6M10 20H4v-6M4 20l6-6"/>',
  collapse: '<path d="M20 10h-6V4M14 10l6-6M4 14h6v6M10 14l-6 6"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',   // pause a training or a pre-annotation (#3435), as in the Continuous Learning
  queue: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M5.5 8h1M5.5 12h1M5.5 16h1"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 13 9 5 9-5"/>',   // the Fill button of the annotator (#4082)
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',   // a shape a person drew (the Shapes tab, #4085)
  eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  fit: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
  undo: '<path d="M9 15 4 10l5-5"/><path d="M4 10h11a5 5 0 0 1 0 10h-4"/>',
  redo: '<path d="m15 15 5-5-5-5"/><path d="M20 10H9a5 5 0 0 0 0 10h4"/>',
  eye_off: '<path d="M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c6 0 10 6 10 6a17 17 0 0 1-3 3.6M6.5 7.5C3.8 9.3 2 12 2 12s4 6 10 6a9.7 9.7 0 0 0 3.5-.7M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',   // a flag for review (#4078)
  note: '<path d="M5 4h14v12l-4 4H5z"/><path d="M15 20v-4h4M8 9h8M8 13h5"/>',   // a note on an image (#4078)
  tag: '<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1.2"/>',   // the tags of an image on its card (#4593, the Continuous Learning's tag)
};

/**
 * An icon of the set as a decorative span (`aria-hidden`).
 * @param {string} name The icon name, a key of `ICONS`.
 * @param {number} [size] The width and height in pixels (default 18).
 * @returns {HTMLElement} The span.
 */
export const icon = (name, size = 18) =>
  el('span', {
    class: `icon icon-${name}`,
    'aria-hidden': 'true',
    html: `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg>`,
  });

/**
 * Redraws a box whose controls carry `data-act` keys and keeps keyboard focus on the same control
 *  (or on the first one when it is gone), so a refresh does not send the person back to the page top.
 * @param {any} box The box to redraw (an element).
 * @param {...*} nodes What goes in it now.
 */
export function redraw(box, ...nodes) {
  const key = box.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.act : null;
  fill(box, ...nodes);
  if (key == null) return;
  const keyed = [...box.querySelectorAll('[data-act]')];
  const again = keyed.find((x) => x.dataset.act === key && !x.disabled) || keyed.find((x) => !x.disabled);
  if (again) again.focus();
}
