import test, { mock } from 'node:test';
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
const { closeOldNews, createActivities } = await import('../../../src/activelabel/web/static/js/pages/project_jobs.js');
const { QUEUE_ROWS } = await import('../../../src/activelabel/web/static/js/shell/queue_indicator.js');

setMessages({
  'jobs.title': 'Activities', 'jobs.running_n_one': '{n} running', 'jobs.running_n_other': '{n} running',
  'job.status.failed': 'Failed', 'jobs.dismiss': 'Dismiss', 'error.sync_remote_changed': 'Changed in CVAT', 'error.sync_local_changed': 'Changed here',
  'error.disk_full': 'Disk full',
}, 'en');

/** A page object with the parts the activity strip reads, and a fresh strip. */
function makePage(jobs = [], extra = {}) {
  const jobsBox = document.createElement('section');
  document.body.appendChild(jobsBox);
  const ctx = {
    jobs, jobStatus: new Map(), panels: {}, watchers: [], syncDismissed: new Set(), openWhenDone: new Map(), syncTool: {}, syncNotify: new Set(),
  };
  const page = {
    ctx, jobsBox, projectId: 9, planIsEmpty: () => true, refreshProject: async () => true, showMissing: () => {}, showTab: () => {}, ...extra,
  };
  return { page, ctx, jobsBox, acts: createActivities(page) };
}

test('a job is active while queued or running, and kindActive looks at the kinds given', () => {
  const { acts } = makePage([{ id: 'a', kind: 'curation', status: 'running' }, { id: 'b', kind: 'training', status: 'done' }]);
  assert.ok(acts.isActive({ status: 'queued' }) && acts.isActive({ status: 'running' }));
  assert.ok(!acts.isActive({ status: 'failed' }));
  assert.ok(acts.kindActive('curation', 'export'));
  assert.ok(!acts.kindActive('training'));
});

test('a stale comparison and a deleted remote project are told apart from other failures', () => {
  const { acts } = makePage();
  assert.ok(acts.isStale({ kind: 'sync_apply', error_code: 'plan_not_found' }));
  assert.ok(!acts.isStale({ kind: 'sync_plan', error_code: 'plan_not_found' }));
  assert.ok(acts.isRemoteGone({ kind: 'sync_plan', error_code: 'remote_gone' }));
  assert.equal(acts.jobError({ kind: 'sync_apply', error_code: 'sync_remote_changed' }), 'Changed in CVAT');
  assert.equal(acts.jobError({ kind: 'sync_apply', error_code: 'sync_local_changed' }), 'Changed here');
  assert.equal(acts.jobError({ kind: 'curation', error_code: 'disk_full', error: 'x' }), 'Disk full');
});

test('the strip is hidden without jobs and shows the running ones', () => {
  const { ctx, jobsBox, acts } = makePage();
  acts.renderJobs();
  assert.equal(jobsBox.hidden, true);
  ctx.jobs = [{ id: 'r', kind: 'curation', status: 'running', created: '2026-01-01T00:00:00' }];
  acts.renderJobs();
  assert.equal(jobsBox.hidden, false);
  assert.match(jobsBox.textContent, /1 running/);
  jobsBox.remove();
});

test('pollJobs reads the jobs of the project and draws them', async () => {
  const { ctx, jobsBox, acts } = makePage();
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify([{ id: 'f', kind: 'curation', status: 'failed', error_code: 'disk_full', created: '2026-01-01T00:00:00' }]) };
  };
  try {
    await acts.pollJobs();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(asked, ['/api/projects/9/jobs']);
  assert.equal(ctx.jobs.length, 1);
  assert.equal(acts.isPolling(), false);  // nothing running: no next poll
  assert.equal(jobsBox.hidden, false);
  jobsBox.remove();
});

/** A tab the browser opened for the FiftyOne App. */
const fakeTab = () => ({ closed: false, location: { href: 'about:blank' }, close() { this.closed = true; } });

/** Runs one poll that finds `job` finished after the strip saw it running, with `tab` reserved for it. */
async function finish(job, tab) {
  const { ctx, acts } = makePage();
  ctx.jobStatus.set(job.id, 'running');
  ctx.openWhenDone.set(job.id, tab);
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => [job], text: async () => JSON.stringify([job]) });
  await acts.pollJobs();
  return ctx;
}

test('a finished FiftyOne job takes the reserved tab to the App', async () => {
  const tab = fakeTab();
  const ctx = await finish({ id: 'f', kind: 'fiftyone', status: 'done', result: { url: 'http://localhost:5161/datasets/x' }, created: '1' }, tab);
  assert.equal(tab.location.href, 'http://localhost:5161/datasets/x');
  assert.equal(tab.closed, false);
  assert.equal(ctx.openWhenDone.size, 0);
});

