import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, Element: window.Element })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { HOME } = await import('../../../../src/activelabel/web/static/js/cv/map/map_view.js');
const { fraction, mapKeys, mapZoom, zoomKey } = await import('../../../../src/activelabel/web/static/js/cv/map/map_zoom.js');

setMessages({ 'sim.zoom_in': 'Zoom in', 'sim.zoom_out': 'Zoom out', 'sim.zoom_fit': 'Fit the map', 'sim.keys_title': 'Keys of the map', 'sel.pan': 'Pan', 'groups.select': 'Select' }, 'en');

/** A map box of 400 × 400 pixels at the top left of the page, with its zoom. */
function zoomed(panning = false) {
  const box = document.createElement('div');
  const canvas = document.createElement('canvas');
  box.append(canvas);
  box.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400 });
  document.body.replaceChildren(box);
  const views = [];
  const state = { view: HOME };
  const zoom = mapZoom({ box, canvas, view: () => state.view, setView: (v) => { state.view = v; views.push(v); }, panning: () => panning });
  box.append(zoom.node);
  return { box, canvas, zoom, state, views };
}

const pointer = (target, type, x, y, button = 0) => target.dispatchEvent(new window.MouseEvent(type, { clientX: x, clientY: y, button, bubbles: true }));

test('#2251: + − 0 and ? are the keys of the zoom; with a modifier they are not', () => {
  assert.deepEqual(['+', '=', '-', '−', '0', '?', 'a'].map((key) => zoomKey({ key })), ['in', 'in', 'out', 'out', 'fit', 'keys', null]);
  assert.equal(zoomKey({ key: '+', ctrlKey: true }), null, 'Ctrl + is the zoom of the browser');
  assert.ok(mapKeys().some(([key, what]) => key === 'H' && what === 'Pan'));
});

test('#2251: the floating buttons zoom in, out and fit, and the "?" opens the list of the keys', () => {
  const { zoom, state } = zoomed();
  const [plus, minus, fit, keys] = zoom.node.querySelectorAll('button');
  assert.deepEqual([plus, minus, fit, keys].map((b) => b.getAttribute('aria-label')), ['Zoom in', 'Zoom out', 'Fit the map', 'Keys of the map']);
  plus.click();
  plus.click();
  assert.ok(state.view.zoom > 1.5);
  minus.click();
  assert.equal(state.view.zoom, 1.25);
  fit.click();
  assert.deepEqual(state.view, HOME);
  const panel = zoom.node.querySelector('#sim-keys-panel');
  assert.equal(panel.hidden, true);
  keys.click();
  assert.equal(panel.hidden, false);
  assert.equal(keys.getAttribute('aria-expanded'), 'true');
});

test('#2251: the keys on the canvas zoom and fit', () => {
  const { canvas, state } = zoomed();
  canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: '+', bubbles: true }));
  assert.equal(state.view.zoom, 1.25);
  canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: '0', bubbles: true }));
  assert.deepEqual(state.view, HOME);
});

test('#2251: the wheel zooms where the pointer is', () => {
  const { box, state } = zoomed();
  box.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -100, clientX: 300, clientY: 100, bubbles: true, cancelable: true }));
  assert.equal(state.view.zoom, 1.25);
  assert.ok(state.view.x > 0.5 && state.view.y < 0.5, 'towards the pointer');
  assert.deepEqual(fraction(box, { clientX: 100, clientY: 300 }), [0.25, 0.75]);
});

test('#2251: a drag on the canvas pans a zoomed map, and the click that ends it picks nothing', () => {
  const { canvas, zoom, state } = zoomed();
  state.view = { zoom: 2, x: 0.5, y: 0.5 };
  pointer(canvas, 'pointerdown', 200, 200);
  pointer(canvas, 'pointermove', 240, 200);
  assert.ok(Math.abs(state.view.x - 0.45) < 1e-9, 'the map follows the pointer');
  assert.equal(zoom.canPick(), false);
  pointer(canvas, 'pointerup', 240, 200);
  assert.equal(zoom.canPick(), false, 'the click right after the pan');
});

test('#2251: at the whole map a drag with Select is no pan; a small move is a click', () => {
  const { canvas, zoom, views } = zoomed();
  pointer(canvas, 'pointerdown', 200, 200);
  pointer(canvas, 'pointermove', 202, 201);
  assert.equal(zoom.canPick(), true);
  pointer(canvas, 'pointermove', 260, 200);
  assert.deepEqual(views, []);
});

test('Shift + an arrow pans a zoomed map from the keyboard; the arrows alone are left to the clusters', () => {
  const { canvas, state } = zoomed();
  state.view = { zoom: 2, x: 0.5, y: 0.5 };
  const press = (key, shiftKey) => canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
  press('ArrowRight', false);
  assert.equal(state.view.x, 0.5, 'the arrow alone does not pan');
  press('ArrowRight', true);
  assert.ok(state.view.x > 0.5 && state.view.y === 0.5, 'the view moves right');
  press('ArrowDown', true);
  assert.ok(state.view.y > 0.5);
  assert.ok(mapKeys().some(([key]) => key.startsWith('Shift')));
});

test('Esc on the "?" button closes the list of the keys and keeps the focus on the button', () => {
  const { zoom } = zoomed();
  document.body.append(zoom.node);
  const keys = zoom.node.querySelector('button[aria-controls="sim-keys-panel"]');
  keys.click();
  assert.equal(zoom.node.querySelector('#sim-keys-panel').hidden, false);
  keys.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(zoom.node.querySelector('#sim-keys-panel').hidden, true);
  assert.equal(keys.getAttribute('aria-expanded'), 'false');
});
