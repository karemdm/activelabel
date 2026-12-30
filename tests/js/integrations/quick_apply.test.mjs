import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick, until } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { sessionsOfJobs, dueSessions, appliedMessage, waitJob, watchQuickEdits } = await import('../../../src/activelabel/web/static/js/integrations/quick_apply.js');

setMessages({
  'quick.applied': 'Applied: {images}; {added} added, {edited} edited, {removed} removed.',
  'annotate.images_n_one': '{n} image', 'annotate.images_n_other': '{n} images', 'annotate.undo': 'Undo',
  'annotate.undone': 'Undone.', 'quick.review': 'Review', 'quick.review_asked': 'Review asked.',
  'quick.review_needed': 'Needs a look.', 'quick.failed': 'Failed.', 'common.close': 'Close',
}, 'en');

const toasts = () => document.getElementById('toasts');

test('#807: the sessions of the lightbox are the results of its finished jobs', () => {
  const jobs = [
    { id: 'j1', status: 'done', result: { session: { id: 's1' } } },
    { id: 'j2', status: 'running' },
    { id: 'j3', status: 'done', result: { session: { id: 's3' } } },
    { id: 'j4', status: 'failed', result: null },
  ];
  assert.deepEqual(sessionsOfJobs(jobs, new Set(['j1', 'j2', 'j4'])), ['s1']);
  assert.deepEqual(sessionsOfJobs(null, new Set(['j1'])), []);
});

test('#807: only an edited session that is open or applied, and not being read, is brought back', () => {
  const data = {
    sessions: [{ id: 'a', status: 'open' }, { id: 'b', status: 'applied' }, { id: 'c', status: 'pulled' }, { id: 'd', status: 'open' }],
    edited: { a: 1, b: 2, c: 1, d: 0 },
  };
  assert.deepEqual(dueSessions(data, ['a', 'b', 'c', 'd', 'x'], new Set()), ['a', 'b']);
  assert.deepEqual(dueSessions(data, ['a', 'b'], new Set(['a'])), ['b']);
  assert.deepEqual(dueSessions(null, ['a'], new Set()), []);
});

test('#807: the message says what the apply changed', () => {
  assert.equal(appliedMessage({ images_changed: 1, edited: 1 }), 'Applied: 1 image; 0 added, 1 edited, 0 removed.');
  assert.equal(appliedMessage({ images: 2, added: 3 }), 'Applied: 2 images; 3 added, 0 edited, 0 removed.');
});

