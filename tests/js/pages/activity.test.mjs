import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/activity' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent, localStorage: window.localStorage, HTMLElement: window.HTMLElement, history: window.history, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;   // jsdom has no modal dialogs: the smallest stand-ins
proto.showModal ||= function showModal() { this.setAttribute('open', ''); };
proto.close = function close() { if (!this.hasAttribute('open')) return; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initQueue } = await import('../../../src/activelabel/web/static/js/shell/queue_indicator.js');
const { initActivity } = await import('../../../src/activelabel/web/static/js/pages/activity.js');

setMessages({
  'activity.chip_all': 'All', 'activity.chip_running': 'Running', 'activity.chip_done': 'Done', 'activity.chip_failed': 'Failed or cancelled', 'activity.chip_versions': 'Versions',
  'activity.f_project': 'Project', 'activity.f_project_all': 'All projects', 'activity.empty_running': 'Nothing running right now.', 'activity.empty_all': 'No activity yet.',
  'activity.load_more': 'Load more', 'activity.type_map': 'Map', 'activity.type_version': 'Version', 'activity.status_done': 'Done', 'activity.status_failed': 'Failed',
  'job.kind.training': 'Training', 'queue.running': 'Running', 'queue.position': 'Waiting · #{n}', 'common.loading': 'Loading', 'activity.live_started': '{what} started', 'activity.live_ended': '{what} is no longer running',
}, 'en');

const RUNNING = { id: 'r', project_id: 1, project_name: 'Cats', kind: 'training', status: 'running', device: 'cpu', done: 1, total: 4 };
const EVENT = { id: 'j1', kind: 'curation_map', type: 'map', status: 'failed', when: '2026-12-01T10:00:00+00:00', project_id: 1, project_name: 'Cats', project_deleted: false, error: 'boom' };

/** What the projects endpoints answer: a page for the picker, one project by id, the brief list for a job's drawer. */
function projectsAnswer(url) {
  const cats = { id: 1, name: 'Cats' };
  const dogs = { id: 2, name: 'Dogs' };
  if (url.startsWith('/api/projects?brief')) return [cats, dogs];
  if (url.startsWith('/api/projects?')) return { items: [cats, dogs], total: 2 };
  if (url.startsWith('/api/projects/')) return Number(url.split('/').pop()) === 2 ? dogs : cats;
  return null;
}

async function withApi(queue, body) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push(String(url));
    const answer = String(url).startsWith('/api/queue') ? { items: queue }
      : projectsAnswer(String(url)) || { items: [EVENT], total: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; document.body.innerHTML = ''; window.history.replaceState(null, '', '/activity'); }
}
/* the page follows the top bar's read of the queue, so the tests start the top bar too (one at a time) */
let topBar;
const open = (url) => {
  if (topBar) topBar.stop();
  window.history.replaceState(null, '', url);
  document.body.innerHTML = '<button id="queue-toggle"></button><div id="activity-root"></div>';
  topBar = initQueue();
  initActivity();
};
const pressed = () => document.querySelector('.act-chip[aria-pressed="true"]').dataset.status;

test('All lists the running job first and then the finished ones, with translated names and no count on the Running chip (the sidebar and the top bar say it)', async () => {
  await withApi([RUNNING], async () => {
    open('/activity');
    await settle();
    const names = [...document.querySelectorAll('.act-row .act-name')].map((n) => n.textContent);
    assert.deepEqual(names, ['Training', 'Map']);
    assert.ok(!document.body.textContent.includes('curation_map'));
    assert.equal(document.querySelector('.act-chip[data-status="running"]').textContent, 'Running');   // #2528: the number lives in the sidebar and the top bar only
    assert.equal(document.querySelector('.act-chip .count'), null);
    assert.equal(pressed(), 'all');
  });
});

test('the Running chip lists only live jobs and keeps itself in the address; the project select filters', async () => {
  await withApi([RUNNING], async (calls) => {
    open('/activity');
    await settle();
    document.querySelector('.act-chip[data-status="running"]').click();
    await settle();
    assert.equal(window.location.search, '?status=running');
    assert.equal(document.querySelectorAll('.act-row').length, 1);
    document.getElementById('act-project-btn').click();   // the project filter is a search box over the projects
    await settle();
    assert.ok(calls.some((u) => u.startsWith('/api/projects?') && u.includes('limit=50') && u.includes('sort=name')));
    [...document.querySelectorAll('#act-project [role="option"]')].find((o) => o.textContent.includes('Dogs')).click();
    await settle();
    assert.equal(document.querySelector('#act-project .ipk-value').textContent, 'Dogs');
    assert.equal(window.location.search, '?status=running&project=2');
    assert.match(document.body.textContent, /Nothing running right now\./);
    document.querySelector('.act-chip[data-status="failed"]').click();
    await settle();
    assert.ok(calls.some((u) => u.includes('status=stopped') && u.includes('project=2')));
  });
});

