import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, history: window.history, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;   // jsdom has no modal dialogs: the smallest stand-ins
proto.showModal ||= function showModal() { this.setAttribute('open', ''); };
proto.close = function close() { if (!this.hasAttribute('open')) return; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { menuItems, moveJob, openLine, pauseJob, progressText, resumeJob, showJobById, stepPosition } = await import('../../../src/activelabel/web/static/js/pages/activity_running.js');

setMessages({ 'activity.move_up': 'Move up', 'activity.move_down': 'Move down', 'queue.cancel': 'Cancel', 'queue.running': 'Running', 'activity.col_open': 'Open', 'activity.open_result': 'View in project', 'activity.details_log': 'Details and log', 'tr.pause': 'Pause', 'tr.resume': 'Resume' }, 'en');

const rows = [
  { id: 'a', status: 'running', position: null, device: 'cpu' },
  { id: 'b', status: 'queued', position: 1, device: 'cpu' },
  { id: 'c', status: 'queued', position: 2, device: 'cpu' },
  { id: 'd', status: 'queued', position: 1, device: 'gpu' },
];

test('a waiting job moves inside its own lane and not past its ends', () => {
  assert.equal(stepPosition(rows[1], 1, rows), 2);
  assert.equal(stepPosition(rows[1], -1, rows), null);
  assert.equal(stepPosition(rows[2], 1, rows), null);
  assert.equal(stepPosition(rows[3], 1, rows), null);
  assert.equal(stepPosition(rows[0], 1, rows), null);
});

test('the rows of the queue keep the lane of each job, running first', async () => {
  const { rowsFromQueue } = await import('../../../src/activelabel/web/static/js/shell/queue_indicator.js');
  const got = rowsFromQueue({ items: [
    { id: 'w', project_id: 1, project_name: 'Cats', kind: 'preannotate', status: 'queued', device: 'gpu', position: 1 },
    { id: 'r', project_id: 1, project_name: 'Cats', kind: 'training', status: 'running', device: 'cpu' },
    { id: 'l', project_id: 1, project_name: 'Cats', kind: 'fiftyone', status: 'running', device: 'cpu' },
  ] });
  assert.deepEqual(got.map((r) => [r.id, r.device]), [['r', 'cpu'], ['l', 'cpu'], ['w', 'gpu']]);
});

test('#3955: the menu holds only what the name does not do; one entry is a button, none leaves no actions', () => {
  const act = { move: () => {}, cancel: () => {} };
  const labels = (row, all = []) => menuItems(row, act, all).map((i) => i.label).filter(Boolean);
  assert.deepEqual(labels({ status: 'done' }), [], 'the name opens the details: nothing left for a menu');
  assert.deepEqual(labels({ status: 'done', kind: 'training', project_id: 1, number: 2 }), ['Details and log'], 'the name goes to the project');
  assert.deepEqual(labels({ status: 'failed', kind: 'training', project_id: 1, number: 2 }), ['View in project'], 'the name opens the log');
  assert.ok(menuItems({ status: 'done', kind: 'training', project_id: 1 }, act, []).every((i) => !i.menu), 'never forced into a menu');
  assert.deepEqual(menuItems(rows[1], act, rows).filter((i) => i.label).map((i) => [i.label, !!i.disabled]), [['Move up', true], ['Move down', false], ['Cancel', false]]);
  assert.deepEqual(labels(rows[0], rows), ['Cancel']);
});

test('progressText gives the steps and the percentage of a running job', () => {
  assert.equal(progressText({ done: 12, total: 40 }), '12 / 40 (30%)');
  assert.equal(progressText({ done: 0, total: 0 }), 'Running');
});

test('the drawer of a line with a screen links to it, and one without says nothing of it', async () => {
  const { showDetails } = await import('../../../src/activelabel/web/static/js/pages/activity_running.js');
  showDetails({ id: 'j1', kind: 'training', status: 'done', when: '2026-12-01T10:00:00Z', project_id: 3, project_name: 'Cats', project_deleted: false, name: 'Training', result: {} });
  assert.equal(document.querySelector('.act-drawer a[data-act="open-result"]').getAttribute('href'), '/projects/3#training');
  document.querySelector('.act-drawer').close();
  showDetails({ id: 'j2', kind: 'training', status: 'done', when: '2026-12-01T10:00:00Z', project_id: 3, project_name: '', project_deleted: true, name: 'Training', result: {} });
  assert.equal(document.querySelector('.act-drawer a[data-act="open-result"]'), null);
  document.querySelector('.act-drawer').close();
});

test('#3329: a click on a line goes to its place; a failed or canceled one, or one with no place, opens the log', () => {
  const went = [];
  const go = (href) => went.push(href);
  openLine({ id: 'x', kind: 'training', status: 'done', project_id: 4 }, go);
  assert.equal(went.length, 1, 'a finished line goes to the screen that made it');
  assert.match(went[0], /^\/projects\/4#/);
  openLine({ id: 'y', kind: 'training', status: 'failed', project_id: 4, when: '2026-01-01T00:00:00Z' }, go);
  openLine({ id: 'z', kind: 'training', status: 'cancelled', project_id: 4, when: '2026-01-01T00:00:00Z' }, go);
  assert.equal(went.length, 1, 'a failure or a cancel does not leave the page');
  assert.ok(document.querySelector('dialog'), 'the drawer with the log opens');
});

test('#3435: a running training or pre-annotation can be paused; a paused one offers Resume first', async () => {
  const act = { move: () => {}, cancel: () => {}, pause: () => {}, resume: () => {} };
  const labels = (row) => menuItems(row, act, [row]).map((i) => i.label).filter(Boolean);
  assert.deepEqual(labels({ id: 'r', status: 'running', kind: 'training' }), ['Pause', 'Cancel']);
  assert.deepEqual(labels({ id: 'p', status: 'running', kind: 'preannotate' }), ['Pause', 'Cancel']);
  assert.deepEqual(labels({ id: 'x', status: 'running', kind: 'analyze' }), ['Cancel']);
  assert.deepEqual(labels({ id: 'q', status: 'queued', kind: 'training', position: 1 }).includes('Pause'), false);
  assert.deepEqual(labels({ status: 'cancelled', kind: 'analyze', params: { paused: true } }), ['Resume']);
  assert.deepEqual(labels({ status: 'cancelled', kind: 'analyze', params: {} }), []);
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push([init && init.method, String(url)]); return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  await pauseJob({ id: 'j 1' });
  await resumeJob({ kind: 'training', project_id: 3, result: { number: 7 } });
  await resumeJob({ kind: 'preannotate', project_id: 3, params: { number: 2 } });
  assert.deepEqual(calls.map(([m, u]) => [m, u.replace(/^.*\/api/, '')]), [
    ['POST', '/jobs/j%201/pause'], ['POST', '/projects/3/runs/7/resume'], ['POST', '/projects/3/preannotations/2/resume'],
  ]);
});

test('each entry of the menu of a line does what its label says', () => {
  const seen = [];
  const act = { move: (row, to) => seen.push(['move', row.id, to]), cancel: (row) => seen.push(['cancel', row.id]), pause: (row) => seen.push(['pause', row.id]), resume: (row) => seen.push(['resume', row.id]) };
  const running = { id: 'r', status: 'running', kind: 'training' };
  for (const entry of menuItems(running, act, [running]).filter((i) => i.label)) entry.onclick();
  const waiting = { id: 'b', status: 'queued', kind: 'analyze', position: 2, device: 'cpu' };
  const both = [{ id: 'a', status: 'queued', position: 1, device: 'cpu' }, waiting, { id: 'c', status: 'queued', position: 3, device: 'cpu' }];
  for (const entry of menuItems(waiting, act, both).filter((i) => i.label && !i.disabled)) entry.onclick();
  const paused = { id: 'p', status: 'cancelled', kind: 'analyze', params: { paused: true } };
  menuItems(paused, act, [paused]).find((i) => i.label === 'Resume').onclick();
  assert.deepEqual(seen, [
    ['pause', 'r'], ['cancel', 'r'],
    ['move', 'b', 1], ['move', 'b', 3], ['cancel', 'b'], ['resume', 'p'],
  ]);
  assert.ok(document.querySelector('.act-drawer'), 'Details and log opens the drawer');
  document.querySelector('.act-drawer').close();
});

test('moving a job asks the server for the place, and a refusal is only shown', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push([init.method, String(url).replace(/^.*\/api/, ''), init.body]); return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  await moveJob({ id: 'j 1' }, 3);
  assert.deepEqual(calls, [['POST', '/queue/j%201/move', JSON.stringify({ position: 3 })]]);
  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'no', code: 'x' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
  await assert.doesNotReject(moveJob({ id: 'j' }, 1));
});

test('an address that names a job opens its drawer; a job the server does not know opens nothing', async () => {
  document.querySelectorAll('.act-drawer').forEach((d) => d.remove());
  const job = { id: 'j9', kind: 'training', type: 'train', status: 'done', project_id: 3, started: '2026-12-01T10:00:00Z', finished: '2026-12-01T10:01:00Z', done: 5, total: 5 };
  globalThis.fetch = async () => new Response(JSON.stringify(job), { status: 200, headers: { 'Content-Type': 'application/json' } });
  await showJobById('j9', [{ id: 3, name: 'Cats' }]);
  const drawer = document.querySelector('.act-drawer');
  assert.ok(drawer && /Cats/.test(drawer.textContent));
  drawer.close();
  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'gone', code: 'x' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  await showJobById('nope', []);
  assert.equal(document.querySelector('.act-drawer'), null);
});

test('#4626: the main action of a line is Pause of a running training, Cancel of another live job, Resume of a paused one, else its only entry', () => {
  const act = { move: () => {}, cancel: () => {}, pause: () => {}, resume: () => {} };
  const main = (row, all = [row]) => menuItems(row, act, all).filter((i) => i.main).map((i) => i.label);
  assert.deepEqual(main({ id: 'r', status: 'running', kind: 'training', project_id: 1, position: null }), ['Pause']);
  assert.deepEqual(main({ id: 'm', status: 'running', kind: 'similarity', project_id: 1, position: null }), ['Cancel']);
  assert.deepEqual(main(rows[1], rows), ['Cancel']);
  assert.deepEqual(main({ status: 'cancelled', kind: 'training', project_id: 1, params: { paused: true }, result: { number: 2 } }), ['Resume']);
  assert.deepEqual(main({ status: 'done', kind: 'training', project_id: 1, number: 2 }), ['Details and log']);
});
