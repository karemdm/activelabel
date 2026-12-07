// @ts-check
/* The labels drawn over the thumbnails of the gallery (#863): boxes, polygons and keypoints in the colour of their
 * class, over the whole image (the gallery does not cut its thumbnails), read only for the cards that come into view (a few requests at a time, each image once), so a page of
 * hundreds of thumbnails scrolls without waiting for them. */
import { annotationLayer, shapesOf } from './viewer_labels.js';
import { api } from '../shell/api.js';
import { el } from '../shell/dom.js';

/** Requests of labels running at the same time. */
export const AT_ONCE = 4;

/** The thumbnail sizes the slider offers, in pixels (the narrowest column of the grid). */
export const THUMB_SIZE = { min: 120, max: 320, step: 10, start: 170 };

const PREF_KEY = 'al-gallery-labels';

/**
 * Where the layer of an image goes inside its square thumbnail, which shows the whole image in the gallery
 * (`object-fit: contain`, centred, so no label near an edge is cut away): percent of the square. The shapes are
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
  try { return localStorage.getItem(PREF_KEY) !== 'off'; } catch (err) { return true; }
}

/**
 * Remembers whether the labels are drawn on the thumbnails.
 * @param {boolean} on On or off.
 */
export function rememberLabels(on) {
  try { localStorage.setItem(PREF_KEY, on ? 'on' : 'off'); } catch (err) { /* not remembered */ }
}

/**
 * The labels of the thumbnails of one grid. `decorate` is given to the grid: each card of an image with labels waits
 * until it is in view (and the labels are on), then its labels are read and drawn over the image.
 * @param {{projectId: number}} o The project.
 * @returns {{decorate: (li: HTMLElement, img: *) => void, setOn: (on: boolean) => void, on: () => boolean}} The handles.
 */
export function thumbLabels(o) {
  let on = labelsOn();
  const cache = new Map();          // image id -> shapes, read once while the gallery is open
  const cards = new WeakMap();      // card -> image
  const waiting = new Set();        // cards in view whose labels are not drawn yet
  const queue = [];
  let running = 0;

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

  async function draw(li) {
    const img = cards.get(li);
    if (!img || !li.isConnected) return;
    let shapes = cache.get(img.id);
    if (!shapes) {
      try {
        const data = await api('GET', `/projects/${o.projectId}/images/${img.id}/labels`);
        shapes = shapesOf(data.labels, data.classes, data.keypoints, data.attributes);
      } catch (err) {
        return;   // the thumbnail stays as it is; the image window says why when it is opened
      }
      cache.set(img.id, shapes);
    }
    if (on && li.isConnected) place(li, img, shapes);
  }

  function pump() {
    while (running < AT_ONCE && queue.length) {
      const li = queue.shift();
      running += 1;
      draw(li).finally(() => { running -= 1; pump(); });
    }
  }

  function inView(li) {
    if (!on) { waiting.add(li); return; }
    queue.push(li);
    pump();
  }

  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => entries.forEach((e) => {
      if (!e.isIntersecting) return;
      observer.unobserve(e.target);
      inView(/** @type {HTMLElement} */ (e.target));
    }), { rootMargin: '200px' })
    : null;

  return {
    decorate: (li, img) => {
      if (!img.labels) return;
      cards.set(li, img);
      if (observer) observer.observe(li); else inView(li);
    },
    setOn: (next) => {
      on = next;
      rememberLabels(on);
      if (!on) return;
      const again = [...waiting].filter((li) => li.isConnected);
      waiting.clear();
      again.forEach(inView);
    },
    on: () => on,
  };
}
