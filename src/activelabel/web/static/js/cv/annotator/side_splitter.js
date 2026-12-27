// @ts-check
/* The divider between the canvas and the side panel of the annotator (#1661), as in Continuous Learning
 * (components/label-splitter.js): drag it, or focus it and use the arrows (Home: narrowest, End: widest), to make the
 * panel wider or narrower; a double click goes back to the default width. The width is kept in the browser. On a phone
 * the panel is under the canvas, so the divider is hidden there (by CSS). */
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { readItem, writeItem } from '../../shell/storage.js';

/** Where the width of the panel is kept. */
export const SIDE_KEY = 'al-annotator-side';

/** The narrowest, the default and the widest side panel, in pixels. */
export const SIDE_WIDTH = { min: 240, default: 300, max: 520 };

/** How many pixels an arrow key moves the divider. */
export const STEP = 16;

/**
 * Keeps a width inside the allowed range.
 * @param {number} value The wanted width in pixels.
 * @returns {number} The width, whole pixels between the narrowest and the widest (the default for a non-number).
 */
export function clampWidth(value) {
  if (!Number.isFinite(value)) return SIDE_WIDTH.default;
  return Math.min(SIDE_WIDTH.max, Math.max(SIDE_WIDTH.min, Math.round(value)));
}

/**
 * The width a key gives the panel: the divider sits left of the panel, so ← widens it and → narrows it.
 * @param {string} key The `event.key`.
 * @param {number} width The width now.
 * @returns {number|undefined} The new width, or undefined for a key the divider does not use.
 */
export function widthForKey(key, width) {
  return /** @type {Record<string, number>} */ ({ ArrowLeft: width + STEP, ArrowRight: width - STEP, Home: SIDE_WIDTH.min, End: SIDE_WIDTH.max })[key];
}

/**
 * Makes the divider.
 * @param {object} o The element that carries the width and where the width is kept.
 * @param {HTMLElement} o.layout The element whose custom property `--side-w` is the width of the panel (its right edge is the panel's).
 * @param {import('../../shell/storage.js').Store} [o.storage] Where the width is kept (default: localStorage).
 * @returns {{element: HTMLElement, width: () => number, setWidth: (next: number) => void}} The divider and its width.
 */
export function createSplitter({ layout, storage = undefined }) {
  const kept = readItem(SIDE_KEY, null, storage);
  let width = clampWidth(Number(kept ?? SIDE_WIDTH.default));
  const element = el('div', {
    class: 'annot-splitter', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': t('annotator.resize_panel'),
    'aria-valuemin': String(SIDE_WIDTH.min), 'aria-valuemax': String(SIDE_WIDTH.max), title: t('annotator.resize_panel'),
  });
  const setWidth = (/** @type {number} */ next) => {
    width = clampWidth(next);
    layout.style.setProperty('--side-w', `${width}px`);
    element.setAttribute('aria-valuenow', String(width));
    writeItem(SIDE_KEY, String(width), storage);
  };
  element.addEventListener('pointerdown', (event) => { element.setPointerCapture?.(event.pointerId); element.dataset.dragging = 'true'; });
  element.addEventListener('pointermove', (event) => { if (element.dataset.dragging) setWidth(layout.getBoundingClientRect().right - event.clientX); });
  const stop = () => { delete element.dataset.dragging; };
  element.addEventListener('pointerup', stop);
  element.addEventListener('pointercancel', stop);
  element.addEventListener('keydown', (event) => {
    const next = widthForKey(event.key, width);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();   // Home/End and the arrows here move the divider, not the queue
    setWidth(next);
  });
  element.addEventListener('dblclick', () => setWidth(SIDE_WIDTH.default));
  if (kept !== null) layout.style.setProperty('--side-w', `${width}px`);   // never moved: the style sheet's width, narrower on a smaller screen
  element.setAttribute('aria-valuenow', String(width));
  return { element, width: () => width, setWidth };
}
