import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { esc, el, externalLink, fill, add, redraw, icon, safeHref, setAttrs, SVG_NS, svgEl } = await import('../../../src/activelabel/web/static/js/shell/dom.js');

test('esc escapes the characters that matter in HTML', () => {
  assert.equal(esc(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
});

test('el sets class and attributes, skips null and false, and adds listeners for on* props', () => {
  let clicked = 0;
  const node = el('button', { class: 'btn', title: 'Go', hidden: true, disabled: false, 'aria-label': null, onclick: () => { clicked += 1; } });
  assert.equal(node.className, 'btn');
  assert.equal(node.getAttribute('title'), 'Go');
  assert.equal(node.getAttribute('hidden'), '');
  assert.equal(node.hasAttribute('disabled'), false);
  assert.equal(node.hasAttribute('aria-label'), false);
  node.click();
  assert.equal(clicked, 1);
});

test('el writes strings as text, flattens arrays and skips null and false children', () => {
  const node = el('p', null, '<b>bold</b>', null, false, ['a', ['b', 0]], el('i', null, 'x'));
  assert.equal(node.innerHTML, '&lt;b&gt;bold&lt;/b&gt;ab0<i>x</i>');
});

test('fill replaces the children and add appends them, both skipping null', () => {
  const node = el('div', null, 'old');
  fill(node, null, 'new', el('span'));
  assert.equal(node.innerHTML, 'new<span></span>');
  add(node, false, 'more');
  assert.equal(node.innerHTML, 'new<span></span>more');
});

test('redraw keeps the focus on the control with the same data-act', () => {
  const box = el('div', null, el('button', { 'data-act': 'a' }, 'A'), el('button', { 'data-act': 'b' }, 'B'));
  document.body.appendChild(box);
  box.querySelector('[data-act="b"]').focus();
  redraw(box, el('button', { 'data-act': 'a' }, 'A2'), el('button', { 'data-act': 'b' }, 'B2'));
  assert.equal(document.activeElement.textContent, 'B2');
  redraw(box, el('button', { 'data-act': 'c' }, 'C'));
  assert.equal(document.activeElement.textContent, 'C');  // the same one is gone: the first one
  box.remove();
});

test('icon is a hidden span with an svg; an unknown name gives an empty svg', () => {
  const node = icon('check', 16);
  assert.equal(node.className, 'icon icon-check');
  assert.equal(node.getAttribute('aria-hidden'), 'true');
  assert.match(node.innerHTML, /^<svg [^>]*width="16"[^>]*>.+<\/svg>$/);
  assert.match(icon('nope').innerHTML, /<svg [^>]*width="18"[^>]*><\/svg>/);
});

test('safeHref keeps only absolute http(s) addresses (#903)', () => {
  assert.equal(safeHref('https://cvat.example.org/tasks/3'), 'https://cvat.example.org/tasks/3');
  assert.equal(safeHref('HTTP://localhost:5151/'), 'HTTP://localhost:5151/');
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'data:text/html,<b>x</b>',
    'vbscript:x', '//evil.example', '/api/x', 'https://', 'https:// x', '', null, undefined, 42, { toString: () => 'https://x' }]) {
    assert.equal(safeHref(bad), null, String(bad));
  }
});

test('externalLink opens a safe address in a new tab and leaves an unsafe one as a disabled link (#903)', () => {
  const good = externalLink('https://cvat.example.org', { class: 'btn' }, 'Open');
  assert.equal(good.getAttribute('href'), 'https://cvat.example.org');
  assert.equal(good.getAttribute('target'), '_blank');
  assert.equal(good.getAttribute('rel'), 'noopener');
  assert.equal(good.getAttribute('aria-disabled'), null);
  for (const bad of ['javascript:alert(1)', 'data:text/html,x']) {
    const link = externalLink(bad, { class: 'btn' }, 'Open');
    assert.equal(link.hasAttribute('href'), false);
    assert.equal(link.hasAttribute('target'), false);
    assert.equal(link.getAttribute('aria-disabled'), 'true');
    assert.equal(link.className, 'btn');
    assert.equal(link.textContent, 'Open');
  }
});

test('a style is set through the CSSOM, never as a style attribute the Content-Security-Policy would refuse', () => {
  const span = el('span', { style: '--c: red; left: 5%' });
  assert.equal(span.style.getPropertyValue('--c').trim(), 'red');
  assert.equal(span.style.left, '5%');
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  setAttrs(line, { class: 'x', style: 'stroke-width: 2px', x1: 3, hidden: null });
  assert.equal(line.getAttribute('class'), 'x');
  assert.equal(line.getAttribute('x1'), '3');
  assert.equal(line.style.strokeWidth, '2px');
  assert.ok(!line.hasAttribute('hidden'));
});

test('SVG_NS is the namespace that makes a real SVG element', () => {
  assert.equal(SVG_NS, 'http://www.w3.org/2000/svg');
  const circle = document.createElementNS(SVG_NS, 'circle');
  assert.equal(circle.namespaceURI, SVG_NS);
  assert.equal(circle.localName, 'circle');
});

test('svgEl makes an SVG element: null attributes and null, undefined or false children are left out', () => {
  const text = svgEl('text', { x: 3, y: null, class: 'tick' }, 'a', null, false, undefined, [svgEl('tspan', null, '1')]);
  assert.equal(text.namespaceURI, SVG_NS);
  assert.equal(text.getAttribute('x'), '3');
  assert.equal(text.hasAttribute('y'), false);
  assert.equal(text.getAttribute('class'), 'tick');
  assert.equal(text.textContent, 'a1');
  assert.equal(text.lastChild.namespaceURI, SVG_NS);
});