/** A fake server: `answers` maps "METHOD url" to a JSON body; every call is kept. */
function fakeServer(answers) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    calls.push(key);
    const found = answers[key];
    if (found && found.httpStatus) return { ok: false, status: found.httpStatus, text: async () => JSON.stringify({ detail: 'busy', code: 'busy' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify(found || {}) };
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

test('#807: waiting for a job reads it until it ends', async () => {
  let n = 0;
  const server = fakeServer({});
  globalThis.fetch = async () => { n += 1; return { ok: true, status: 200, text: async () => JSON.stringify({ status: n < 3 ? 'running' : 'done' }) }; };
  try {
    const job = await waitJob('j 1', { sleep: async () => {} });
    assert.equal(job.status, 'done');
    assert.equal(n, 3);
  } finally { server.restore(); }
});

function page() {
  const shown = [];
  const revealed = [];
  return {
    projectId: 5,
    ctx: { jobs: [{ id: 'j1', status: 'done', result: { session: { id: 's1' } } }], quickEditJobs: new Set(['j1']), panels: { annotations: { reveal: (sid) => revealed.push(sid) } } },
    showTab: (tab) => shown.push(tab),
    shown, revealed,
  };
}

const EDITED = { sessions: [{ id: 's1', status: 'open' }], edited: { s1: 1 } };

test('#807: coming back with the image edited applies it at once, with Undo in the message', async () => {
  toasts().replaceChildren();
  const server = fakeServer({
    'POST /api/projects/5/annotate/s1/pull?apply=auto': { id: 'p1', status: 'queued' },
    'POST /api/projects/5/annotate/s1/undo': { session: { id: 's1' } },
  });
  const p = page();
  let after = 0;
  try {
    const { watcher, bringBack } = watchQuickEdits(p, { after: () => { after += 1; }, wait: async () => ({ status: 'done', result: { applied: { images_changed: 1, edited: 1 } } }) });
    assert.ok(p.ctx.editedWatchers.includes(watcher));
    watcher(EDITED);
    watcher(EDITED);   // a second count while the first read runs does not read it twice
    await tick(); await tick();
    assert.deepEqual(server.calls, ['POST /api/projects/5/annotate/s1/pull?apply=auto']);
    assert.match(toasts().textContent, /Applied: 1 image; 0 added, 1 edited/);
    assert.equal(after, 1);
    toasts().querySelector('[data-action="quick-undo"]').click();
    await tick(); await tick();
    assert.equal(server.calls[1], 'POST /api/projects/5/annotate/s1/undo');
    assert.equal(after, 2);
    assert.equal(typeof bringBack, 'function');
  } finally { server.restore(); }
});

test('#807: edits that need a look are not applied: the message leads to the session card', async () => {
  toasts().replaceChildren();
  const server = fakeServer({ 'POST /api/projects/5/annotate/s1/pull?apply=auto': { id: 'p1' } });
  const p = page();
  try {
    const { watcher } = watchQuickEdits(p, { wait: async () => ({ status: 'done', result: { review: 'asked' } }) });
    watcher(EDITED);
    await tick(); await tick();
    assert.match(toasts().textContent, /Review asked/);
    [...toasts().querySelectorAll('button')].find((b) => b.textContent === 'Review').click();
    assert.deepEqual(p.shown, ['annotations']);
    await until(() => p.revealed.length > 0, { message: 'the sample is revealed' });
    assert.deepEqual(p.revealed, ['s1']);
  } finally { server.restore(); }
});

test('#807: nothing changed says nothing; a read already running (409) is left alone; other sessions are not touched', async () => {
  toasts().replaceChildren();
  const server = fakeServer({ 'POST /api/projects/5/annotate/s1/pull?apply=auto': { httpStatus: 409 } });
  const p = page();
  try {
    const { watcher } = watchQuickEdits(p);
    watcher({ sessions: [{ id: 'other', status: 'open' }], edited: { other: 3 } });
    watcher(EDITED);
    await tick(); await tick();
    assert.deepEqual(server.calls, ['POST /api/projects/5/annotate/s1/pull?apply=auto']);
    assert.equal(toasts().textContent, '');
    const quiet = watchQuickEdits(page(), { wait: async () => ({ status: 'done', result: { review: 'nothing_changed' } }) });
    server.restore();
    const again = fakeServer({ 'POST /api/projects/5/annotate/s1/pull?apply=auto': { id: 'p2' } });
    quiet.watcher(EDITED);
    await tick(); await tick();
    assert.equal(toasts().textContent, '');
    again.restore();
  } finally { server.restore(); }
});

test('#807: a page with no session from the lightbox reads nothing', async () => {
  const server = fakeServer({});
  try {
    const p = page();
    p.ctx.quickEditJobs = new Set();
    watchQuickEdits(p).watcher(EDITED);
    await tick();
    assert.deepEqual(server.calls, []);
  } finally { server.restore(); }
});

test('waiting for a job sleeps the given time between two reads when no other way to wait is given', async () => {
  let n = 0;
  const server = fakeServer({});
  globalThis.fetch = async () => { n += 1; return { ok: true, status: 200, text: async () => JSON.stringify({ status: n < 2 ? 'running' : 'done' }) }; };
  try {
    const job = await waitJob('j 1', { every: 1 });
    assert.equal(job.status, 'done');
    assert.equal(n, 2);
  } finally { server.restore(); }
});
