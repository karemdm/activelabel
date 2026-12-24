import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const JS = new URL('../../../src/activelabel/web/static/js/', import.meta.url);

/* a 2D canvas context is also called ctx in the chart modules */
const DRAWING = new Set(['fillStyle', 'strokeStyle', 'globalAlpha', 'lineWidth', 'font', 'textAlign', 'textBaseline', 'globalCompositeOperation', 'lineCap', 'lineJoin']);

const sources = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return sources(path);
  return path.endsWith('.js') ? [path] : [];
});

test('every field of the page state is declared in Ctx and created with the state (#854)', () => {
  const root = JS.pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const types = readFileSync(join(root, 'shell/types.d.ts'), 'utf8');
  const declared = new Set([...types.slice(types.indexOf('export interface Ctx')).matchAll(/^ {2}(\w+): /gm)].map((m) => m[1]));
  const project = readFileSync(join(root, 'pages/project.js'), 'utf8');
  const literal = project.slice(project.indexOf('function newContext('), project.indexOf('function buildPage('));
  const written = new Set();
  for (const path of sources(root)) {
    const text = readFileSync(path, 'utf8');
    for (const m of text.matchAll(/\bctx\.(\w+) *=[^=]/g)) if (!DRAWING.has(m[1])) written.add(m[1]);
  }
  assert.ok(['pollFailing', 'runCount', 'modelCount', 'curationSelected'].every((f) => written.has(f)), 'the scan finds the fields');
  for (const field of written) {
    assert.ok(declared.has(field), `${field} is written but not in the Ctx typedef`);
    assert.match(literal, new RegExp(`\\b${field}:`), `${field} is not created with the state in newContext`);
  }
});

test('every module of the interface is checked by tsc (#854)', () => {
  const root = JS.pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const unchecked = sources(root).filter((path) => !readFileSync(path, 'utf8').startsWith('// @ts-check'));
  assert.deepEqual(unchecked.map((path) => path.slice(root.length + 1)), []);
});
