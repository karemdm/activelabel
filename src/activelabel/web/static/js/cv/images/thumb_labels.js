// @ts-check
/* The labels drawn over the thumbnails of the gallery (#863): boxes, polygons and keypoints in the color of their
 * class, over the whole image (the gallery does not cut its thumbnails), read only for the cards that come into view, so a page of hundreds of
 * thumbnails scrolls without waiting for them. The cards that come into view together are read in one request (GET
 * /projects/{id}/labels?ids=…, the classes of the project once, #1957), one request at a time, each image once. */
import { annotationLayer, shapesOf } from './viewer_labels.js';
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { readItem, writeItem } from '../../shell/storage.js';

/** Requests of labels running at the same time. */
export const AT_ONCE = 1;

/** Images read in one request (the server takes up to 200). */
export const PER_REQUEST = 60;

const PREF_KEY = 'al-gallery-labels';

/**
 * Where the layer of an image goes inside its square thumbnail, which shows the whole image in the gallery
 * (`object-fit: contain`, centered, so no label near an edge is cut away): percent of the square. The shapes are
 * relative to the image.
 * @param {number} w The width of the image in pixels.
 * @param {number} h The height of the image in pixels.
 * @returns {{left: number, top: number, width: number, height: number}} Percent of the thumbnail.
 */
export function fitBox(w, h) {
  if (!(w > 0 && h > 0) || w === h) return { left: 0, top: 0, width: 100, height: 100 };
  if (w > h) return { left: 0, top: ((1 - h / w) / 2) * 100, width: 100, height: (h / w) * 100 };
  return { left: ((1 - w / h) / 2) * 100, top: 0, width: (w / h) * 100, height: 100 };
}

/**
 * Whether the person wants the labels on the thumbnails (remembered; on by default).
 * @returns {boolean} On or off.
 */
export function labelsOn() {
  return readItem(PREF_KEY) !== 'off';
}

/**
 * Remembers whether the labels are drawn on the thumbnails.
 * @param {boolean} on On or off.
 */
function rememberLabels(on) {
  writeItem(PREF_KEY, on ? 'on' : 'off');
}

/**
 * What the labels of the thumbnails of one grid keep.
 * @typedef {object} ThumbLabels
 * @property {{projectId: number}} o The project.
 * @property {boolean} on Whether the labels are shown.
 * @property {Map<string, *[]>} cache The shapes of each image, read once while the gallery is open.
 * @property {WeakMap<HTMLElement, *>} cards The image of each card.
 * @property {Set<HTMLElement>} waiting Cards in view whose labels are not drawn yet (the labels are off).
 * @property {HTMLElement[]} queue Cards whose labels are to be read.
 * @property {number} running Reads in flight.
 * @property {IntersectionObserver|null} observer Tells when a card comes into view (none: every card at once).
 */

/**
 * The labels of the thumbnails of one grid. `decorate` is given to the grid: each card of an image with labels waits
 * until it is in view (and the labels are on), then its labels are read and drawn over the image.
 * @param {{projectId: number}} o The project.
 * @returns {{decorate: (li: HTMLElement, img: *) => void, setOn: (on: boolean) => void, on: () => boolean}} The handles.
 */
export function thumbLabels(o) {
  /** @type {ThumbLabels} */
  const labels = {
    o,
    on: labelsOn(),
    cache: new Map(), // image id -> shapes, read once while the gallery is open
    cards: new WeakMap(), // card -> image
    waiting: new Set(), // cards in view whose labels are not drawn yet
    queue: [],
    running: 0,
    observer: null,
  };
  labels.observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => entries.forEach((e) => {
      if (!e.isIntersecting) return;
      labels.observer.unobserve(e.target);
      inView(labels, /** @type {HTMLElement} */ (e.target));
    }), { rootMargin: '200px' })
    : null;
  return {
    decorate: (li, img) => {
      if (!img.labels && !img.suggestions) return;
      labels.cards.set(li, img);
      if (labels.observer) labels.observer.observe(li); else inView(labels, li);
    },
    setOn: (next) => {
      labels.on = next;
      rememberLabels(labels.on);
      if (!labels.on) return;
      const again = [...labels.waiting].filter((li) => li.isConnected);
      labels.waiting.clear();
      again.forEach((li) => inView(labels, li));
    },
    on: () => labels.on,
  };
}

/**
 * Draws the shapes over the image of a card (the names of the classes stay in the image window).
 * @param {HTMLElement} li The card.
 * @param {*} img The image.
 * @param {*[]} shapes Its shapes.
 */
function place(li, img, shapes) {
  const button = li.querySelector('.thumb-btn');
  if (!button) return;
  const old = button.querySelector('.thumb-labels');
  if (old) old.remove();
  const drawn = shapes.filter((s) => s.kind !== 'class');
  if (!drawn.length) return;
  const box = fitBox(img.width, img.height);
  button.appendChild(el('span', { class: 'thumb-labels', 'aria-hidden': 'true', style: `left:${box.left}%;top:${box.top}%;width:${box.width}%;height:${box.height}%` },
    annotationLayer(drawn)));
}
/**
 * Reads the labels of the images of some cards in one request, keeps their shapes and draws them.
 * @param {ThumbLabels} labels The labels of the grid.
 * @param {HTMLElement[]} cards The cards.
 */
async function drawAll(labels, cards) {
  const live = cards.filter((li) => li.isConnected && labels.cards.get(li));
  const ids = [...new Set(live.map((li) => labels.cards.get(li).id).filter((id) => !labels.cache.has(id)))];
  if (ids.length) {
    try {
      const data = await api('GET', `/projects/${labels.o.projectId}/labels?ids=${ids.map(encodeURIComponent).join(',')}`);
      ids.forEach((id) => labels.cache.set(id, shapesOf((data.images || {})[id] || [], data.classes, data.keypoints, data.attributes, data.class_colors)));
    } catch (err) {
      return;   // the thumbnails stay as they are; the image window says why when one is opened
    }
  }
  live.forEach((li) => {
    const img = labels.cards.get(li);
    const shapes = labels.cache.get(img.id);
    if (shapes && labels.on && li.isConnected) place(li, img, shapes);
  });
}
/** @param {ThumbLabels} labels */
function pump(labels) {
  while (labels.running < AT_ONCE && labels.queue.length) {
    const cards = labels.queue.splice(0, PER_REQUEST);
    labels.running += 1;
    drawAll(labels, cards).finally(() => { labels.running -= 1; pump(labels); });
  }
}
/**
 * A card came into view: its labels are asked for (with the ones that come into view together), or kept waiting while the labels are off.
 * @param {ThumbLabels} labels
 * @param {HTMLElement} li The card.
 */
function inView(labels, li) {
  if (!labels.on) { labels.waiting.add(li); return; }
  labels.queue.push(li);
  if (labels.queue.length === 1) queueMicrotask(() => pump(labels));   // the cards that come into view together go in one request
}
