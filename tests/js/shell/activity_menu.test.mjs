import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { MAX_RECENT, MAX_RUNNING, menuBody, projectLabel, recentRow, runningRow } = await import('../../../src/activelabel/web/static/js/shell/activity_menu.js');

setMessages({
  'job.kind.training': 'Training', 'queue.running': 'Running', 'queue.waiting': 'Waiting', 'queue.position': 'Waiting · #{n}', 'queue.cancel': 'Cancel',
  'queue.section_running': 'In progress', 'queue.section_recent': 'Recently finished', 'queue.nothing': 'Nothing in progress.', 'queue.see_all': 'See all activity →',
  'queue.failed': 'Could not read the queue.', 'activity.type_map': 'Similarity map', 'activity.status_done': 'Done', 'activity.status_failed': 'Failed',
  'job.kind.analyze': 'Analyze images', 'activity.type_curation': 'Curation', 'job.kind.project_export': 'Export project', 'activity.project_deleted': 'Deleted project', 'activity.project_in_trash': '{name} (in the Trash)', 'activity.project_deleted_named': '{name} (deleted)',
  'activity.time_left': '{time} left', 'tr.est_min': '{m} min',
}, 'en');

const job = (id, over = {}) => ({ id, project_id: 1, project_name: 'Cats', kind: 'training', status: 'running', done: 1, total: 4, position: null, cancel: `/jobs/${id}/cancel`, ...over });

test('a running job: what, under it the project and the time left, a bar with the percentage and a cancel button', () => {
  const seen = [];
  const row = runningRow(job('a', { eta_seconds: 300 }), (r) => seen.push(r.id));
  assert.equal(row.querySelector('.act-menu-title').textContent, 'Training');
  assert.equal(row.querySelector('.act-menu-sub').textContent, 'Cats · 5 min left');   // #4067: the project under the name, as in the CL
  assert.ok(row.querySelector('[role="progressbar"]'));
  assert.equal(row.querySelector('.act-menu-pct').textContent, '25%');
  row.querySelector('[data-act="cancel"]').click();
  assert.deepEqual(seen, ['a']);
});

test('a waiting job says its place and has no bar; a job that cannot be cancelled has no button', () => {
  const row = runningRow(job('b', { status: 'queued', position: 2, cancel: null }), () => {});
  assert.equal(row.querySelector('[role="progressbar"]'), null);
  assert.equal(row.querySelector('.act-menu-sub').textContent, 'Cats · Waiting · #2');
  assert.equal(row.querySelector('[data-act="cancel"]'), null);
});

test('a finished event: its name, status for screen readers, and under it the project, how long it took and how long ago (#4067)', () => {
  const row = recentRow({ type: 'map', status: 'failed', when: new Date(Date.now() - 2 * 3600 * 1000).toISOString(), duration: 125, project_id: 1, project_name: 'Cats' });
  assert.equal(row.querySelector('.act-menu-title').textContent, 'Similarity map');
  assert.equal(row.querySelector('.act-status.st-failed .sr-only').textContent, 'Failed');
  assert.match(row.querySelector('.act-menu-sub').textContent, /^Cats · 2m 05s · .+/);
  const unknown = recentRow({ type: 'map', status: 'done', when: new Date().toISOString(), duration: null, project_id: 0 });
  assert.ok(!unknown.querySelector('.act-menu-sub').textContent.startsWith(' · '), 'no project and no duration leave no empty parts');
});

test('#1693: a finished job has its own name, as on the Activity page, and a deleted project says so', () => {
  const when = new Date().toISOString();
  const analyze = recentRow({ type: 'curation', kind: 'analyze', status: 'done', when, project_id: 1, project_name: 'Cats' });
  assert.equal(analyze.querySelector('.act-menu-title').textContent, 'Analyze images');
  assert.match(analyze.querySelector('.act-menu-sub').textContent, /^Cats · /);
  const gone = recentRow({ type: 'export', kind: 'project_export', status: 'done', when, project_id: 3, project_name: '', project_deleted: true });
  assert.equal(gone.querySelector('.act-menu-title').textContent, 'Export project');
  assert.match(gone.querySelector('.act-menu-sub').textContent, /^Deleted project · /);
  assert.equal(projectLabel({ project_id: 3, project_name: 'Cats', project_deleted: true }), 'Cats (deleted)');
  assert.equal(projectLabel({ project_id: 3, project_name: 'Cats', project_deleted: true, project_trashed: true }), 'Cats (in the Trash)', '#4430');
  assert.equal(projectLabel({ project_id: 0 }), '');
  assert.equal(projectLabel({ project_id: 2, project_name: 'Dogs' }), 'Dogs');
});

test('the body lists at most 5 running and 3 finished, then the link to the Activity page', () => {
  const rows = Array.from({ length: 7 }, (_, i) => job(`r${i}`));
  const recent = Array.from({ length: 5 }, () => ({ type: 'map', status: 'done', when: new Date().toISOString() }));
  const body = menuBody({ rows, recent, failed: false, onCancel: () => {} });
  const box = document.createElement('div');
  box.append(...body);
  assert.equal(box.querySelectorAll('section:first-child li').length, MAX_RUNNING);
  assert.equal(box.querySelectorAll('section:nth-child(2) li').length, MAX_RECENT);
  assert.equal(box.querySelector('a.act-menu-foot').getAttribute('href'), '/activity?status=running');
});

test('nothing running says so and keeps the link; an unreadable queue says that instead', () => {
  const empty = document.createElement('div');
  empty.append(...menuBody({ rows: [], recent: [], failed: false, onCancel: () => {} }));
  assert.match(empty.textContent, /Nothing in progress\..*See all activity/);
  assert.equal(empty.querySelector('a.act-menu-foot').getAttribute('href'), '/activity');
  const failed = document.createElement('div');
  failed.append(...menuBody({ rows: [], recent: [], failed: true, onCancel: () => {} }));
  assert.match(failed.textContent, /Could not read the queue/);
  assert.equal(failed.querySelector('a.act-menu-foot').getAttribute('href'), '/activity');
});

test('#3330: a line of the popover leads to the place that made it, and a failure to its log', () => {
  const when = new Date().toISOString();
  const done = recentRow({ id: 'j1', type: 'map', kind: 'training', status: 'done', when, project_id: 4, project_name: 'Cats' });
  assert.equal(done.querySelector('a.act-menu-title').getAttribute('href'), '/projects/4#training');
  const failed = recentRow({ id: 'j 2', type: 'map', kind: 'training', status: 'failed', when, project_id: 4, project_name: 'Cats' });
  assert.equal(failed.querySelector('a.act-menu-title').getAttribute('href'), '/activity?job=j%202');
  const none = recentRow({ id: 'j3', type: 'other', status: 'done', when });
  assert.equal(none.querySelector('a'), null, 'a line with no place stays text');
  const running = runningRow(job('a'), () => {});
  assert.ok(running.querySelector('.act-menu-title'));
});