test('an edit session takes the reserved tab to the link of its view', async () => {
  const tab = fakeTab();
  const result = { links: [{ label: 'FiftyOne', url: 'http://localhost:5161/datasets/x?view=v' }], session: { id: 's' } };
  await finish({ id: 'e', kind: 'annotate_send', status: 'done', result, created: '1' }, tab);
  assert.equal(tab.location.href, 'http://localhost:5161/datasets/x?view=v');
});

test('a job that failed or was stopped closes the reserved tab and a failure says why', async () => {
  const tab = fakeTab();
  await finish({ id: 'g', kind: 'fiftyone', status: 'failed', error: 'No free port for the FiftyOne App', created: '1' }, tab);
  assert.equal(tab.closed, true);
  assert.equal(tab.location.href, 'about:blank');
  const stopped = fakeTab();
  await finish({ id: 'h', kind: 'fiftyone', status: 'cancelled', created: '1' }, stopped);
  assert.equal(stopped.closed, true);
});

test('an address that is not http is never opened', async () => {
  const tab = fakeTab();
  await finish({ id: 'i', kind: 'fiftyone', status: 'done', result: { url: 'javascript:alert(1)' }, created: '1' }, tab);
  assert.equal(tab.location.href, 'about:blank');
  assert.equal(tab.closed, true);
});

test('#861: a job that starts and ends between two reads is seen at the next read of the queue', async () => {
  /* a page of its own project: its reads are told apart from the strips of the other tests, still on the page */
  const jobsBox = document.createElement('section');
  document.body.appendChild(jobsBox);
  const ctx = { jobs: [], jobStatus: new Map(), panels: {}, watchers: [], syncDismissed: new Set(), openWhenDone: new Map() };
  const { pollJobs } = createActivities({ ctx, jobsBox, projectId: 861, planIsEmpty: () => true, refreshProject: async () => true, showMissing: () => {}, showTab: () => {} });
  let seen = 0;
  ctx.watchers.push(() => { seen += 1; });
  const job = { id: 'quick', kind: 'rebuild_thumbnails', status: 'done', created: '2026-12-06T10:00:00' };
  const real = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/projects/861/')) reads += 1;
    return { ok: true, status: 200, json: async () => [job], text: async () => JSON.stringify([job]) };
  };
  const realNow = Date.now;
  try {
    document.dispatchEvent(new window.CustomEvent(QUEUE_ROWS, { detail: { rows: [] } }));   // before the page's own first read (#1891)
    await settle();
    assert.equal(reads, 0);
    await pollJobs();   // the page reads the jobs when it opens
    assert.equal(reads, 1);
    document.dispatchEvent(new window.CustomEvent(QUEUE_ROWS, { detail: { rows: [] } }));   // right after it: nothing new to ask (#1891)
    await settle();
    assert.equal(reads, 1);
    Date.now = () => realNow() + 60000;   // a minute later
    document.dispatchEvent(new window.CustomEvent(QUEUE_ROWS, { detail: { rows: [] } }));   // no row: the job never queued here
    await settle();
    assert.equal(reads, 2);
    assert.deepEqual(ctx.jobs.map((j) => j.id), ['quick']);
    assert.ok(seen >= 1);   // the overview's watcher redraws its activity card
    document.body.replaceChildren();   // the page was left
    document.dispatchEvent(new window.CustomEvent(QUEUE_ROWS, { detail: { rows: [] } }));
    await settle();
    assert.equal(reads, 2);   // no read once the strip is gone
  } finally {
    Date.now = realNow;
    globalThis.fetch = real;
  }
});

test('#1737: a job of the project that ended elsewhere (another tab, the API, a map of the runner) reads the project and its open steps again', async () => {
  let refreshed = 0;
  const steps = [];
  const { ctx, jobsBox } = makePage([], { refreshProject: async () => { refreshed += 1; return true; } });
  ctx.panels = { explore: { mounted: true, refresh: () => steps.push('explore') }, curation: { mounted: false, refresh: () => steps.push('curation') } };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '[]' });
  const read = async (ended) => {
    document.dispatchEvent(new window.CustomEvent(QUEUE_ROWS, { detail: { rows: [], ended } }));
    await settle();
  };
  try {
    await read({ 9: 3, 4: 1 });
    assert.deepEqual([refreshed, steps], [0, []], 'what ended before the page was opened is not news');
    await read({ 9: 3, 4: 2 });
    assert.deepEqual([refreshed, steps], [0, []], 'nor a job of another project');
    await read({ 9: 4, 4: 2 });
    assert.deepEqual([refreshed, steps], [1, ['explore']]);
  } finally {
    globalThis.fetch = real;
    jobsBox.remove();
  }
});

