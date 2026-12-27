// Colors live in one place: static/tokens.css. A hex color anywhere else under static/ fails here (#859), so a
// new rule reaches for a role (var(--text-secondary), var(--accent)...) and both themes follow it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const STATIC = fileURLToPath(new URL('../../src/activelabel/web/static/', import.meta.url));
const TOKENS = join(STATIC, 'tokens.css');
const CHECKED = new Set(['.css', '.js', '.html']);
const HEX = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;
const COLOUR = new RegExp(`${HEX.source}|\\brgba?\\([^)]*\\)`, 'g');

/** Every checked file under `dir`. */
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name);
    if (d.isDirectory()) return files(path);
    return CHECKED.has(extname(d.name)) ? [path] : [];
  });
}

/** The code without its comments: a comment may cite an issue (#613), which is not a color. */
function withoutComments(text, ext) {
  const blocks = text.replace(/\/\*[\s\S]*?\*\//g, '');
  return ext === '.css' ? blocks : blocks.replace(/(^|\s)\/\/.*$/gm, '$1');
}

/** The hex and rgb()/rgba() colors of a file's code. */
function hexColours(text, ext) {
  return withoutComments(text, ext).match(COLOUR) || [];
}

test('the lint finds a hex colour in code and skips the issue numbers of comments', () => {
  assert.deepEqual(hexColours('a { color: #fff; } /* #613 */', '.css'), ['#fff']);
  assert.deepEqual(hexColours("x(); // #675\nconst c = '#1f5fcf';", '.js'), ['#1f5fcf']);
  assert.deepEqual(hexColours("const u = 'http://a.b/#top';", '.js'), []);
  assert.deepEqual(hexColours('a { color: var(--text-primary); }', '.css'), []);
  assert.deepEqual(hexColours('a { background: rgba(0, 0, 0, 0.35); }', '.css'), ['rgba(0, 0, 0, 0.35)']);
});

test('no hex or rgb() colour outside tokens.css', () => {
  const found = files(STATIC)
    .filter((path) => path !== TOKENS)
    .flatMap((path) => hexColours(readFileSync(path, 'utf8'), extname(path)).map((hex) => `${relative(STATIC, path)}: ${hex}`));
  assert.deepEqual(found, [], 'use a role of static/tokens.css instead (the roles: docs/DESIGN.md, Visual system)');
});

// The 12 colors of the class palette (#1380) keep 3:1 (WCAG 1.4.11, non-text) on the surface and the canvas of
// their theme; the dark variant is the one the annotation canvas uses in both themes.
const css = readFileSync(TOKENS, 'utf8');
const hexOf = (name) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))[1];
const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('every var() without a fallback in the style sheets names a property some sheet or script sets (--text-base was none, #3109)', () => {
  const all = files(STATIC);
  const css = all.filter((f) => f.endsWith('.css')).map((f) => [f, readFileSync(f, 'utf8')]);
  const scripts = all.filter((f) => f.endsWith('.js')).map((f) => readFileSync(f, 'utf8')).join('\n');
  const defined = new Set(css.flatMap(([, text]) => [...text.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])));
  const missing = css.flatMap(([f, text]) => [...text.matchAll(/var\((--[\w-]+)\s*\)/g)]
    .filter((m) => !defined.has(m[1]) && !scripts.includes(m[1])).map((m) => `${relative(STATIC, f)}: ${m[1]}`));
  assert.deepEqual(missing, []);
});

test('the class palette has 12 colours with 3:1 contrast on the surface and canvas of each theme', () => {
  const grounds = { light: [hexOf('gray-0'), hexOf('gray-50')], dark: [hexOf('gray-900'), hexOf('gray-950')] };
  for (let i = 1; i <= 12; i += 1) {
    const light = css.match(new RegExp(`--cat-${i}:\\s*light-dark\\((#[0-9a-fA-F]{6}),`))[1];
    const dark = hexOf(`cat-${i}-dark`);
    for (const g of grounds.light) assert.ok(contrast(light, g) >= 3, `--cat-${i} light on ${g}`);
    for (const g of grounds.dark) assert.ok(contrast(dark, g) >= 3, `--cat-${i} dark on ${g}`);
  }
  assert.doesNotMatch(css, /--cat-13/);
});
