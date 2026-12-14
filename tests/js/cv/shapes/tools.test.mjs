import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const tools = await import('../../../../src/activelabel/web/static/js/cv/shapes/tools.js');

setMessages({ 'shapes.tool_select': 'Select', 'shapes.tools': 'Tools' }, 'en');

test('#1423: the tool column lists the tools with their key, marks the one in use and tells a click', () => {
  const picked = [];
  const bar = tools.toolBar({ current: 'select', onPick: (id) => picked.push(id), tools: [...tools.TOOLS, { id: 'box', code: 'KeyB', label: 'B', text: 'x' }] });
  const buttons = bar.element.querySelectorAll('.shape-tool');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
  assert.equal(buttons[0].title, 'Select (V)');
  buttons[1].click();
  bar.setCurrent('box');
  assert.deepEqual(picked, ['box']);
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
