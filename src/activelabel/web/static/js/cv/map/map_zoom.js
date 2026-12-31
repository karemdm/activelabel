// @ts-check
/* The zoom and the pan of the similarity map (#2251), as in Continuous Learning: +, −, Fit and the list of the keys
 * float at the bottom of the map; the wheel zooms where the pointer is; a drag pans with the Pan tool (H), with Space
 * held or with the middle button, and a drag with Select pans too (a click still picks a cluster); + − and 0 zoom
 * and fit while the map has the focus, and ? lists the keys. The view itself is pure (map_view.js). */
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { HOME, ZOOM_STEP, panView, sameView, zoomView } from './map_view.js';

/** One press of Shift + an arrow moves the zoomed map by this fraction of the canvas. */
const KEY_PAN = 0.2;

/** What Shift + an arrow does to the view: how far the map moves across and down (the map follows the arrow). */
const PAN_KEYS = { ArrowLeft: [KEY_PAN, 0], ArrowRight: [-KEY_PAN, 0], ArrowUp: [0, KEY_PAN], ArrowDown: [0, -KEY_PAN] };

/** A move shorter than this (CSS pixels) is a click, not a pan. */
export const PAN_PX = 4;

/**
 * What the zoom of a map is given.
 * @typedef {object} ZoomOptions
 * @property {HTMLElement} box The box of the map (the canvas and what lies over it).
 * @property {HTMLCanvasElement} canvas The canvas, which has the focus for the keys.
 * @property {() => import('./map_view.js').MapView} view The view now.
 * @property {(view: import('./map_view.js').MapView) => void} setView Shows another view.
 * @property {() => boolean} panning Whether the Pan tool is on.
 */

/**
 * What a key pressed on the map does to its view.
 * @param {{key: string, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean}} e The key.
 * @returns {string|null} `in`, `out`, `fit` or `keys`; null for any other key.
 */
export function zoomKey(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  return { '+': 'in', '=': 'in', '-': 'out', '−': 'out', 0: 'fit', '?': 'keys' }[e.key] ?? null;
}

/**
 * The keys of the map and what each does, for the list the "?" opens.
 * @returns {string[][]} The key and what it does, each.
 */
export function mapKeys() {
  return [
    ['V', t('groups.select')], ['B', t('sel.box')], ['L', t('groups.draw')], ['H', t('sel.pan')],
    [t('sim.key_space'), t('sel.pan')], [t('sim.key_wheel'), `${t('sim.zoom_in')} / ${t('sim.zoom_out')}`],
    ['+', t('sim.zoom_in')], ['−', t('sim.zoom_out')], ['0', t('sim.zoom_fit')],
    [t('sim.key_arrows'), t('sim.key_step')], [`Shift + ${t('sim.key_arrows')}`, t('sel.pan')], ['Enter', t('sim.key_pick')], ['Esc', t('sim.key_clear')], ['C', t('sim.show_clusters')],
  ];
}

/**
 * One floating button of the zoom.
 * @param {string} name Its icon.
 * @param {string} label Its name and tooltip.
 * @param {string} key Its key.
 * @param {() => void} onclick What it does.
 * @returns {HTMLButtonElement} The button.
 */
function zoomButton(name, label, key, onclick) {
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'icon-btn small', 'aria-label': label, title: `${label} (${key})`, 'aria-keyshortcuts': key, onclick }, icon(name, 16)));
}

/**
 * The list of the keys, under the "?" button (a native popover, on top of the page).
 * @returns {{button: HTMLButtonElement, panel: HTMLElement, toggle: () => void, close: () => void}} The button, the list,
 *   what opens or closes it and what closes it.
 */
function keysPanel() {
  const panel = el('div', { class: 'sim-keys-panel', id: 'sim-keys-panel', role: 'dialog', 'aria-label': t('sim.keys_title'), hidden: true },
    el('p', { class: 'sim-keys-title' }, t('sim.keys_title')),
    el('dl', null, ...mapKeys().flatMap(([key, what]) => [el('dt', null, el('kbd', null, key)), el('dd', null, what)])));
  const toggle = () => { panel.hidden = !panel.hidden; button.setAttribute('aria-expanded', String(!panel.hidden)); };
  const button = zoomButton('help', t('sim.keys_title'), '?', toggle);
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', 'sim-keys-panel');
  const close = () => { if (!panel.hidden) toggle(); };
  return { button, panel, toggle, close };
}

/**
 * The zoom and the pan of a map.
 * @param {ZoomOptions} o What it works on.
 * @returns {{node: HTMLElement, canPick: () => boolean, reset: () => void}} The floating controls (put them in the
 *   box), whether a click on the canvas picks (not when it ends a pan) and what comes back to the whole map.
 */
