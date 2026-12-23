import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const SOURCE = fs.readFileSync(new URL('../../../src/activelabel/web/static/js/shell/theme_init.js', import.meta.url), 'utf8');

/** Runs the script in a fresh page at `url` with `stored` in its storage; returns the page's window. */
function run(url, stored = {}) {
  const { window } = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url, runScripts: 'outside-only' });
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