/* ---- the card, the history and the texts of a finished job (#853) ---- */

const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

const RUNNING = { id: 'r1', kind: 'analyze', status: 'running', done: 2, total: 8, message: 'Measuring images', created: '2026-01-02T00:00:00' };
const DONE = { id: 'd1', kind: 'analyze', status: 'done', result: { measured: 5, issues: { blurry: 2, dark: 1 } }, created: '2026-01-01T00:00:00' };

/** The pill opened: the card with its head and one row per job. */
function openCard(jobs, extra = {}) {
  localStorage.clear();
  const made = makePage(jobs, extra);
  made.acts.renderJobs();
  made.jobsBox.querySelector('[data-jobs="open"]').click();
  return made;
}

test('opening the pill shows the card with the progress, the message and a way to stop what runs', () => {
  const { jobsBox } = openCard([RUNNING, DONE]);
  assert.ok(jobsBox.querySelector('[data-jobs="min"]'));
  const row = jobsBox.querySelector('li[data-job="r1"]');
  assert.match(row.textContent, /2 \/ 8/);
  assert.ok(row.querySelector('.job-msg'));
  assert.ok(row.querySelector('button.btn.small'), 'Cancel');
  assert.equal(jobsBox.querySelector('[data-jobs="close"]'), null, '#3955: Minimize is the one way to put the card away while a job runs');
  assert.ok(jobsBox.querySelector('li[data-job="d1"]'), 'the latest finished one is there too');
  jobsBox.remove();
});

test('Stop posts the cancel of the job and reads the jobs again', async () => {
  const { jobsBox } = openCard([RUNNING]);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    asked.push(`${init.method || 'GET'} ${url}`);
    return { ok: true, status: 200, text: async () => JSON.stringify([]) };
  };
  try {
    jobsBox.querySelector('li[data-job="r1"] button.btn.small').click();
    await settle();
  } finally { globalThis.fetch = real; }
  assert.deepEqual(asked, ['POST /api/jobs/r1/cancel', 'GET /api/projects/9/jobs']);
  jobsBox.remove();
});

test('minimizing and closing the card are remembered for this project in this browser', () => {
  const { jobsBox, acts } = openCard([DONE]);
  jobsBox.querySelector('[data-jobs="min"]').click();
  assert.ok(jobsBox.querySelector('[data-jobs="open"]'), 'back to the pill');
  assert.equal(JSON.parse(localStorage.getItem('al.jobs.9')).min, true);
  jobsBox.querySelector('[data-jobs="open"]').click();
  jobsBox.querySelector('[data-jobs="close"]').click();
  assert.equal(jobsBox.hidden, true);
  assert.deepEqual(JSON.parse(localStorage.getItem('al.jobs.9')).closed, ['d1']);
  acts.renderJobs();
  assert.equal(jobsBox.hidden, true, 'a closed activity stays closed');
  jobsBox.remove();
});

test('a failure stays on the pill with a dismiss button until it is opened; a success fades', () => {
  localStorage.clear();
  const failed = makePage([{ id: 'f1', kind: 'analyze', status: 'failed', error: 'x', created: '2026-01-01T00:00:00' }]);
  failed.acts.renderJobs();
  assert.ok(failed.jobsBox.querySelector('.jobs-pill.is-failed:not(.fades)'));
  failed.jobsBox.querySelector('[data-jobs="dismiss"]').click();
  assert.equal(failed.jobsBox.hidden, true);
  failed.jobsBox.remove();
  localStorage.clear();
  const ok = makePage([DONE]);
  ok.acts.renderJobs();
  assert.ok(ok.jobsBox.querySelector('.jobs-pill.is-done.fades'));
  assert.equal(ok.jobsBox.querySelector('[data-jobs="dismiss"]'), null);
  ok.jobsBox.remove();
});

