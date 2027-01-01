import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createHotkeys } = await import('../../../../../src/activelabel/web/static/js/shell/hotkeys.js');
const { createShapeEditor } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_editor.js');
const { createPolygonEditor } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/polygon_editor.js');
const { followSelection } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/tools.js');
const kd = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/key_draw.js');

setMessages({ 'shapes.box': '{label}, box {n}', 'shapes.read_only': 'Read only', 'shapes.key_draw_on': 'Crosshair on', 'shapes.polygon': '{label}, polygon {n}', 'shapes.vertex': 'Vertex {n}' }, 'en');

/** A stand-in canvas: the image is 200 × 100 px on screen, inside a frame (the parent of the layers). */
function fakeCanvas() {
  const element = document.createElement('div');
  const frame = document.createElement('div');
  const layers = { labels: document.createElement('div'), suggestions: document.createElement('div'), handles: document.createElement('div') };
  frame.append(layers.labels, layers.suggestions, layers.handles);
  element.append(frame);
  document.body.replaceChildren(element);
  for (const layer of Object.values(layers)) layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  return { element, frame, layer: (name) => layers[name], layers };
}

const press = (code, o = {}) => document.dispatchEvent(new window.KeyboardEvent('keydown', { code, key: code === 'Enter' ? 'Enter' : code, bubbles: true, cancelable: true, ...o }));

/** The keys of a page (each test destroys them: they listen on the one document) with a box editor and the keyboard drawing on it. */
function make() {
  const canvas = fakeCanvas();
  const keys = createHotkeys({ doc: document, storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const changes = [];
  const editor = createShapeEditor({ canvas, classes: ['cat'], onChange: (labels) => changes.push(labels), onSelect: (p) => follow(p) });
  keys.register('annotator', [{ id: 'next', codes: ['ArrowRight'], description: () => 'next', handler: () => changes.push('next') }]);
  keys.activate('annotator');
  const follow = followSelection(keys, editor);
  let tool = 'select';
  const draw = kd.createKeyDraw({ canvas, keys, tool: () => tool });
  editor.show([], { key: 'a', size: { width: 200, height: 100 } });
  const pick = (id) => { tool = id; editor.setTool(id); draw.toolChanged(); };
  return { canvas, keys, editor, changes, draw, pick };
}

test('#2059: with the Box tool, Enter shows the crosshair, the arrows aim and two Enters draw a box', () => {
  const { canvas, keys, changes, draw, pick } = make();
  press('ArrowRight');
  assert.deepEqual(changes, ['next'], 'with the Select tool the arrows are the page’s');
  pick('box');
  press('Enter');
  assert.deepEqual(draw.at(), { x: 0.5, y: 0.5 }, 'the crosshair starts in the middle of the image on screen');
  assert.ok(canvas.element.classList.contains('is-key-drawing'));
  assert.ok(canvas.frame.querySelector('.shape-crosshair'));
  press('ArrowLeft', { shiftKey: true });
  press('ArrowUp');
  assert.deepEqual(draw.at(), { x: 0.4, y: 0.48 });
  press('Enter');
  for (let i = 0; i < 2; i += 1) press('ArrowRight', { shiftKey: true });
  press('ArrowDown', { shiftKey: true });
  press('Enter');
  const added = changes.at(-1);
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].bbox.map((v) => Math.round(v * 100) / 100), [0.4, 0.48, 0.2, 0.2]);
  assert.ok(keys.list().some((b) => b.label === kd.AIM_LIST), 'the help lists the aim keys while the Box tool is in use');
  press('ArrowRight');
  assert.notDeepEqual(changes.at(-1), 'next', 'the new box is selected, yet the arrows still aim');
  assert.deepEqual([draw.at().x, draw.at().y].map((v) => Math.round(v * 100) / 100), [0.61, 0.68]);
  keys.destroy();
});

