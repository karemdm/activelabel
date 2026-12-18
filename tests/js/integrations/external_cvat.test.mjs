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
    ctx: { project: { counts: { active: 10, annotated: 3, empty: 1, preannotated: 2 } }, jobs: [], links: [], tasksList: [], curationSelected: () => ['a', 'b'], ...extra.ctx },
    state: { tools: {}, sessions: [], issues: { blur: 2, dark: 0 }, scope: null, issue: '', loaded: true, pre: 2, cvat: { scope: 'project', task: null, job: null, direction: 'both' } },
    scopeKey: 'al-scope-9', projectId: 9, isActive: () => false, issueName: (x) => x, drawScope: () => {}, drawSend: () => {}, loadSessions: async () => {},
    ...extra,
  };
}

const cvat = await import(JS + 'integrations/external_cvat.js');

test('drawCvatScope: without tasks only the whole project can be chosen', () => {
  const block = makeBlock({ cvatScopeBox: document.createElement('div'), cvatOpenBox: document.createElement('div'), page: { ctx: { links: [] } } });
  document.body.append(block.cvatScopeBox);
  cvat.drawCvatScope(block);
  const radios = [...block.cvatScopeBox.querySelectorAll('input[name="cvat-scope"]')];
  assert.deepEqual(radios.map((r) => [r.value, r.disabled]), [['project', false], ['task', true], ['job', true]]);
  assert.equal(block.state.cvat.scope, 'project');
});

test('drawCvatScope: choosing a task draws the scope and the buttons again', () => {
  const calls = [];
  const task = { id: 7, name: 'Batch', active: 4, jobs: [{ n: 1, first: 1, last: 4 }] };
  const block = makeBlock({ ctx: { tasksList: [task], links: [] }, cvatScopeBox: document.createElement('div'), cvatOpenBox: document.createElement('div'),
    page: { ctx: { links: [] } }, drawScope: () => calls.push('scope'), drawSend: () => calls.push('send') });
  document.body.append(block.cvatScopeBox);
  cvat.drawCvatScope(block);
  const radio = block.cvatScopeBox.querySelector('#cvat-scope-task');
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
  assert.equal(block.state.cvat.scope, 'task');
  assert.equal(block.state.cvat.task, 7);
  assert.deepEqual(calls, ['scope', 'send']);
});

test('drawCvatSend: nothing before the tools are read; then the button that compares', () => {
  const block = makeBlock({ cvatSendBox: document.createElement('div') });
  block.state.loaded = false;
  cvat.drawCvatSend(block);
  assert.equal(block.cvatSendBox.children.length, 0);
  block.state.loaded = true;
  cvat.drawCvatSend(block);
  assert.ok(block.cvatSendBox.querySelector('#cvat-compare'));
});

test('drawCvatDirection: the three directions, with the one chosen checked', () => {
  const block = makeBlock({ cvatDirBox: document.createElement('div') });
  cvat.drawCvatDirection(block);
  const radios = [...block.cvatDirBox.querySelectorAll('input[name="cvat-direction"]')];
  assert.deepEqual(radios.map((r) => r.value), ['both', 'pull', 'push']);
  assert.equal(radios.find((r) => r.checked).value, 'both');
});
