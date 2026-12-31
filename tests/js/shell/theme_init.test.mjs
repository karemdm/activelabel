import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const SOURCE = fs.readFileSync(new URL('../../../src/activelabel/web/static/js/shell/theme_init.js', import.meta.url), 'utf8');

/** Runs the script in a fresh page at `url` with `stored` in its storage; returns the page's window. */
function run(url, stored = {}, wide = true) {
  const { window } = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url, runScripts: 'outside-only' });
  window.matchMedia = (query) => ({ matches: query === '(min-width: 1280px)' ? wide : false });
  for (const [key, value] of Object.entries(stored)) window.localStorage.setItem(key, value);
  window.eval(SOURCE);
  return window;
}

test('the saved theme and the collapsed sidebar are applied before the page is drawn', () => {
  const window = run('http://localhost/', { 'al-theme': 'dark', 'al-sidebar': 'collapsed' });
  assert.equal(window.document.documentElement.dataset.theme, 'dark');
  assert.ok(window.document.documentElement.classList.contains('side-collapsed'));
});

test('no saved theme follows the system one', () => {
  const window = run('http://localhost/');
  assert.equal(window.document.documentElement.dataset.theme, undefined);
  assert.ok(!window.document.documentElement.classList.contains('side-collapsed'));
});

test('under 1280 px the sidebar starts folded, whatever was chosen (#3531)', () => {
  assert.ok(run('http://localhost/', {}, false).document.documentElement.classList.contains('side-collapsed'));
  assert.ok(run('http://localhost/', { 'al-sidebar': 'expanded' }, false).document.documentElement.classList.contains('side-collapsed'));
  assert.ok(!run('http://localhost/', { 'al-sidebar': 'expanded' }, true).document.documentElement.classList.contains('side-collapsed'));
});

test('#4083: the annotator starts with the sidebar folded at every width; the other pages keep the choice', () => {
  const folded = (url) => run(url, { 'al-sidebar': 'expanded' }, true).document.documentElement.classList.contains('side-collapsed');
  assert.ok(folded('http://localhost/projects/7/annotate'));
  assert.ok(folded('http://localhost/projects/7/annotate?mode=review&task=2'));
  assert.ok(!folded('http://localhost/projects/7#annotations'));
  assert.ok(!folded('http://localhost/projects/7/annotate/extra'));
});
