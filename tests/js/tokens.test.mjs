// Colours live in one place: static/tokens.css. A hex colour anywhere else under static/ fails here (#859), so a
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

/** Every checked file under `dir`. */
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name);
    if (d.isDirectory()) return files(path);
    return CHECKED.has(extname(d.name)) ? [path] : [];
  });
}

/** The code without its comments: a comment may cite an issue (#613), which is not a colour. */
function withoutComments(text, ext) {
  const blocks = text.replace(/\/\*[\s\S]*?\*\//g, '');
  return ext === '.css' ? blocks : blocks.replace(/(^|\s)\/\/.*$/gm, '$1');
}

/** The hex colours of a file's code. */
function hexColours(text, ext) {
  return withoutComments(text, ext).match(HEX) || [];
}

test('the lint finds a hex colour in code and skips the issue numbers of comments', () => {
  assert.deepEqual(hexColours('a { color: #fff; } /* #613 */', '.css'), ['#fff']);
  assert.deepEqual(hexColours("x(); // #675\nconst c = '#1f5fcf';", '.js'), ['#1f5fcf']);
  assert.deepEqual(hexColours("const u = 'http://a.b/#top';", '.js'), []);
  assert.deepEqual(hexColours('a { color: var(--text-primary); }', '.css'), []);
});

test('no hex colour outside tokens.css', () => {
  const found = files(STATIC)
    .filter((path) => path !== TOKENS)
    .flatMap((path) => hexColours(readFileSync(path, 'utf8'), extname(path)).map((hex) => `${relative(STATIC, path)}: ${hex}`));
  assert.deepEqual(found, [], 'use a role of static/tokens.css instead (the roles: docs/DESIGN.md, Visual system)');
});
