import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const JS = '../../../src/activelabel/web/static/js/';
setMessages({ 'annotate.tool.cvat': 'CVAT', 'annotate.tool.fiftyone': 'FiftyOne', 'sync.unlink': 'Unlink', 'error.remote_gone': 'The CVAT project no longer exists.' }, 'en');

/** The state of the step with what the modules read. */
function makeBlock(extra = {}) {
  return {
    ctx: { project: { counts: { active: 10, annotated: 3, empty: 1, preannotated: 2 } }, jobs: [], links: [], taskNames: new Map(), curationSelected: () => ['a', 'b'], ...extra.ctx },
    state: { tools: {}, sessions: [], issues: { blur: 2, dark: 0 }, scope: null, issue: '', loaded: true, pre: 2, cvat: { scope: 'project', task: null, job: null, direction: 'both' } },
    sync: { plan: () => null }, scopeKey: 'al-scope-9', projectId: 9, isActive: () => false, issueName: (x) => x, drawScope: () => {}, drawSend: () => {}, loadSessions: async () => {},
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
  const block = makeBlock({ ctx: { cvatTask: task, taskTotal: 1, links: [] }, cvatScopeBox: document.createElement('div'), cvatOpenBox: document.createElement('div'),
    page: { ctx: { links: [] } }, drawScope: () => calls.push('scope'), drawSend: () => calls.push('send') });
  block.state.cvat.task = 7;
  document.body.append(block.cvatScopeBox);
  cvat.drawCvatScope(block);
  assert.ok(block.cvatScopeBox.querySelector('#cvat-task-btn'), 'a paged picker, not a select with every task');
  assert.equal(block.cvatScopeBox.querySelector('select'), null);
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

test('#4095: the compare button is the primary of Import and sync unless a FiftyOne session leads', () => {
  for (const [lead, primary] of [['cvat', true], ['files', true], ['session', false]]) {
    const block = makeBlock({ cvatSendBox: document.createElement('div'), markLead: () => lead });
    cvat.drawCvatSend(block);
    assert.equal(block.cvatSendBox.querySelector('#cvat-compare').classList.contains('primary'), primary, lead);
  }
});

test('drawCvatSend: the compare button is off while a comparison or an apply runs (#2642)', () => {
  for (const kind of ['sync_plan', 'sync_apply']) {
    const block = makeBlock({ cvatSendBox: document.createElement('div'), isActive: () => true, ctx: { links: [], jobs: [{ id: 'j', kind, status: 'running' }] } });
    cvat.drawCvatSend(block);
    assert.equal(block.cvatSendBox.querySelector('#cvat-compare').getAttribute('aria-disabled'), 'true', kind);
  }
  const idle = makeBlock({ cvatSendBox: document.createElement('div'), isActive: () => false, ctx: { links: [], jobs: [{ id: 'j', kind: 'sync_apply', status: 'done' }] } });
  cvat.drawCvatSend(idle);
  assert.equal(idle.cvatSendBox.querySelector('#cvat-compare').hasAttribute('aria-disabled'), false);
});

test('drawCvatSend: a project known to be deleted in CVAT offers Unlink and the reason, not a comparison that would fail (#3475)', () => {
  const task = { id: 7, name: 'Batch', active: 4, cvat: 'remote_gone', jobs: [] };
  const block = makeBlock({ cvatSendBox: document.createElement('div'), ctx: { links: [{ tool: 'cvat', remote_name: 'Road' }], cvatTask: task }, page: { ctx: { jobs: [] } } });
  block.state.cvat.task = 7;
  cvat.drawCvatSend(block);
  assert.equal(block.cvatSendBox.querySelector('#cvat-compare'), null);
  assert.equal(block.cvatSendBox.querySelector('#cvat-gone').textContent, 'The CVAT project no longer exists.');
  assert.equal(block.cvatSendBox.querySelector('#cvat-unlink').className, 'btn primary big');
  block.cvatScopeBox = document.createElement('div');
  block.cvatDirBox = document.createElement('div');
  block.cvatOpenBox = document.createElement('div');
  cvat.drawCvatScope(block);
  cvat.drawCvatDirection(block);
  assert.equal(block.cvatScopeBox.children.length + block.cvatDirBox.children.length, 0, 'no scope or direction to choose for a comparison that cannot be made');
});

test('the open row does not say "not in CVAT yet" when the comparison on screen found the project there (#2642)', () => {
  const plan = { create: false, remote: { id: '7', url: 'http://cvat/projects/7' } };
  const block = makeBlock({ cvatScopeBox: document.createElement('div'), cvatOpenBox: document.createElement('div'), page: { ctx: { links: [] } }, sync: { plan: () => plan } });
  cvat.drawCvatScope(block);
  assert.equal(block.cvatOpenBox.querySelector('#cvat-open-reason'), null);
  assert.equal(block.cvatOpenBox.querySelector('#cvat-open').getAttribute('href'), 'http://cvat/projects/7');
  block.sync = { plan: () => ({ create: true, remote: { id: '', url: '' } }) };
  cvat.drawCvatScope(block);
  assert.ok(block.cvatOpenBox.querySelector('#cvat-open-reason'));
});

test('drawCvatDirection: the three directions, with the one chosen checked', () => {
  const block = makeBlock({ cvatDirBox: document.createElement('div') });
  cvat.drawCvatDirection(block);
  const radios = [...block.cvatDirBox.querySelectorAll('input[name="cvat-direction"]')];
  assert.deepEqual(radios.map((r) => r.value), ['both', 'pull', 'push']);
  assert.equal(radios.find((r) => r.checked).value, 'both');
});

test('readCvatTask reads the count and only the task chosen, or the first one when it is gone', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const body = /ids=9$/.test(url) ? { tasks: [] } : /ids=1$/.test(url) ? { tasks: [{ id: 1, name: 'A', jobs: [{ n: 1 }, { n: 2 }] }] } : { tasks: [{ id: 1, name: 'A' }], total: 3000 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const block = makeBlock();
    block.state.cvat = { scope: 'job', task: 9, job: 5, direction: 'both' };
    await cvat.readCvatTask(block);
    assert.equal(block.ctx.taskTotal, 3000);
    assert.equal(block.state.cvat.task, 1);
    assert.equal(block.state.cvat.job, 1, 'the job of the gone task is replaced by the first of the new one');
    assert.ok(asked.every((u) => /limit=1|ids=\d+$/.test(u)), 'never every task of the project');
  } finally { globalThis.fetch = real; }
});

test('the CVAT card says "connected" only when CVAT answered, "not answering" when it did not, and "set up" while nothing asked it (#602)', () => {
  setMessages({ 'annotate.connected_as': 'Connected to {server} as {user}', 'annotate.connected_down': 'Set up for {server} as {user}, not answering', 'annotate.set_up_for': 'Set up for {server} as {user}' }, 'en');
  const block = (task) => makeBlock({
    ctx: { cvatTask: task, links: [], jobs: [], taskNames: new Map(), project: { counts: { active: 3 } } },
    cvatInfoBox: document.createElement('div'), cvatCtaBox: document.createElement('div'), cvatCard: document.createElement('div'),
    cvatScopeBox: document.createElement('div'), cvatOpenBox: document.createElement('div'), cvatDirBox: document.createElement('div'), cvatSendBox: document.createElement('div'),
    page: { ctx: { links: [] } }, sync: { draw: () => {}, plan: () => null },
  });
  const line = (b) => {
    b.state.tools.cvat = { configured: true, url: 'https://cvat.example.org/', username: 'ana' };
    b.state.cvat.task = 7;
    cvat.cvatDraw(b, true);
    return b.cvatInfoBox.querySelector('.cvat-connected').textContent;
  };
  assert.equal(line(block({ id: 7, cvat: 'ready' })), 'Connected to cvat.example.org as ana');
  assert.match(line(block({ id: 7, cvat: 'unreachable' })), /not answering/);
  assert.equal(line(block({ id: 7, cvat: 'not_linked' })), 'Set up for cvat.example.org as ana', 'a login nobody tried is not a connection');
  assert.equal(line(block(null)), 'Set up for cvat.example.org as ana');
});
