import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { annotateBlock, leadSession } = await import('../../../src/activelabel/web/static/js/integrations/external.js');

setMessages({ 'annotate.tool.cvat': 'CVAT', 'annotate.tool.fiftyone': 'FiftyOne' }, 'en');

const ANSWERS = {
  '/api/annotation-tools': [{ tool: 'cvat', configured: false }, { tool: 'fiftyone', configured: true }],
  '/api/projects/2/annotate': { sessions: [] },
  '/api/projects/2/tasks?jobs=false&remote_state=false&limit=1': { tasks: [], total: 0 },
  '/api/projects/2/preannotations?unreviewed_only=true': { unreviewed: 0 },
  '/api/projects/2/curation': { issues: {} },
  '/api/projects/2/annotate/prefs': { review_first: false },
};

test('the CVAT and FiftyOne tabs load the tools, sessions, tasks, pre-annotations and issues of the project', async () => {
  const ctx = { project: { id: 2, task: 'detection', classes: ['cat'], counts: { active: 3 } }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  const page = {
    ctx, projectId: 2, isActive: () => false, jobStarted: async () => {}, refreshProject: async () => true,
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = ANSWERS[url];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try {
    const block = annotateBlock(page);
    assert.ok(block.cvatSection && block.fiftyoneSection);
    await block.mount();
    // #1432, #2302: without a connection the section opens the setup dialog right here, with no form and no second "CVAT" title
    const cta = block.cvatSection.querySelector('#cvat-setup');
    assert.equal(cta.tagName, 'BUTTON');
    assert.equal(cta.classList.contains('primary'), false, 'importing files leads Import and sync (#4095)');
    assert.equal(block.fiftyoneSection.querySelector('#fo-open')?.classList.contains('primary') ?? false, false, 'so does not "Edit in FiftyOne"');
    const proto = window.HTMLDialogElement.prototype;
    if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
    cta.click();
    assert.ok(document.querySelector('dialog #tool-url'), 'the connection is set up in the project');
    document.querySelectorAll('dialog').forEach((d) => d.remove());
    assert.equal(block.cvatSection.querySelector('.blocked-title'), null);
    assert.ok(block.cvatSection.querySelector('#cvat-connection').closest('[hidden]'), 'the card with the connection stays hidden until CVAT is set up');
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual([...new Set(asked)].sort(), Object.keys(ANSWERS).sort());
});

test('the tools are opened from their own tabs: Open in CVAT on a linked project, the FiftyOne button once it is installed (#602)', async () => {
  setMessages({ 'annotate.tool.cvat': 'CVAT', 'open.cvat_project': 'Open project in CVAT', 'open.fo_edit': 'Edit in FiftyOne' }, 'en');
  const link = { tool: 'cvat', url: 'https://cvat.example/projects/4', remote_name: 'P' };
  const ctx = { project: { id: 2, task: 'classification', classes: ['cat'], counts: { active: 3 } }, jobs: [], links: [link], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  const page = {
    ctx, projectId: 2, isActive: () => false, jobStarted: async () => {}, refreshProject: async () => true,
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const answers = { ...ANSWERS, '/api/annotation-tools': [{ tool: 'cvat', configured: true, url: 'https://cvat.example', username: 'u' }, { tool: 'fiftyone', configured: true }] };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: answers[url] !== undefined, status: answers[url] !== undefined ? 200 : 404, text: async () => JSON.stringify(answers[url] ?? {}) });
  try {
    const block = annotateBlock(page);
    document.body.append(block.cvatSection, block.fiftyoneSection);
    await block.mount();
    await settle();
    assert.equal(block.cvatSection.querySelector('a#cvat-open').getAttribute('href'), link.url);
    assert.ok(block.fiftyoneSection.querySelector('#fo-open'));
  } finally {
    globalThis.fetch = real;
    document.body.replaceChildren();
  }
});

test('an open FiftyOne session says how to edit with the mouse, a pulled one does not (#706)', async () => {
  setMessages({ 'annotate.tool.fiftyone': 'FiftyOne', 'annotate.fo_mouse_hint': 'Click a box to select it; drag to move it.' }, 'en');
  const ctx = { project: { id: 2, task: 'detection', classes: ['cat'], counts: { active: 3 } }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  const page = {
    ctx, projectId: 2, isActive: () => false, jobStarted: async () => {}, refreshProject: async () => true,
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const session = (id, status) => ({ id, tool: 'fiftyone', scope: 'all', status, images: 3, links: [{ url: 'http://localhost:5161/datasets/d' }] });
  const answers = { ...ANSWERS, '/api/projects/2/annotate': { sessions: [session('a', 'open'), session('b', 'pulled')] } };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: answers[url] !== undefined, status: answers[url] !== undefined ? 200 : 404, text: async () => JSON.stringify(answers[url] ?? {}) });
  try {
    const block = annotateBlock(page);
    document.body.append(block.fiftyoneSection);
    await block.mount();
    const open = block.fiftyoneSection.querySelector('#session-a .fo-mouse-hint');
    assert.ok(open, 'the open session shows the hint');
    assert.match(open.textContent, /drag to move/);
    assert.equal(block.fiftyoneSection.querySelector('#session-b .fo-mouse-hint'), null);
  } finally {
    globalThis.fetch = real;
    document.body.replaceChildren();
  }
});

test('the CVAT card shows no link to a project deleted in CVAT, and the open row stays empty: the card of the failed comparison says what to do (#695)', async () => {
  setMessages({ 'annotate.tool.cvat': 'CVAT', 'sync.remote_deleted': '{name} (deleted in CVAT)', 'sync.remote_project': 'Project in {tool}' }, 'en');
  const link = { tool: 'cvat', url: 'http://cvat.test/projects/7', remote_id: '7', remote_name: 'Pets', images: 3 };
  const failed = { id: 'j1', kind: 'sync_plan', status: 'failed', created: '2026-11-27T10:00:00', error_code: 'remote_gone' };
  const ctx = { project: { id: 2, task: 'detection', classes: ['cat'], counts: { active: 3 } }, jobs: [failed], links: [link], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  const page = {
    ctx, projectId: 2, isActive: () => false, isRemoteGone: (job) => job.error_code === 'remote_gone', jobStarted: async () => {}, refreshProject: async () => true,
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const answers = { ...ANSWERS, '/api/annotation-tools': [{ tool: 'cvat', configured: true, url: 'http://cvat.test', username: 'u' }, { tool: 'fiftyone', configured: true }] };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: answers[url] !== undefined, status: answers[url] !== undefined ? 200 : 404, text: async () => JSON.stringify(answers[url] ?? {}) });
  try {
    const block = annotateBlock(page);
    document.body.append(block.cvatSection);
    await block.mount();
    const facts = block.cvatSection.querySelector('.link-facts');
    assert.equal(facts.querySelector('a'), null);
    assert.match(facts.textContent, /Pets \(deleted in CVAT\)/);
    assert.equal(block.cvatSection.querySelector('#cvat-open-reason'), null);
    assert.equal(block.cvatSection.querySelector('#cvat-open'), null);
  } finally {
    globalThis.fetch = real;
    document.body.replaceChildren();
  }
});

test('the CVAT card flags a project deleted in CVAT before any comparison, from what CVAT answered for the task list', async () => {
  setMessages({ 'annotate.tool.cvat': 'CVAT', 'sync.remote_deleted': '{name} (deleted in CVAT)', 'sync.remote_project': 'Project in {tool}' }, 'en');
  const link = { tool: 'cvat', url: 'http://cvat.test/projects/7', remote_id: '7', remote_name: 'Pets', images: 3 };
  const ctx = { project: { id: 2, task: 'detection', classes: ['cat'], counts: { active: 3 } }, jobs: [], links: [link], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  const page = {
    ctx, projectId: 2, isActive: () => false, isRemoteGone: () => false, jobStarted: async () => {}, refreshProject: async () => true,
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const task = { id: 5, name: 'Task 1', jobs: [], cvat: 'remote_gone' };
  const answers = { ...ANSWERS, '/api/annotation-tools': [{ tool: 'cvat', configured: true, url: 'http://cvat.test', username: 'u' }, { tool: 'fiftyone', configured: true }],
    '/api/projects/2/tasks?jobs=false&remote_state=false&limit=1': { tasks: [{ id: 5 }], total: 1 }, '/api/projects/2/tasks?ids=5': { tasks: [task] } };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: answers[url] !== undefined, status: answers[url] !== undefined ? 200 : 404, text: async () => JSON.stringify(answers[url] ?? {}) });
  try {
    const block = annotateBlock(page);
    document.body.append(block.cvatSection);
    await block.mount();
    const facts = block.cvatSection.querySelector('.link-facts');
    assert.equal(facts.querySelector('a'), null, 'no link to a project that is gone');
    assert.match(facts.textContent, /Pets \(deleted in CVAT\)/);
  } finally {
    globalThis.fetch = real;
    document.body.replaceChildren();
  }
});

test('#706: "Review before applying" shows the saved choice and saves a change', async () => {
  setMessages({ 'annotate.review_first': 'Review before applying' }, 'en');
  const ctx = { project: { id: 2, task: 'detection', classes: ['cat'], counts: { active: 3 } }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  const page = {
    ctx, projectId: 2, isActive: () => false, jobStarted: async () => {}, refreshProject: async () => true,
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const answers = { ...ANSWERS, '/api/projects/2/annotate/prefs': { review_first: true } };
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === 'PUT') {
      sent.push(JSON.parse(options.body));
      return { ok: true, status: 200, text: async () => options.body };
    }
    return { ok: answers[url] !== undefined, status: answers[url] !== undefined ? 200 : 404, text: async () => JSON.stringify(answers[url] ?? {}) };
  };
  try {
    const block = annotateBlock(page);
    document.body.append(block.fiftyoneSection);
    await block.mount();
    const box = block.fiftyoneSection.querySelector('#annotate-review-first');
    assert.equal(box.checked, true);
    box.checked = false;
    box.dispatchEvent(new window.Event('change'));
    await settle();
    assert.deepEqual(sent, [{ review_first: false }]);
  } finally {
    globalThis.fetch = real;
    document.body.replaceChildren();
  }
});

test('#2356: a project the App only shows (values, keypoints) has no review choice, image choice or sessions on the FiftyOne tab', async () => {
  setMessages({ 'annotate.review_first': 'Review before applying', 'open.fo_view': 'Open in {tool}' }, 'en');
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: ANSWERS[url] !== undefined, status: ANSWERS[url] !== undefined ? 200 : 404, text: async () => JSON.stringify(ANSWERS[url] ?? {}) });
  try {
    for (const [capabilities, hidden] of [[{ fiftyone_edit: false, numeric_targets: true }, true], [{ fiftyone_edit: true }, false]]) {
      const project = { id: 2, task: hidden ? 'regression' : 'detection', classes: ['cat'], counts: { active: 3 }, capabilities };
      const ctx = { project, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
      const page = {
        ctx, projectId: 2, isActive: () => false, jobStarted: async () => {}, refreshProject: async () => true,
        startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
        diffView: () => null, issueName: (x) => x,
      };
      const block = annotateBlock(page);
      document.body.append(block.fiftyoneSection);
      await block.mount();
      await settle();
      const shown = (selector) => !block.fiftyoneSection.querySelector(selector).closest('[hidden]');
      assert.deepEqual(['.fo-prefs', '#annotate-choose', '#annotate-sessions'].map(shown), [!hidden, !hidden, !hidden]);
      document.body.replaceChildren();
    }
  } finally {
    globalThis.fetch = real;
  }
});

test('#706: an applied session can be undone from its card', async () => {
  setMessages({ 'annotate.tool.fiftyone': 'FiftyOne', 'annotate.undo': 'Undo', 'annotate.undone': 'Apply undone', 'annotate.scope_single_image': 'One image' }, 'en');
  const ctx = { project: { id: 2, task: 'detection', classes: ['cat'], counts: { active: 3 } }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  let refreshed = 0;
  const page = {
    ctx, projectId: 2, isActive: () => false, jobStarted: async () => {}, refreshProject: async () => { refreshed += 1; return true; },
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const applied = { id: 'a', tool: 'fiftyone', scope: 'selected', status: 'applied', images: 1, links: [], applied: { backup: 'x.json' } };
  const old = { id: 'b', tool: 'fiftyone', scope: 'all', status: 'applied', images: 1, links: [], applied: {} };
  const answers = { ...ANSWERS, '/api/projects/2/annotate': { sessions: [applied, old] } };
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === 'POST') {
      posted.push(url);
      return { ok: true, status: 200, text: async () => JSON.stringify({ session: { ...applied, status: 'pulled' } }) };
    }
    return { ok: answers[url] !== undefined, status: answers[url] !== undefined ? 200 : 404, text: async () => JSON.stringify(answers[url] ?? {}) };
  };
  try {
    const block = annotateBlock(page);
    document.body.append(block.fiftyoneSection);
    await block.mount();
    const undo = [...block.fiftyoneSection.querySelectorAll('#session-a button')].find((b) => b.textContent === 'Undo');
    assert.ok(undo, 'the applied session offers Undo');
    assert.match(block.fiftyoneSection.querySelector('#session-a .session-meta').textContent, /One image/);  // from an image's window
    assert.equal([...block.fiftyoneSection.querySelectorAll('#session-b button')].find((b) => b.textContent === 'Undo'), undefined);
    undo.click();
    await settle();
    assert.deepEqual(posted, ['/api/projects/2/annotate/a/undo']);
    assert.equal(refreshed, 1);
  } finally {
    globalThis.fetch = real;
    document.body.replaceChildren();
  }
});

test('#700 #4112: the FiftyOne tab does not repeat the count of the header; a session card says its own when the edits are in several', async () => {
  setMessages({
    'annotate.tool.fiftyone': 'FiftyOne',
    'annotate.edited_n_one': '{n} image edited in FiftyOne, not in the project yet',
    'annotate.edited_n_other': '{n} images edited in FiftyOne, not in the project yet',
    'annotate.edited_review': 'Show the session',
    'annotate.edited_pull': 'Bring the edits',
  }, 'en');
  const ctx = { project: { id: 2, task: 'detection', classes: ['cat'], counts: { active: 3 } }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  const page = {
    ctx, projectId: 2, isActive: () => false, jobStarted: async () => {}, refreshProject: async () => true,
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const session = (id, status) => ({ id, tool: 'fiftyone', scope: 'all', status, images: 3, links: [] });
  const data = { sessions: [session('a', 'applied'), session('b', 'open')], edited_count: 3, edited: { a: 1, b: 2 } };
  const answers = { ...ANSWERS, '/api/projects/2/annotate': data };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: answers[url] !== undefined, status: answers[url] !== undefined ? 200 : 404, text: async () => JSON.stringify(answers[url] ?? {}) });
  try {
    const block = annotateBlock(page);
    document.body.append(block.fiftyoneSection);
    await block.mount();
    const section = block.fiftyoneSection;
    assert.equal(section.querySelector('.fo-edited'), null, 'the header line is not repeated in the tab');
    assert.match(section.querySelector('#session-b .fo-session-edited').textContent, /2 images edited/);
    assert.match(section.querySelector('#session-a .fo-session-edited').textContent, /1 image edited/);
    assert.ok([...section.querySelectorAll('#session-a button')].some((b) => b.textContent === 'Bring the edits'), 'an applied session edited again can be brought back');
    assert.equal(section.querySelector('#session-b').textContent.includes('Bring the edits'), false);
    // every edit in one session: the header says it, its card does not repeat it
    ctx.fiftyoneEdited = { sessions: data.sessions, edited_count: 2, edited: { b: 2 } };
    ctx.editedWatchers.forEach((draw) => draw(ctx.fiftyoneEdited));
    assert.equal(section.querySelector('.fo-session-edited'), null);
    // the count went to 0 (sent back): the session line goes away
    ctx.fiftyoneEdited = { sessions: data.sessions, edited_count: 0, edited: {} };   // what refreshEdited keeps
    ctx.editedWatchers.forEach((draw) => draw(ctx.fiftyoneEdited));
    assert.equal(section.querySelector('.fo-session-edited'), null);
  } finally {
    globalThis.fetch = real;
    document.body.replaceChildren();
  }
});

test('#336: the session that waits for its next step is the FiftyOne tab\'s primary, the first one only', () => {
  const s = (id, status, extra = {}) => ({ id, tool: 'fiftyone', status, ...extra });
  assert.equal(leadSession([], null), null);
  assert.equal(leadSession([s('a', 'applied'), s('b', 'closed')], null), null);
  assert.equal(leadSession([s('a', 'applied'), s('b', 'open'), s('c', 'open')], null), 'b');
  assert.equal(leadSession([s('a', 'pulled', { diff: { images_changed: 0 } })], null), null, 'nothing to apply');
  assert.equal(leadSession([s('a', 'pulled', { diff: { images_changed: 2 } })], null), 'a');
  assert.equal(leadSession([{ id: 'x', tool: 'label_studio', status: 'open' }], null), null, 'a tool this version has no more');
});

test('showing the tab again reads the saved logins: CVAT set up in another tab is not still asked for', async () => {
  const ctx = { project: { id: 2, task: 'detection', classes: ['cat'], counts: { active: 3 } }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} };
  const page = {
    ctx, projectId: 2, isActive: () => false, jobStarted: async () => {}, refreshProject: async () => true,
    startSync: async () => {}, syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
    diffView: () => null, issueName: (x) => x,
  };
  const answers = { ...ANSWERS };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = answers[url];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try {
    const leads = [];
    const block = annotateBlock(page, (lead) => leads.push(lead));
    await block.mount();
    const asking = () => !block.cvatSection.querySelector('#cvat-setup').closest('[hidden]');
    assert.ok(asking(), 'not set up yet');
    assert.deepEqual(leads, ['files'], 'importing files leads until CVAT is set up (#4095)');
    answers['/api/annotation-tools'] = [{ tool: 'cvat', configured: true, url: 'https://cvat.test', username: 'u' }, { tool: 'fiftyone', configured: true }];
    await block.show();
    await settle();
    assert.equal(asking(), false, 'the setup button goes once the login is saved');
    assert.deepEqual(leads, ['files', 'cvat'], 'then the comparison with CVAT leads (#4095)');
    answers['/api/annotation-tools'] = ANSWERS['/api/annotation-tools'];
    await block.refresh();
    await settle();
    assert.ok(asking(), 'a refresh reads the logins too');
  } finally {
    globalThis.fetch = real;
  }
});
