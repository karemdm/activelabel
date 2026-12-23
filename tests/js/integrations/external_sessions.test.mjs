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
    ctx: { project: { counts: { active: 10, annotated: 3, empty: 1, preannotated: 2 } }, jobs: [], links: [], taskNames: new Map(), curationSelected: () => ['a', 'b'], ...extra.ctx },
    state: { tools: {}, sessions: [], issues: { blur: 2, dark: 0 }, scope: null, issue: '', loaded: true, pre: 2, cvat: { scope: 'project', task: null, job: null, direction: 'both' } },
    scopeKey: 'al-scope-9', projectId: 9, isActive: () => false, issueName: (x) => x, drawScope: () => {}, drawSend: () => {}, loadSessions: async () => {},
    ...extra,
  };
}

const { sessionCard } = await import(JS + 'integrations/external_sessions.js');

setMessages({ 'annotate.scope_task_named': 'Task {task}', 'annotate.scope_issue_named': 'Issue {issue}' }, 'en');

const session = (status, extra = {}) => ({ id: 's1', tool: 'fiftyone', scope: 'all', status, images: 3, created: '2026-01-01T00:00:00', links: [], ...extra });
const buttonsOf = (card) => [...card.querySelectorAll('.session-actions button')].map((b) => b.dataset.act || b.textContent);

test('sessionCard: an open session can be brought back and closed', () => {
  const block = makeBlock({ ctx: { fiftyoneEdited: {} }, diffView: () => document.createElement('div') });
  const card = sessionCard(block, session('open'), true);
  assert.equal(card.id, 'session-s1');
  assert.equal(card.querySelectorAll('.session-actions button').length, 2);
  assert.ok(card.querySelector('.session-actions .primary'));
});

test('sessionCard: a pulled session with changes can be applied or discarded; without changes the apply is off', () => {
  const block = makeBlock({ ctx: { fiftyoneEdited: {} }, diffView: () => document.createElement('div') });
  const withChanges = sessionCard(block, session('pulled', { diff: { images_changed: 2 } }));
  const apply = withChanges.querySelector('.session-actions button');
  assert.equal(apply.disabled, false);
  const without = sessionCard(block, session('pulled', { diff: { images_changed: 0 } }));
  assert.equal(without.querySelector('.session-actions button').disabled, true);
  assert.ok(without.querySelector('.session-actions .muted'));
});

test('sessionCard: the scope of a session says its issue, its task or its one image', () => {
  const block = makeBlock({ ctx: { fiftyoneEdited: {}, taskNames: new Map([[4, 'Batch A']]) }, issueName: () => 'Blurry' });
  assert.match(sessionCard(block, session('open', { scope: 'task', task: 4 })).getAttribute('aria-label'), /Task Batch A/);
  assert.match(sessionCard(block, session('open', { scope: 'issue', issue: 'blur' })).getAttribute('aria-label'), /Issue Blurry/);
  assert.equal(sessionCard(block, session('open', { scope: 'selected', images: 1 })).dataset.session, 's1');
});

/** Clicks the first button of an open session while the API refuses it with `status`; returns how often the sessions were read again. */
async function refusedPull(status) {
  let reloads = 0;
  const block = makeBlock({ ctx: { fiftyoneEdited: {} }, loadSessions: async () => { reloads += 1; } });
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status, text: async () => JSON.stringify({ detail: 'gone' }) });
  try {
    const btn = sessionCard(block, session('open'), true).querySelector('.session-actions button');
    btn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(btn.disabled, false, 'the button can be used again');
  } finally {
    globalThis.fetch = real;
  }
  return reloads;
}

test('a session button refused with 404 or 409 reads the sessions again, any other error does not (#2093)', async () => {
  assert.equal(await refusedPull(404), 1);
  assert.equal(await refusedPull(409), 1);
  assert.equal(await refusedPull(500), 0);
});
