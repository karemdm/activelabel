import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { analyzed, flaggedIds } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_summary.js');

test('analyzed is true only when images were measured', () => {
  assert.equal(analyzed({ summary: null }), false);
  assert.equal(analyzed({ summary: { totals: { measured: 0 } } }), false);
  assert.equal(analyzed({ summary: { totals: { measured: 3 } } }), true);
});

test('flaggedIds is the union of the lists of the issues, or null when there is none', () => {
  assert.equal(flaggedIds({ summary: null }), null);
  assert.deepEqual(flaggedIds({ summary: { issue_ids: { blur: ['a', 'b'], dark: ['b', 'c'] } } }).sort(), ['a', 'b', 'c']);
});
