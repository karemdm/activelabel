// @ts-check
/* The "Adjust the view" panel of the annotator, as in Continuous Learning (components/image-tune.js,
 * shell/image-tune.js): brightness, contrast and gamma sliders, a button back to the original, a Close (X) drawn as
 * a button, and a badge by the file name while the view is adjusted, so nobody forgets the picture is not as the
 * camera made it. The values are kept per project in the browser and change only how the image is drawn, never
 * the file, the thumbnails or the labels. The panel is not a modal: the image stays usable behind it, and Esc or its X
 * closes it. Gamma has no CSS filter function: a hidden SVG filter in the canvas does it (label-canvas.js
 * `gammaFilter` in Continuous Learning). */
import { el, icon } from '../../shell/dom.js';
import { nf2, num, t } from '../../shell/i18n.js';
import { readItem, writeItem, removeItem } from '../../shell/storage.js';

/** The image as it is (brightness and contrast in percent, gamma as a factor). */
export const ORIGINAL = Object.freeze({ brightness: 100, contrast: 100, gamma: 1 });

/** Range and step of each value (brightness and contrast in percent, gamma as a factor), as in Continuous Learning. */
export const LIMITS = Object.freeze({ brightness: { min: 40, max: 250, step: 5 }, contrast: { min: 40, max: 400, step: 5 }, gamma: { min: 0.4, max: 3, step: 0.05 } });

/** The id of the SVG filter of the gamma (one annotator per page). */
export const GAMMA_FILTER = 'annot-tune-gamma-filter';

/** @typedef {{brightness: number, contrast: number, gamma: number}} Tune */
/** @typedef {'brightness'|'contrast'|'gamma'} TuneName */

/** @type {TuneName[]} */
const NAMES = ['brightness', 'contrast', 'gamma'];

const SVG_NS = 'http://www.w3.org/2000/svg';

const keyOf = (/** @type {string|number} */ projectId) => `al-annotator-tune-${projectId}`;

/**
 * Whether the values leave the image as it is.
 * @param {Tune} tune The values.
 * @returns {boolean} True when all three are the original ones.
 */
export const isOriginal = (tune) => NAMES.every((name) => tune[name] === ORIGINAL[name]);

/**
 * Keeps a value inside its range; the original one when it is not a number.
 * @param {TuneName} name The value.
 * @param {unknown} value What was read.
 * @returns {number} The value inside its range.
 */
function clamp(name, value) {
  const { min, max } = LIMITS[name];
  const number = Number(value ?? Number.NaN);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : ORIGINAL[name];
}

/**
 * Reads the values kept for a project.
 * @param {string|number} projectId The project.
 * @returns {Tune} The values (the original ones when none are kept or the text is not usable).
 */
export function readTune(projectId) {
  try {
    const saved = JSON.parse(readItem(keyOf(projectId)) ?? '{}');
    return { brightness: clamp('brightness', saved?.brightness), contrast: clamp('contrast', saved?.contrast), gamma: clamp('gamma', saved?.gamma) };
  } catch {
    return { ...ORIGINAL };
  }
}

/**
 * Keeps the values of a project (the original ones remove the entry).
 * @param {string|number} projectId The project.
 * @param {Tune} tune The values.
 */
export function writeTune(projectId, tune) {
  if (isOriginal(tune)) removeItem(keyOf(projectId));
  else writeItem(keyOf(projectId), JSON.stringify(tune));
}

/**
 * The CSS filter of the values: the SVG filter of the gamma first when the gamma is not 1, as in Continuous Learning.
 * @param {Tune} tune The values.
 * @returns {string} The filter, `none` for the original image.
 */
export function filterOf(tune) {
  if (isOriginal(tune)) return 'none';
  const gamma = (tune.gamma ?? ORIGINAL.gamma) === ORIGINAL.gamma ? '' : `url(#${GAMMA_FILTER}) `;
  return `${gamma}brightness(${tune.brightness}%) contrast(${tune.contrast}%)`;
}

/**
 * The text of a value: a percent, or the gamma with two decimals.
 * @param {TuneName} name The value.
 * @param {number} value Its number.
 * @returns {string} The text.
 */
export const valueText = (name, value) => (name === 'gamma' ? nf2.format(value) : `${num(value)}%`);

/**
 * The hidden SVG with the filter of the gamma: one transfer function per channel whose exponent is 1 / gamma.
 * @returns {{svg: SVGElement, funcs: SVGElement[]}} The SVG and the functions of the three channels.
 */
function gammaFilter() {
  const funcs = [...'RGB'].map((channel) => {
    const func = document.createElementNS(SVG_NS, `feFunc${channel}`);
    for (const [name, value] of [['type', 'gamma'], ['amplitude', '1'], ['offset', '0'], ['exponent', '1']]) func.setAttribute(name, value);
    return func;
  });
  const transfer = document.createElementNS(SVG_NS, 'feComponentTransfer');
  transfer.append(...funcs);
  const filter = document.createElementNS(SVG_NS, 'filter');
  filter.setAttribute('id', GAMMA_FILTER);
  filter.setAttribute('color-interpolation-filters', 'sRGB');
  filter.append(transfer);
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [name, value] of [['class', 'tune-defs'], ['aria-hidden', 'true'], ['focusable', 'false'], ['width', '0'], ['height', '0']]) svg.setAttribute(name, value);
  svg.append(filter);
  return { svg, funcs };
}