test('#3599: with a drawing tool but no crosshair, the arrows still go through the queue', () => {
  const { keys, changes, draw, pick } = make();
  for (const tool of ['box', 'point', 'polygon']) {
    pick(tool);
    press('ArrowRight');
    assert.equal(changes.at(-1), 'next', `${tool}: no crosshair, the arrow is the page's`);
    assert.equal(draw.shown(), false);
  }
  pick('box');
  press('Enter');
  press('ArrowRight');
  assert.equal(draw.shown(), true, 'with the crosshair shown the arrows aim');
  assert.ok(draw.at().x > 0.5);
  keys.destroy();
});

test('#2059: the crosshair stays inside the image and goes away when the Select tool comes back', () => {
  const { canvas, keys, draw, pick, changes } = make();
  pick('point');
  press('Enter');
  for (let i = 0; i < 6; i += 1) press('ArrowLeft', { shiftKey: true });
  assert.equal(draw.at()?.x, 0);
  pick('select');
  assert.equal(draw.shown(), false);
  assert.equal(canvas.element.classList.contains('is-key-drawing'), false);
  assert.equal(canvas.frame.querySelector('.shape-crosshair'), null);
  press('ArrowRight');
  assert.equal(changes.at(-1), 'next');
  keys.destroy();
});

test('#2059 #2792: before a tool is picked the help lists Enter only; the arrows of keyboard drawing show with a drawing tool', () => {
  const lines = kd.drawHelp();
  assert.deepEqual(lines.map((b) => b.label), ['Enter']);
  assert.ok(lines.every((b) => b.codes.length === 0));
});

test('#2059: drawing a polygon from the keyboard, Enter adds a vertex and Shift + Enter closes it', () => {
  const canvas = fakeCanvas();
  const keys = createHotkeys({ doc: document, storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const changes = [];
  const editor = createPolygonEditor({ canvas, classes: ['cat'], onChange: (labels) => changes.push(labels) });
  editor.show([], { key: 'a', size: { width: 200, height: 100 } });
  editor.setTool('polygon');
  const draw = kd.createKeyDraw({ canvas, keys, tool: () => 'polygon' });
  draw.toolChanged();
  press('Enter');
  for (const code of ['', 'ArrowRight', 'ArrowDown']) {
    if (code) for (let i = 0; i < 2; i += 1) press(code, { shiftKey: true });
    press('Enter');
  }
  assert.equal(changes.length, 0, 'Enter added vertices, it did not close the polygon');
  press('Enter', { shiftKey: true });
  assert.equal(changes.length, 1);
  assert.equal(changes[0][0].polygons[0].length, 3);
  keys.destroy();
});

test('#3315: the help names what Enter does with the drawing tool of the project type, and with the tool in use', () => {
  const text = (task) => kd.drawHelp(task)[0].description();
  setMessages({ 'shapes.key_click': 'box', 'shapes.key_click_point': 'point', 'shapes.key_click_vertex': 'vertex' }, 'en');
  assert.equal(text(), 'box');
  assert.equal(text('keypoints'), 'point');
  assert.equal(text('segmentation'), 'vertex');
  assert.deepEqual(kd.drawHelp('segmentation').map((b) => b.label), ['Enter', 'Backspace', 'Alt + click', 'Drag', '. / ,', '[ / ]', 'Shift + click'], 'segmentation lists the keys of its drawing tools');
  assert.equal(kd.drawHelp('keypoints').length, 1);
  assert.deepEqual(['box', 'point', 'polygon', 'hole', 'select'].map(kd.clickText), ['shapes.key_click', 'shapes.key_click_point', 'shapes.key_click_vertex', 'shapes.key_click_vertex', 'shapes.key_click']);
});

test('the help names the mouse gestures of segmentation in the language of the page', () => {
  setMessages({ 'shapes.label_alt_click': 'Alt + clique', 'shapes.label_drag': 'Arrastar', 'shapes.label_shift_click': 'Shift + clique' }, 'pt');
  const listed = kd.drawHelp('segmentation').map((b) => (b.listLabel ? b.listLabel() : b.label));
  assert.deepEqual(listed, ['Enter', 'Backspace', 'Alt + clique', 'Arrastar', '. / ,', '[ / ]', 'Shift + clique']);
});