export function mapZoom(o) {
  const z = { o, drag: null, moved: false, space: false };
  const keys = keysPanel();
  const node = el('div', { class: 'sim-zoom' },
    zoomButton('plus', t('sim.zoom_in'), '+', () => zoomBy(z, ZOOM_STEP)),
    zoomButton('minus', t('sim.zoom_out'), '−', () => zoomBy(z, 1 / ZOOM_STEP)),
    zoomButton('expand', t('sim.zoom_fit'), '0', () => show(z, HOME)),
    keys.button, keys.panel);
  o.box.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomBy(z, e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, fraction(o.box, e));
  }, { passive: false });
  o.box.addEventListener('pointerdown', (e) => { if (!node.contains(/** @type {Node} */ (e.target))) keys.close(); down(z, e); }, true);   // first: Space or the middle button pan over any tool
  o.box.addEventListener('pointermove', (e) => move(z, e));
  o.box.addEventListener('pointerup', () => up(z));
  o.box.addEventListener('pointercancel', () => up(z));
  node.addEventListener('keydown', (e) => {   // Esc with the focus on the "?" button or inside the list closes the list
    if (e.key !== 'Escape' || keys.panel.hidden) return;
    e.stopPropagation();
    keys.toggle();
    keys.button.focus();
  });
  o.canvas.addEventListener('keydown', (e) => onKey(z, keys, e));
  o.box.addEventListener('keydown', (e) => holdSpace(z, e));
  o.box.addEventListener('keyup', (e) => { if (e.key === ' ') { z.space = false; o.box.classList.toggle('is-pan', o.panning()); } });
  return { node, canPick: () => !z.moved, reset: () => show(z, HOME) };
}

/** Whether the target of a key types text (a field keeps its Space). @param {EventTarget|null} target @returns {boolean} */
const isField = (target) => target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName);

/**
 * The place of a pointer in the box, as a fraction of its side.
 * @param {HTMLElement} box The box of the map.
 * @param {{clientX: number, clientY: number}} e The pointer.
 * @returns {number[]} `[x, y]`, 0..1 inside the box.
 */
export function fraction(box, e) {
  const rect = box.getBoundingClientRect();
  return [(e.clientX - rect.left) / (rect.width || 1), (e.clientY - rect.top) / (rect.height || 1)];
}

/** Shows a view, unless it is the one shown. @param {*} z The zoom. @param {import('./map_view.js').MapView} view */
function show(z, view) {
  if (!sameView(view, z.o.view())) z.o.setView(view);
}

/** A press starts a pan: with the Pan tool or Select on the canvas, with Space held or the middle button anywhere.
 *  @param {*} z The zoom. @param {PointerEvent} e The press. */
function down(z, e) {
  z.moved = false;
  const onCanvas = e.target === z.o.canvas;
  const pans = e.button === 1 || (e.button === 0 && (z.space || onCanvas));
  if (!pans || (e.target instanceof Element && e.target.closest('.sim-zoom, .sim-mode'))) return;
  z.drag = { x: e.clientX, y: e.clientY, view: z.o.view(), forced: e.button === 1 || z.space || z.o.panning() };
  if (z.drag.forced) { e.preventDefault(); e.stopPropagation(); z.o.box.setPointerCapture?.(e.pointerId); }   // the tool under it does not start
}

/** Moves the map with the pointer once it went past PAN_PX. @param {*} z The zoom. @param {PointerEvent} e The move. */
function move(z, e) {
  if (!z.drag) return;
  const dx = e.clientX - z.drag.x;
  const dy = e.clientY - z.drag.y;
  if (!z.moved && Math.hypot(dx, dy) < PAN_PX) return;
  if (!z.moved && !z.drag.forced && z.o.view().zoom === 1) { z.drag = null; return; }   // nothing to pan at the whole map
  z.moved = true;
  const rect = z.o.box.getBoundingClientRect();
  show(z, panView(z.drag.view, dx / (rect.width || 1), dy / (rect.height || 1)));
}

/** Ends a pan. @param {*} z The zoom. */
function up(z) {
  z.drag = null;
  setTimeout(() => { z.moved = false; });   // the click that ends a pan picks nothing
}

/**
 * Zooms, fits or lists the keys from the keyboard.
 * @param {*} z The zoom.
 * @param {{toggle: () => void, close: () => void}} keys The list of the keys.
 * @param {KeyboardEvent} e The key.
 */
function onKey(z, keys, e) {
  if (e.key === 'Escape') keys.close();
  if (e.shiftKey && e.key in PAN_KEYS) {   // the keyboard pans a zoomed map (the arrows alone go through the clusters)
    e.preventDefault();
    const [du, dv] = PAN_KEYS[e.key];
    show(z, panView(z.o.view(), du, dv));
    return;
  }
  const what = zoomKey(e);
  if (!what) return;
  e.preventDefault();
  if (what === 'keys') keys.toggle();
  else if (what === 'fit') show(z, HOME);
  else zoomBy(z, what === 'in' ? ZOOM_STEP : 1 / ZOOM_STEP);
}

/**
 * Zooms keeping a point of the map where it is.
 * @param {*} z The zoom.
 * @param {number} factor More than 1 zooms in.
 * @param {number[]} [at] The fraction of the map that stays put (the middle by default).
 */
function zoomBy(z, factor, at) {
  show(z, zoomView(z.o.view(), factor, at));
}

/** Space held on the map pans with any tool (not in a field, where it types). @param {*} z The zoom. @param {KeyboardEvent} e The key. */
function holdSpace(z, e) {
  if (e.key !== ' ' || isField(e.target)) return;
  e.preventDefault();   // the page does not scroll under the map
  if (z.space) return;
  z.space = true;
  z.o.box.classList.add('is-pan');
}
