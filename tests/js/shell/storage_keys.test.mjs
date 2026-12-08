import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const page = readFileSync(new URL('../../../src/activelabel/web/templates/base.html', import.meta.url), 'utf8');
const script = /<script>\s*\(function \(\) \{([\s\S]*?)\}\)\(\);\s*<\/script>/.exec(page)[1];

/** Runs the script at the top of every page on a browser that holds `stored` and shows `url`. */
function run(stored, url = 'http://localhost/') {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url, runScripts: 'outside-only' });
  for (const [key, value] of Object.entries(stored)) dom.window.localStorage.setItem(key, value);
  dom.window.eval(`(function () {${script}})();`);
  return dom.window;
}
const keys = (window) => Object.fromEntries(Array.from({ length: window.localStorage.length }, (_, i) => [window.localStorage.key(i), window.localStorage.getItem(window.localStorage.key(i))]));

test('the keys of the earlier version move to the al- keys, once', () => {
  const window = run({ 'vl-theme': 'dark', 'vl-sidebar': 'collapsed', 'vl-projects-sort': 'name', 'vl-projects-view': 'list' });
  assert.deepEqual(keys(window), { 'al-theme': 'dark', 'al-sidebar': 'collapsed', 'al-projects-sort': 'name', 'al-projects-view': 'list' });
  assert.equal(window.document.documentElement.dataset.theme, 'dark');
  assert.ok(window.document.documentElement.classList.contains('side-collapsed'));
});

test('a choice already made under the new key wins over the old one, which is dropped', () => {
  const window = run({ 'vl-theme': 'dark', 'al-theme': 'light' });
  assert.deepEqual(keys(window), { 'al-theme': 'light' });
  assert.equal(window.document.documentElement.dataset.theme, 'light');
});

test('?theme= is kept under the al- key, and a browser with nothing stored stays empty', () => {
  assert.deepEqual(keys(run({}, 'http://localhost/?theme=dark')), { 'al-theme': 'dark' });
  assert.deepEqual(keys(run({})), {});
});
