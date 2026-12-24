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

const { analyzed, excludedCount, flaggedCount } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_summary.js');

test('analyzed is true only when images were measured', () => {
  assert.equal(analyzed({ summary: null }), false);
  assert.equal(analyzed({ summary: { totals: { measured: 0 } } }), false);
  assert.equal(analyzed({ summary: { totals: { measured: 3 } } }), true);
});

test('#1743: flaggedCount is the count of the server, 0 when there is none', () => {
  assert.equal(flaggedCount({ summary: null }), 0);
  assert.equal(flaggedCount({ summary: { totals: {} } }), 0);
  assert.equal(flaggedCount({ summary: { flagged: 3 } }), 3);
});

test('the Excluded tab counts the images of the task chosen, the project\'s otherwise', () => {
  const ctx = { project: { counts: { excluded: 3 } } };
  const summary = { totals: { excluded: 0 } };
  assert.equal(excludedCount({ ctx, task: null, summary }), 3, 'every task: what the project says');
  assert.equal(excludedCount({ ctx, task: 2, summary }), 0, 'a task: what its summary says, not 3 above an empty grid');
  assert.equal(excludedCount({ ctx, task: 2, summary: null }), 3, 'no summary yet: the project\'s');
  assert.equal(excludedCount({ ctx: {}, task: null, summary: null }), 0);
});