test('the history lists the finished jobs, clears them and closes', async () => {
  const jobs = [DONE, { ...DONE, id: 'd2', created: '2026-01-03T00:00:00' }, { id: 'e1', kind: 'analyze', status: 'failed', error: 'boom', created: '2026-01-04T00:00:00' }];
  const { jobsBox } = openCard(jobs);
  jobsBox.querySelector('.jobs-head .btn.small').click();   // "History (n)"
  const dlg = document.querySelector('dialog[open]');
  assert.equal(dlg.querySelectorAll('li.job').length, 3);
  assert.match(dlg.textContent, /boom/);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    asked.push(`${init.method || 'GET'} ${url}`);
    return { ok: true, status: 200, text: async () => JSON.stringify([]) };
  };
  try {
    dlg.querySelector('.btn.danger-outline').click();
    await settle();
  } finally { globalThis.fetch = real; }
  assert.deepEqual(asked, ['DELETE /api/projects/9/jobs', 'GET /api/projects/9/jobs']);
  assert.equal(document.querySelector('dialog[open]'), null);
  jobsBox.remove();
});

test('a finished job names where to see its result, and a FiftyOne view or an export gets its own link', () => {
  const jobs = [
    { id: 'a', kind: 'curation_analyze', status: 'done', created: '2026-01-01T00:00:00' },
    { id: 'b', kind: 'open_fiftyone', status: 'done', result: { url: 'http://localhost:5151' }, created: '2026-01-02T00:00:00' },
    { id: 'c', kind: 'dataset_export', status: 'done', params: { number: 3 }, result: { images: 4, format: 'coco' }, created: '2026-01-03T00:00:00' },
  ];
  const calls = [];
  const { jobsBox } = openCard(jobs, { showTab: (step, scroll) => calls.push([step, scroll]) });
  jobsBox.querySelector('.jobs-head .btn.small').click();
  const dlg = document.querySelector('dialog[open]');
  assert.ok(dlg.querySelector('li[data-job="b"] a[href="http://localhost:5151"]'), 'the App address');
  assert.ok(dlg.querySelector('li[data-job="c"] a[download]'), 'the export download');
  assert.equal(dlg.querySelector('li[data-job="b"] button'), null, 'a FiftyOne job has no "see result"');
  dlg.querySelector('li[data-job="a"] button').click();
  assert.deepEqual(calls, [['curation', true]]);
  assert.equal(document.querySelector('dialog[open]'), null, 'the history closes');
  jobsBox.remove();
});

test('the line a finished job leaves says what changed, by kind', () => {
  const texts = (job) => {
    const { jobsBox } = openCard([{ ...job, created: '2026-01-01T00:00:00' }, { id: 'old', kind: 'analyze', status: 'done', created: '2025-01-01T00:00:00' }]);
    const text = jobsBox.querySelector('li[data-job="' + job.id + '"] .job-msg');
    const out = text ? text.textContent : '';
    jobsBox.remove();
    return out;
  };
  assert.match(texts(DONE), /jobs\.result_analyze/);
  assert.match(texts({ id: 'n', kind: 'analyze', status: 'done', result: { measured: 0, issues: {} } }), /result_analyze_none/);
  assert.match(texts({ id: 'i', kind: 'import_folder', status: 'done', result: { added: 3 } }), /images\.added/);
  assert.match(texts({ id: 's', kind: 'annotate_send', status: 'done', result: { session: { tool: 'cvat', images: [1, 2] } } }), /result_annotate_send/);
  assert.match(texts({ id: 'p', kind: 'sync_plan', status: 'done', result: { plan_id: 'x', pull: [1], push: [], conflicts: [] } }), /result_sync_plan/);
  assert.match(texts({ id: 'q', kind: 'sync_plan', status: 'done', result: { plan_id: 'x' } }), /result_sync_plan_none/);
  assert.match(texts({ id: 'a2', kind: 'sync_apply', status: 'done', result: { pulled: 2, pushed: 1, conflicts_left: 1 } }), /result_sync_apply/);
  assert.match(texts({ id: 'pl', kind: 'annotate_pull', status: 'done', result: { diff: { images_changed: 4 } } }), /result_annotate_pull/);
  assert.equal(texts({ id: 'x', kind: 'other', status: 'done', result: {} }), '');
});

test('a failed read of the jobs is said once; a 404 means the project is gone', async () => {
  if (!document.getElementById('toasts')) document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
  const toasts = () => document.getElementById('toasts').children.length;
  const real = globalThis.fetch;
  const answering = (status) => async () => ({ ok: false, status, text: async () => JSON.stringify({ code: 'x', detail: 'down', params: {} }) });
  const gone = [];
  const made = makePage([], { showMissing: () => gone.push(true) });
  try {
    globalThis.fetch = answering(404);
    await made.acts.pollJobs();
    made.acts.stopPolling();
    assert.deepEqual(gone, [true], 'the project page says it is gone');
    const before = toasts();
    globalThis.fetch = answering(500);
    await made.acts.pollJobs();
    await settle();
    made.acts.stopPolling();
    assert.equal(made.ctx.pollFailing, true);
    assert.equal(toasts(), before + 1, 'said once, not at every retry');
  } finally {
    made.acts.stopPolling();
    globalThis.fetch = real;
    made.jobsBox.remove();
  }
});