/**
 * Draws the values: the image, the sliders, their numbers, the reset and the badge.
 * @param {object} s The state of the panel.
 */
function paint(s) {
  for (const func of s.gamma) func.setAttribute('exponent', String(1 / s.tune.gamma));
  s.target.style.setProperty('--tune-filter', filterOf(s.tune));
  for (const name of NAMES) {
    s.inputs[name].value = String(s.tune[name]);
    s.outputs[name].textContent = valueText(name, s.tune[name]);
  }
  s.reset.disabled = isOriginal(s.tune);
  s.badge.hidden = isOriginal(s.tune);
  s.onAdjusted(!isOriginal(s.tune));
}

/**
 * Keeps and draws new values.
 * @param {object} s The state of the panel.
 * @param {Tune} tune The values.
 */
function apply(s, tune) {
  s.tune = tune;
  writeTune(s.projectId, tune);
  paint(s);
}

/**
 * Opens or closes the panel. Closed with the focus inside, it gives the focus back to where it was when the panel
 * opened, the button of the toolbar (#3109).
 * @param {object} s The state of the panel.
 * @param {boolean} open True to open.
 */
function setOpen(s, open) {
  const inside = s.element.contains(document.activeElement);
  if (open && !inside) s.from = document.activeElement;
  s.element.hidden = !open;
  s.onToggle(open);
  if (open) s.inputs.brightness.focus();
  else if (inside && s.from instanceof HTMLElement && s.from.isConnected) s.from.focus();
}

/**
 * The slider of one value.
 * @param {object} s The state of the panel.
 * @param {TuneName} name The value.
 * @returns {HTMLElement} Its row: the name, the number and the slider.
 */
function tuneRow(s, name) {
  const { min, max, step } = LIMITS[name];
  const id = `annot-tune-${name}`;
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'range', class: 'tune-range', id, min, max, step, value: s.tune[name] }));
  input.addEventListener('input', () => apply(s, { ...s.tune, [name]: Number(input.value) }));
  s.inputs[name] = input;
  s.outputs[name] = el('output', { class: 'tune-value', for: id });
  return el('div', { class: 'tune-row' },
    el('div', { class: 'tune-head' }, el('label', { for: id }, t(`annotator.tune_${name}`)), s.outputs[name]), input);
}

/**
 * Makes the panel and the badge of a project.
 * @param {object} o The project whose values are kept, the element whose image takes the filter, what opening or
 *   closing does and what a change between the original and an adjusted view does.
 * @param {string|number} o.projectId The project whose values are kept.
 * @param {HTMLElement} o.target The element whose image takes the filter (the canvas box: its `.canvas-img` reads `--tune-filter`).
 * @param {(open: boolean) => void} [o.onToggle] Runs when the panel opens or closes.
 * @param {(on: boolean) => void} [o.onAdjusted] Runs when the view changes between the original and an adjusted one.
 * @returns {{element: HTMLElement, badge: HTMLElement, toggle: () => void, close: () => void, isOpen: () => boolean,
 *   reset: () => void}} The panel (hidden until opened), the badge (by the file name while adjusted; a click shows the
 *   original) and the commands.
 */
export function createImageTune({ projectId, target, onToggle = () => {}, onAdjusted = () => {} }) {
  const s = /** @type {any} */ ({ projectId, target, onToggle, onAdjusted, tune: readTune(projectId), inputs: {}, outputs: {} });
  const defs = gammaFilter();
  s.gamma = defs.funcs;
  target.append(defs.svg);
  s.reset = el('button', { type: 'button', class: 'btn small', onclick: () => apply(s, { ...ORIGINAL }) }, t('annotator.tune_reset'));
  const close = el('button', { type: 'button', class: 'icon-btn small tune-close', 'aria-label': t('annotator.tune_close'), title: t('annotator.tune_close'), onclick: () => setOpen(s, false) }, icon('close', 16));
  s.element = el('section', { class: 'annot-tune', hidden: true, 'aria-labelledby': 'annot-tune-title' },
    el('div', { class: 'tune-bar' }, el('h3', { class: 'tune-title', id: 'annot-tune-title' }, t('annotator.tune_title')), close),
    el('p', { class: 'muted tune-note' }, t('annotator.tune_note')),
    ...NAMES.map((name) => tuneRow(s, name)),
    el('div', { class: 'tune-actions' }, s.reset));
  s.badge = el('button', { type: 'button', class: 'annot-tune-badge', hidden: true, onclick: () => apply(s, { ...ORIGINAL }) }, t('annotator.tune_badge'));
  s.badge.addEventListener('pointerdown', (/** @type {Event} */ event) => event.stopPropagation());   // never a press on the image
  s.element.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    setOpen(s, false);
  });
  paint(s);
  return {
    element: s.element,
    badge: s.badge,
    toggle: () => setOpen(s, s.element.hidden),
    close: () => setOpen(s, false),
    isOpen: () => !s.element.hidden,
    reset: () => apply(s, { ...ORIGINAL }),
  };
}
