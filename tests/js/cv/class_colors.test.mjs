import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');

const { colorOfClass, colorPicker, materialised } = await import('../../../src/activelabel/web/static/js/cv/class_colors.js');

setMessages({ 'ps.color_of': 'Color of {name}', 'ps.palette': 'Palette', 'ps.color_n': 'Color {n}', 'ps.custom_color': 'Custom' }, 'en');

test('a class has its own colour (slot or hex), else the palette colour of its place', () => {
  assert.deepEqual(colorOfClass({ a: 'cat-4' }, 'a', 0), { color: 'var(--cat-4)', dashed: false });
  assert.deepEqual(colorOfClass({ a: '#aabbcc' }, 'a', 0), { color: '#aabbcc', dashed: false });
  assert.deepEqual(colorOfClass({}, 'b', 1), { color: 'var(--cat-2)', dashed: false });
  assert.deepEqual(colorOfClass({ a: 'cat-99' }, 'a', 12), { color: 'var(--cat-1)', dashed: true });
  assert.deepEqual(colorOfClass(undefined, 'a', 0), { color: 'var(--cat-1)', dashed: false });
});

test('materialised gives every class the colour it shows, so a reorder keeps it', () => {
  assert.deepEqual(materialised(['a', 'b', 'c'], { b: '#112233' }), { a: 'cat-1', b: '#112233', c: 'cat-3' });
});

test('the picker opens 12 slots and a custom colour and calls back with the choice', () => {
  const picked = [];
  const wrap = colorPicker({ name: 'cat', current: { color: 'var(--cat-1)', dashed: false }, value: 'cat-1', onPick: (v) => picked.push(v) });
  document.body.replaceChildren(wrap);
  const square = wrap.querySelector('.ps-swatch');
  const pop = wrap.querySelector('.ps-palette');
  assert.equal(pop.hidden, true);
  square.click();
  assert.equal(pop.hidden, false);
  assert.equal(pop.querySelectorAll('button').length, 12);
  assert.equal(pop.querySelector('[aria-pressed="true"]').getAttribute('aria-label'), 'Color 1');
  pop.querySelectorAll('button')[6].click();
  assert.deepEqual(picked, ['cat-7']);
  assert.equal(pop.hidden, true);
  square.click();
  const custom = pop.querySelector('input[type="color"]');
  custom.value = '#FF0000';
  custom.dispatchEvent(new window.Event('change'));
  assert.deepEqual(picked, ['cat-7', '#ff0000']);
});
