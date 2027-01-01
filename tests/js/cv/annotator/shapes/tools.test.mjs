import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const tools = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/tools.js');
const { createHotkeys } = await import('../../../../../src/activelabel/web/static/js/shell/hotkeys.js');

setMessages({ 'shapes.tool_select': 'Select', 'shapes.tools': 'Tools' }, 'en');

test('#1423: the tool column lists the tools with their key, marks the one in use and tells a click', () => {
  const picked = [];
  const bar = tools.toolBar({ current: 'select', onPick: (id) => picked.push(id), tools: [tools.TOOLS[0], { id: 'other', code: 'KeyO', label: 'O', text: 'x', icon: 'box' }] });
  const buttons = bar.element.querySelectorAll('.shape-tool');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
  assert.equal(buttons[0].title, 'Select (V)');
  assert.equal(buttons[0].getAttribute('aria-label'), 'V Select', 'the visible letter starts the accessible name (#2064)');
  assert.ok(buttons[0].querySelector('.icon-pointer'), 'each tool shows its icon, the letter of its key in the corner (#2081)');
  assert.equal(buttons[0].querySelector('.shape-tool-key').textContent, 'V');
  buttons[1].click();
  bar.setCurrent('other');
  assert.deepEqual(picked, ['other']);
  assert.equal(buttons[1].getAttribute('aria-pressed'), 'true');
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'false');
});

test('#1423: V picks the select tool', () => {
  const picked = [];
  const [v] = tools.toolBindings((id) => picked.push(id));
  assert.deepEqual(v.codes, ['KeyV']);
  v.handler();
  assert.deepEqual(picked, ['select']);
});

test('#1423: the arrows nudge by 1 pixel (Shift: 10), Esc lets go, Delete only when the page leaves it to the shapes', () => {
  const seen = [];
  const editor = { nudge: (x, y) => seen.push([x, y]), remove: () => seen.push('remove'), select: (p) => seen.push(['select', p]) };
  const all = tools.shapeBindings(editor);
  for (const b of all) b.handler();
  assert.deepEqual(seen.slice(0, 4), [[-1, 0], [-10, 0], [1, 0], [10, 0]]);
  assert.ok(seen.includes('remove'));
  assert.ok(all.every((b) => b.codes.length));
  assert.equal(tools.shapeBindings(editor, { remove: false }).some((b) => b.id === 'shapes.delete'), false);
});

test('#2059: Ctrl + the arrows resize a box by 1 pixel (Shift: 10), only for an editor that resizes', () => {
  const seen = [];
  const editor = { nudge() {}, resize: (x, y) => seen.push([x, y]), remove() {}, select() {} };
  const resizes = tools.shapeBindings(editor).filter((b) => b.id.startsWith('shapes.resize.'));
  assert.equal(resizes.length, 8);
  assert.ok(resizes.every((b) => b.mod && b.label.startsWith('Ctrl / ⌘ + ')));
  for (const b of resizes) b.handler();
  assert.deepEqual(seen.slice(0, 4), [[-1, 0], [-10, 0], [1, 0], [10, 0]]);
  assert.equal(tools.shapeBindings({ nudge() {}, remove() {}, select() {} }).some((b) => b.id.startsWith('shapes.resize.')), false);
});

test('#3104: the help lists the arrows that move a shape in one line, as it does Ctrl + the arrows', () => {
  const keys = createHotkeys({ storage: null });
  keys.register(tools.SHAPES_SCOPE, tools.shapeBindings({ nudge() {}, resize() {}, remove() {}, select() {} }));
  keys.activate(tools.SHAPES_SCOPE);
  const labels = keys.list().map((b) => b.label);
  assert.deepEqual(labels.filter((l) => /[←↑→↓]/.test(l)), [tools.NUDGE_LIST, tools.RESIZE_LIST]);
  keys.destroy();
});

test('#1423: the shapes scope is active only while a shape is selected', () => {
  const active = [];
  const keys = { register: () => {}, activate: (scope) => { active.push(scope); return () => active.splice(active.indexOf(scope), 1); } };
  const follow = tools.followSelection(keys, { nudge() {}, remove() {}, select() {} });
  follow(2);
  follow(3);
  assert.deepEqual(active, [tools.SHAPES_SCOPE]);
  follow(null);
  assert.deepEqual(active, []);
});

test('#1424: B picks the box tool and Ctrl+D copies the selected shape', () => {
  const picked = [];
  const b = tools.toolBindings((id) => picked.push(id)).find((x) => x.codes[0] === 'KeyB');
  b.handler();
  assert.deepEqual(picked, ['box']);
  assert.deepEqual(tools.TOOLS.map((x) => x.id), ['select', 'box', 'point', 'polygon', 'hole', 'brush', 'eraser', 'sam', 'pan']);
  let copied = 0;
  const dup = tools.shapeBindings({ nudge() {}, remove() {}, select() {}, duplicate: () => { copied += 1; } }).find((x) => x.id === 'shapes.duplicate');
  assert.equal(dup.mod, true);
  dup.handler();
  assert.equal(copied, 1);
});

