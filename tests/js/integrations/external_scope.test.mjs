import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const JS = '../../../src/activelabel/web/static/js/';
setMessages({ 'annotate.tool.cvat': 'CVAT', 'annotate.tool.fiftyone': 'FiftyOne' }, 'en');

/** The state of the step with what the modules read. */
function makeBlock(extra = {}) {
  return {
    ctx: { project: { counts: { active: 10, annotated: 3, empty: 1, preannotated: 2, in_progress: 1 } }, jobs: [], links: [], taskNames: new Map(), curationSelected: () => ['a', 'b'], ...extra.ctx },
    state: { tools: {}, sessions: [], issues: { blur: 2, dark: 0 }, scope: null, issue: '', loaded: true, pre: 2, cvat: { scope: 'project', task: null, job: null, direction: 'both' } },
    scopeKey: 'al-scope-9', projectId: 9, isActive: () => false, issueName: (x) => x, drawScope: () => {}, drawSend: () => {}, loadSessions: async () => {},
    ...extra,
  };
}

const scope = await import(JS + 'integrations/external_scope.js');

test('unlabeledCount: the active images not annotated, not in progress and without pre-annotation (#3671)', () => {
  assert.equal(scope.unlabeledCount(makeBlock()), 4);   // 10 - 3 annotated (1 of them empty) - 2 to review - 1 in progress
});

test('scopeCount and scopeAvailable: each scope counts its own images; the issue scope needs an issue with images', () => {
  const block = makeBlock();
  assert.equal(scope.scopeCount(block, 'all'), 10);
  assert.equal(scope.scopeCount(block, 'selected'), 2);
  assert.equal(scope.scopeCount(block, 'preannotated'), 2);
  assert.equal(scope.scopeAvailable(block, 'issue'), true);
  assert.deepEqual(scope.issueEntries(block), [['blur', 2]]);
  block.state.issues = { blur: 0 };
  assert.equal(scope.scopeAvailable(block, 'issue'), false);
});

test('isReady: FiftyOne is always ready, CVAT once its login is saved', () => {
  const block = makeBlock();
  assert.equal(scope.isReady(block, 'fiftyone'), true);
  assert.equal(scope.isReady(block, 'cvat'), false);
  block.state.tools.cvat = { configured: true };
  assert.equal(scope.isReady(block, 'cvat'), true);
});

test('defaultScope: the scope chosen last when it still has images, else all the images', () => {
  const block = makeBlock();
  assert.equal(scope.defaultScope(block), 'all');
  scope.rememberScope(block, 'selected');
  assert.equal(scope.defaultScope(block), 'selected');
  block.ctx.curationSelected = () => [];
  assert.equal(scope.defaultScope(block), 'all');
});