test('the filter comes back from the address, and an old #running link opens the Running chip', async () => {
  await withApi([], async () => {
    open('/activity?status=done&project=1');
    await settle();
    assert.equal(pressed(), 'done');
    assert.equal(document.querySelector('#act-project .ipk-value').textContent, 'Cats');   // the project of the address is named on the filter
    open('/activity#running');
    await settle();
    assert.equal(pressed(), 'running');
    assert.equal(window.location.search, '?status=running');
  });
});

test('without #activity-root the page draws nothing', () => {
  document.body.innerHTML = '';
  assert.doesNotThrow(() => initActivity());
});

const ev = (id) => ({ ...EVENT, id, status: 'done' });
const page = (ids, total) => ({ items: ids.map(ev), total });

/** An API whose queue and history the test changes; `hold` makes a history read wait for `release()`. */
async function withLive(state, body) {
  const calls = [];
  const real = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  globalThis.setTimeout = (fn, ms, ...rest) => realTimeout(fn, ms === 3000 ? 30 : ms, ...rest);
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('/api/activity/history')) {
      const offset = Number(new URL(u, 'http://x').searchParams.get('offset'));
      const answer = state.history(offset);
      if (state.hold && offset > 0) await new Promise((r) => { state.release = r; });
      return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
    }
    const answer = u.startsWith('/api/queue') ? { items: state.queue } : projectsAnswer(u);
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; globalThis.setTimeout = realTimeout; document.body.innerHTML = ''; window.history.replaceState(null, '', '/activity'); }
}
const ids = () => [...document.querySelectorAll('.act-row')].map((r) => r.dataset.job);

test('a refresh while a job progresses keeps the focus, the rows and the loaded pages, and announces only starts and ends', async () => {
  const state = { queue: [{ ...RUNNING }], history: (o) => (o ? page(['e3', 'e4'], 4) : page(['e1', 'e2'], 4)) };
  await withLive(state, async () => {
    open('/activity');
    await settle();
    document.querySelector('[data-act="more"]').click();
    await settle();
    assert.deepEqual(ids(), ['r', 'e1', 'e2', 'e3', 'e4']);
    const row = document.querySelector('.act-row');
    const button = row.querySelector('.act-actions button');
    button.focus();
    const status = document.querySelector('[role="status"]');
    assert.ok(!document.querySelector('.act-panel').hasAttribute('aria-live'));
    state.queue = [{ ...RUNNING, done: 3 }];
    await until(() => /75%/.test(row.textContent), { message: 'the poll draws the new progress' });
    assert.equal(document.activeElement, button);
    assert.equal(document.querySelector('.act-row'), row);
    assert.match(row.textContent, /75%/);
    assert.deepEqual(ids(), ['r', 'e1', 'e2', 'e3', 'e4']);
    assert.equal(status.textContent, '');
    state.queue = [];
    state.history = (o) => (o ? page(['e3', 'e4'], 5) : page(['new', 'e1', 'e2'], 5));
    await until(() => ids()[0] === 'new', { message: 'the poll draws the new history' });
    assert.deepEqual(ids(), ['new', 'e1', 'e2', 'e3', 'e4']);
    assert.match(status.textContent, /no longer running/);
  });
});

test('a stale history answer is dropped when another chip was chosen meanwhile', async () => {
  const state = { queue: [], hold: true, history: (o) => (o ? page(['old1'], 99) : page(['e1'], 99)) };
  await withLive(state, async () => {
    open('/activity?status=done');
    await settle();
    document.querySelector('[data-act="more"]').click();   // page 2 waits for the server
    await settle();
    const late = state.release;
    state.hold = false;
    state.history = () => page(['f1'], 1);
    document.querySelector('.act-chip[data-status="failed"]').click();
    await settle();
    late();
    await settle();
    assert.deepEqual(ids(), ['f1']);
  });
});

test('the page and the top bar share one read of the queue: every request is one snapshot, none is the page\'s own', async () => {
  const state = { queue: [{ ...RUNNING }], history: () => page(['e1'], 1) };
  await withLive(state, async (calls) => {
    let snapshots = 0;
    document.addEventListener('queue:rows', () => { snapshots += 1; });
    open('/activity');
    const queueReads = () => calls.filter((u) => u.startsWith('/api/queue')).length;
    await until(() => queueReads() >= 3, { message: 'the queue is read again and again while the page is open' });
    topBar.stop();
    await settle();
    const reads = queueReads();
    assert.ok(reads >= 3, 'the queue is read again and again while the page is open');
    assert.equal(reads, snapshots, 'a second loop would read more than the top bar reports');
    assert.equal(document.querySelectorAll('.act-row').length > 0, true);
  });
});

test.after(() => { if (topBar) topBar.stop(); });

