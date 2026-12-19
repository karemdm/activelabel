// The size rules of the web interface. The aim is a JS module of about 500 lines and a function of about 80; the test
// fails above the tolerance: a JS module over 1000 lines, a function over 120, a CSS file over 800, and any named function
// declared inside another function. Today's offenders are listed in size_baseline.json: the list may only shrink (an
// entry that is within the limit, or that grew, fails the test).
// `UPDATE_SIZE_BASELINE=1 node --test tests/js/sizes.test.mjs` rewrites the list after a split.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const STATIC = fileURLToPath(new URL('../../src/activelabel/web/static', import.meta.url));
const BASELINE = fileURLToPath(new URL('./size_baseline.json', import.meta.url));
const LIMITS = { jsLines: 1000, functionLines: 120, cssLines: 800 };

function files(dir, extension) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path, extension);
    return path.endsWith(extension) && !path.endsWith('.d.ts') ? [path] : [];
  });
}

const rel = (path) => relative(STATIC, path).replaceAll(String.fromCharCode(92), '/');
const lineCount = (text) => text.replace(/\n$/, '').split('\n').length;

/** The name a function goes by: its own, or the variable or property it is assigned to; else `anonymous`. */
function nameOf(node) {
  if (node.name && node.name.text) return node.name.text;
  const parent = node.parent;
  if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) && parent.name && parent.name.text) return parent.name.text;
  return 'anonymous';
}

/** Every function longer than the limit and every named declaration inside another function, by file. */
function measure() {
  const found = { files: {}, functions: {}, nested: {}, css: {} };
  for (const path of files(STATIC, '.js')) {
    const text = readFileSync(path, 'utf8');
    const name = rel(path);
    if (lineCount(text) > LIMITS.jsLines) found.files[name] = lineCount(text);
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const seen = new Map();
    const unique = (key, bucket) => {
      const n = (seen.get(bucket + key) || 0) + 1;
      seen.set(bucket + key, n);
      return n === 1 ? key : `${key}#${n}`;
    };
    const visit = (node, chain) => {
      const isFunction = ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);
      let next = chain;
      if (isFunction && node.body) {
        const own = nameOf(node);
        const key = `${name}::${[...chain, own].join('>')}`;
        const start = source.getLineAndCharacterOfPosition(node.getStart()).line;
        const end = source.getLineAndCharacterOfPosition(node.end).line;
        if (end - start + 1 > LIMITS.functionLines) found.functions[unique(key, 'f')] = end - start + 1;
        if (ts.isFunctionDeclaration(node) && chain.length) found.nested[unique(key, 'n')] = 1;
        next = [...chain, own];
      }
      ts.forEachChild(node, (child) => visit(child, next));
    };
    visit(source, []);
  }
  for (const path of files(STATIC, '.css')) {
    const n = lineCount(readFileSync(path, 'utf8'));
    if (n > LIMITS.cssLines) found.css[rel(path)] = n;
  }
  return found;
}

const sorted = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const found = measure();

if (process.env.UPDATE_SIZE_BASELINE) {
  const out = { files: sorted(found.files), functions: sorted(found.functions), nested: sorted(found.nested), css: sorted(found.css) };
  const lines = ['{'];
  Object.entries(out).forEach(([group, entries], g, all) => {
    lines.push(`  "${group}": {`);
    const rows = Object.entries(entries);
    rows.forEach(([key, value], i) => lines.push(`    ${JSON.stringify(key)}: ${value}${i < rows.length - 1 ? ',' : ''}`));
    lines.push(`  }${g < all.length - 1 ? ',' : ''}`);
  });
  lines.push('}', '');
  writeFileSync(BASELINE, lines.join('\n'));
}

const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));

for (const [group, what] of [['files', `a JS module over ${LIMITS.jsLines} lines`], ['functions', `a function over ${LIMITS.functionLines} lines`],
  ['nested', 'a named function declared inside another function'], ['css', `a CSS file over ${LIMITS.cssLines} lines`]]) {
  test(`size rules: no new ${what}, and the list of exceptions only shrinks`, () => {
    const now = found[group];
    const added = Object.keys(now).filter((key) => !(key in baseline[group]));
    assert.deepEqual(added, [], `new offenders: split them (or take the nested function out)`);
    const grown = Object.keys(now).filter((key) => now[key] > baseline[group][key]);
    assert.deepEqual(grown, [], 'these grew past their entry in size_baseline.json');
    const fixed = Object.keys(baseline[group]).filter((key) => !(key in now));
    assert.deepEqual(fixed, [], 'these are within the limit now: remove them from size_baseline.json (UPDATE_SIZE_BASELINE=1)');
  });
}
