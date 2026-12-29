import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');

const { classColour, colorPicker, materialised } = await import('../../../../src/activelabel/web/static/js/cv/common/class_colors.js');

setMessages({ 'ps.color_of': 'Color of {name}', 'ps.palette': 'Palette', 'ps.color_n': 'Color {n}', 'ps.custom_color': 'Custom' }, 'en');

test('a class has its own colour (slot or hex), else the palette colour of its place; the 13th is dashed', () => {
  const project = (class_colors, classes = ['a', 'b']) => ({ classes, class_colors });
  assert.deepEqual(classColour(project({ a: 'cat-4' }), 'a'), { color: 'var(--cat-4)', dashed: false });
  assert.deepEqual(classColour(project({ a: 'cat-4' }), 'a', true), { color: 'var(--cat-4-dark)', dashed: false });
  assert.deepEqual(classColour(project({ a: '#aabbcc' }), 'a', true), { color: '#aabbcc', dashed: false });
  assert.deepEqual(classColour(project({}), 'b'), { color: 'var(--cat-2)', dashed: false });
  const many = Array.from({ length: 13 }, (_, i) => `c${i}`);
  assert.deepEqual(classColour(project({ c12: 'cat-99' }, many), 'c12'), { color: 'var(--cat-1)', dashed: true });
  assert.deepEqual(classColour(project({}, many), 'c11', true), { color: 'var(--cat-12-dark)', dashed: false });
  assert.deepEqual(classColour(project(undefined), 'a'), { color: 'var(--cat-1)', dashed: false });
  assert.deepEqual(classColour(null, 'a'), { color: 'var(--cls-none)', dashed: false });
  assert.deepEqual(classColour(project({}), 'zzz'), { color: 'var(--cls-none)', dashed: false });
});

test('materialised gives every class the colour it shows, so a reorder keeps it', () => {
  assert.deepEqual(materialised(['a', 'b', 'c'], { b: '#112233' }), { a: 'cat-1', b: '#112233', c: 'cat-3' });
});

test('a class named after a colour shows that colour; the others take the first slots left, in order (#3592)', () => {
  const project = { classes: ['blue', 'Vermelho', 'car', 'Verde', 'red', 'person'], class_colors: {} };
  const slot = (name) => classColour(project, name).color;
  assert.equal(slot('blue'), 'var(--cat-1)');
  assert.equal(slot('Vermelho'), 'var(--cat-8)');
  assert.equal(slot('Verde'), 'var(--cat-6)');
  assert.equal(slot('car'), 'var(--cat-2)');
  assert.equal(slot('red'), 'var(--cat-3)');  // red is taken by Vermelho, so it is not drawn the same
  assert.equal(slot('person'), 'var(--cat-4)');
  assert.deepEqual(classColour({ classes: ['amarelo'], class_colors: { amarelo: 'cat-1' } }, 'amarelo'), { color: 'var(--cat-1)', dashed: false });
  assert.deepEqual(materialised(['x', 'Red'], {}), { x: 'cat-1', Red: 'cat-8' });
  const many = ['red', ...Array.from({ length: 12 }, (_, i) => `c${i}`)];
  assert.deepEqual(classColour({ classes: many }, 'c10'), { color: 'var(--cat-12)', dashed: false });
  assert.deepEqual(classColour({ classes: many }, 'c11'), { color: 'var(--cat-1)', dashed: true });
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