test('#1958: Cancel waiting shows only where two or more jobs wait, counts the ones of the chosen project and is off for the finished chips', async () => {
  setMessages({ 'activity.cancel_waiting': 'Cancel waiting ({n})' }, 'en');
  const waiting = (id, project, position) => ({ ...RUNNING, id, project_id: project, project_name: project === 1 ? 'Cats' : 'Dogs', status: 'queued', position, done: 0, total: 0 });
  await withApi([RUNNING, waiting('w1', 1, 1), waiting('w2', 1, 2), waiting('w3', 2, 3)], async () => {
    open('/activity');
    await settle();
    const bulk = () => document.querySelector('[data-act="cancel-waiting"]');
    assert.equal(bulk().hidden, false);
    assert.equal(bulk().textContent, 'Cancel waiting (3)');   // the running one is not counted
    open('/activity?project=2');
    await settle();
    assert.equal(bulk().hidden, true);   // one waiting job of the project: its own button is enough
    open('/activity?status=done');
    await settle();
    assert.equal(bulk().hidden, true);
  });
});

test('#1987: the language switch draws the names of the lines and the drawer that is open again', async () => {
  await withApi([{ ...RUNNING, project_name: '' }], async () => {
    open('/activity');
    await settle();
    setMessages({ 'activity.col_status': 'Status', 'activity.type_map': 'Map', 'job.kind.training': 'Training', 'activity.chip_all': 'All', 'activity.chip_running': 'Running' }, 'en');
    document.querySelector('.act-row[data-job="r"] button.act-name').click();
    assert.equal(document.querySelector('.act-drawer h2').textContent, 'Training');
    setMessages({ 'activity.col_status': 'Situação', 'activity.type_map': 'Mapa', 'job.kind.training': 'Treinamento', 'activity.chip_all': 'Todos', 'activity.chip_running': 'Rodando' }, 'pt-BR');
    document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
    assert.deepEqual([...document.querySelectorAll('.act-row .act-name')].map((n) => n.textContent), ['Treinamento', 'Mapa']);
    assert.equal(document.querySelector('.act-chip[data-status="all"]').textContent, 'Todos');
    assert.equal(document.querySelector('.act-drawer h2').textContent, 'Treinamento');
    assert.equal(document.querySelector('.act-drawer dt').textContent, 'Situação');
    setMessages({}, 'en');
    document.querySelector('.act-drawer').close();
  });
});

test('the Pause button of a running line pauses it and the menu of a waiting one moves it up, each through the server (#4626)', async () => {
  setMessages({ 'tr.pause': 'Pause', 'activity.move_up': 'Move up', 'activity.move_down': 'Move down', 'activity.details_log': 'Details and log', 'queue.cancel': 'Cancel' }, 'en');
  const waiting = (id, position) => ({ id, project_id: 1, project_name: 'Cats', kind: 'preannotate', status: 'queued', device: 'cpu', position });
  const state = { queue: [{ ...RUNNING }, waiting('w1', 1), waiting('w2', 2)], history: () => page([], 0) };
  await withLive(state, async (calls) => {
    open('/activity');
    await settle();
    const choose = async (jobId, label) => {
      document.querySelector(`.act-row[data-job="${jobId}"] .act-actions .menu-wrap button`).click();
      [...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent.startsWith(label)).click();
      await settle();
    };
    const pause = document.querySelector('.act-row[data-job="r"] .act-buttons > button');
    assert.equal(pause.textContent, 'Pause', 'the main action of a running training is a button, as in the CL');
    pause.click();
    await settle();
    await choose('w2', 'Move up');
    assert.ok(calls.some((c) => c === '/api/jobs/r/pause'), 'pause asked');
    assert.ok(calls.some((c) => c === '/api/queue/w2/move'), 'move asked');
  });
});

test('#4067: Clear finished processes sits in the head on All, Done and Failed, clears and reads the list again; the label Project is over the select', async () => {
  setMessages({ 'activity.clear': 'Clear finished processes', 'activity.cleared_one': '{n} finished process cleared.', 'activity.cleared_other': '{n} finished processes cleared.', 'activity.f_project': 'Project', 'activity.f_project_all': 'All projects', 'activity.chip_all': 'All', 'activity.chip_running': 'Running and waiting', 'common.loading': 'Loading' }, 'en');
  await withApi([RUNNING], async (calls) => {
    if (topBar) topBar.stop();
    window.history.replaceState(null, '', '/activity?project=2');
    document.body.innerHTML = '<button id="queue-toggle"></button><div id="toasts"></div><div class="page-head"><div><h1>Activity</h1></div></div><div id="activity-root"></div>';
    topBar = initQueue();
    initActivity();
    await settle();
    const clear = document.querySelector('.page-head [data-act="clear-finished"]');
    assert.equal(clear.textContent, 'Clear finished processes');
    assert.equal(clear.hidden, false);
    assert.equal(clear.disabled, false, 'the list has a finished process');
    assert.equal(document.querySelector('.act-pick-label').textContent, 'Project');
    clear.click();
    await until(() => calls.includes('/api/activity/history?project=2'), { message: 'the DELETE of the finished processes of project 2' });
    document.querySelector('.act-chip[data-status="running"]').click();
    assert.equal(clear.hidden, true, 'nothing finished on Running and waiting');
  });
});