/** Reads the jobs once, as the server answers them. */
async function readOnce(acts, jobs) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(jobs) });
  try {
    await acts.pollJobs();
  } finally {
    globalThis.fetch = real;
  }
}

test('a sync finished before the page opened is not shown again; one that finishes while it is open is (#466)', async () => {
  const { ctx, jobsBox, acts } = makePage();
  const old = { id: 'old', kind: 'sync_apply', status: 'done', created: '2026-01-01T00:00:00', result: { plan_id: 'p0' } };
  await readOnce(acts, [old]);
  assert.ok(ctx.syncDismissed.has('old'), 'old news: its result card stays hidden');
  const fresh = { id: 'new', kind: 'sync_apply', status: 'running', created: '2026-01-02T00:00:00' };
  await readOnce(acts, [old, fresh]);
  await readOnce(acts, [old, { ...fresh, status: 'done', result: { plan_id: 'p1' } }]);
  assert.equal(ctx.syncDismissed.has('new'), false, 'a result of this visit is shown');
  jobsBox.remove();
});

test('the toasts of a finished sync: "plan ready" is skipped on Annotations and when the plan is empty (#466)', async () => {
  document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
  setMessages({ 'sync.plan_ready': 'Plan ready', 'sync.applied': 'Applied' }, 'en');
  const toasts = () => [...document.querySelectorAll('#toasts .toast')].map((n) => n.dataset.text);
  const clear = () => document.querySelectorAll('#toasts .toast').forEach((n) => n.remove());
  const plan = (id) => ({ id, kind: 'sync_plan', status: 'done', created: '2026-01-02T00:00:00', result: { pull: [{ id: 1 }] } });
  const notified = async (tab, planIsEmpty, job) => {
    const { ctx, jobsBox, acts } = makePage([], { planIsEmpty: () => planIsEmpty });
    ctx.tab = tab;
    ctx.jobsSeen = true;
    ctx.syncNotify.add(job.id);
    await readOnce(acts, [job]);
    jobsBox.remove();
  };
  clear();
  await notified('annotations', false, plan('a'));
  assert.deepEqual(toasts(), [], 'the plan is already on screen');
  await notified('images', true, plan('b'));
  assert.deepEqual(toasts(), [], 'nothing to review');
  await notified('images', false, plan('c'));
  assert.deepEqual(toasts(), ['Plan ready'], 'on another step the person is told');
  clear();
  await notified('annotations', false, { id: 'd', kind: 'sync_apply', status: 'done', created: '2026-01-02T00:00:00', result: { plan_id: 'p' } });
  assert.match(toasts()[0], /^Applied/, 'an applied sync is said on any step');
  clear();
});

test('#3402: the open card of a finished job goes by itself, the one of a failure stays', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const done = openCard([DONE]);
    assert.equal(done.jobsBox.hidden, false);
    mock.timers.tick(10000);
    assert.equal(done.jobsBox.hidden, true, 'a success is closed after a few seconds');
    done.jobsBox.remove();
    const failed = openCard([{ id: 'f1', kind: 'analyze', status: 'failed', error: 'boom', created: '2026-01-01T00:00:00' }]);
    mock.timers.tick(60000);
    assert.equal(failed.jobsBox.hidden, false, 'a failure stays until it is closed');
    failed.jobsBox.remove();
  } finally { mock.timers.reset(); }
});

test('#3645: a job that ended long before the page opened is closed; a recent one and a failure stay', () => {
  const now = Date.parse('2026-12-29T15:00:00+00:00');
  const fm = { jobsKey: 'jobs-3645', jobsPrefs: { min: false, closed: new Set() } };
  closeOldNews(fm, [
    { id: 'old', status: 'done', finished: '2026-12-29T14:00:00+00:00' },
    { id: 'recent', status: 'done', finished: '2026-12-29T14:59:55+00:00' },
    { id: 'failed', status: 'failed', finished: '2026-12-29T14:00:00+00:00' },
  ], now);
  assert.deepEqual([...fm.jobsPrefs.closed], ['old']);
  assert.deepEqual(JSON.parse(localStorage.getItem('jobs-3645')).closed, ['old'], 'the choice is kept in this browser');
});