test('#1425: the tools follow the project type, and a pose editor adds H, N and Shift+Delete to the keys', () => {
  assert.deepEqual(tools.toolsFor('detection').map((x) => x.id), ['select', 'box', 'pan']);
  assert.deepEqual(tools.toolsFor('keypoints').map((x) => x.id), ['select', 'point', 'pan']);
  assert.deepEqual(tools.toolsFor('classification').map((x) => x.id), ['select', 'pan']);
  const picked = [];
  const p = tools.toolBindings((id) => picked.push(id), tools.toolsFor('keypoints')).find((x) => x.codes[0] === 'KeyP');
  p.handler();
  assert.deepEqual(picked, ['point']);
  const seen = [];
  const editor = { nudge() {}, remove: () => seen.push('remove'), select() {}, toggleVisible: () => seen.push('visible'), skip: () => seen.push('skip'), removePose: () => seen.push('pose') };
  const all = tools.shapeBindings(editor);
  for (const id of ['shapes.visibility', 'shapes.skip', 'shapes.delete', 'shapes.delete_pose']) all.find((b) => b.id === id).handler();
  assert.deepEqual(seen, ['visible', 'skip', 'remove', 'pose']);
  assert.equal(all.find((b) => b.id === 'shapes.delete_pose').shift, true);
  assert.equal(tools.shapeBindings(editor, { remove: false }).some((b) => b.id === 'shapes.delete_pose'), false);
  assert.equal(tools.shapeBindings({ nudge() {}, remove() {}, select() {} }).some((b) => b.id === 'shapes.visibility'), false);
  const visibility = tools.shapeBindings(editor).find((b) => b.id === 'shapes.visibility');
  assert.deepEqual([visibility.codes, visibility.shift, visibility.label], [['KeyH'], true, 'Shift + H'], '#1662: H alone hides every shape');
});

test('#1426, #1662: the Polygon tool is for segmentation projects (P), and a polygon editor adds I (add a vertex) to the keys', () => {
  assert.deepEqual(tools.toolsFor('segmentation').map((x) => x.id), ['select', 'polygon', 'hole', 'brush', 'eraser', 'sam', 'pan']);
  const picked = [];
  tools.toolBindings((id) => picked.push(id), tools.toolsFor('segmentation')).find((x) => x.codes[0] === 'KeyP').handler();
  assert.deepEqual(picked, ['polygon']);
  const seen = [];
  const all = tools.shapeBindings({ nudge() {}, remove() {}, select() {}, insertVertex: () => seen.push('insert') });
  all.find((b) => b.id === 'shapes.insert_vertex').handler();
  assert.deepEqual(seen, ['insert']);
  assert.equal(tools.shapeBindings({ nudge() {}, remove() {}, select() {} }).some((b) => b.id === 'shapes.insert_vertex'), false);
});

test('Pan is a tool of every type with no letter: its name says to hold Space, the caption under the icon says Space (#3172), no key picks it, and the column ends with what it is given', () => {
  setMessages({ 'shapes.tool_pan_key': 'Space' }, 'en');
  const end = document.createElement('button');
  const bar = tools.toolBar({ current: 'select', onPick: () => {}, tools: tools.toolsFor('detection'), end: [end] });
  const pan = bar.element.querySelector('[data-tool="pan"]');
  assert.equal(pan.querySelector('.shape-tool-key').textContent, 'Space');
  assert.equal(pan.hasAttribute('aria-keyshortcuts'), false);
  assert.equal(pan.title, pan.getAttribute('aria-label'));
  assert.equal(bar.element.lastElementChild, end);
  assert.equal(tools.toolBindings(() => {}).some((b) => b.id === 'shapes.tool.pan'), false);
});

test('#3315: before a shape is selected the help lists the keys of the project type, Ctrl + arrows only for boxes', () => {
  const ids = (task) => tools.shapeHelp(task).map((b) => b.id);
  assert.ok(ids('detection').includes('annotator.resize'));
  assert.ok(!ids('segmentation').includes('annotator.resize'));
  assert.deepEqual(ids('segmentation').slice(-2), ['shapes.insert_vertex', 'shapes.delete_pose']);
  assert.deepEqual(ids('keypoints').slice(-4), ['shapes.help_skip', 'shapes.visibility', 'shapes.fit_box', 'shapes.delete_pose']);
  assert.ok(tools.shapeHelp('keypoints').every((b) => b.codes.length === 0), 'only listed: the shapes scope holds the keys');
  const whole = tools.shapeHelp('segmentation').find((b) => b.id === 'shapes.delete_pose');
  assert.equal(whole.label, 'Shift + Del', 'written as Shift + H');
});

test('#4088: the column of a segmentation project holds only tools; Hole has no button, M picks it and Polygon stays pressed', () => {
  const told = [];
  const bar = tools.toolBar({ current: 'select', tools: tools.toolsFor('segmentation'), onPick: () => {}, options: { setTool: (id) => told.push(id) } });
  assert.deepEqual([...bar.element.querySelectorAll('.shape-tool')].map((b) => b.dataset.tool), ['select', 'polygon', 'brush', 'eraser', 'sam', 'pan']);
  bar.setCurrent('hole');
  assert.equal(bar.element.querySelector('[data-tool="polygon"]').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(told, ['hole']);
  const picked = [];
  tools.toolBindings((id) => picked.push(id), tools.toolsFor('segmentation')).find((x) => x.codes[0] === 'KeyM').handler();
  assert.deepEqual(picked, ['hole']);
});
