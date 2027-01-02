import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { durationText, fromEvent, fromQueue, jobRow, otherEntries, patchRow, stateBadge } = await import('../../../src/activelabel/web/static/js/pages/activity_rows.js');

setMessages({
  'job.kind.training': 'Training', 'activity.type_map': 'Map', 'activity.status_failed': 'Failed', 'activity.status_done': 'Done',
  'queue.running': 'Running', 'queue.position': 'Waiting · #{n}', 'activity.actions': 'Actions for {what}',
  'activity.time_left': '{time} left', 'tr.est_min': '{m} min', 'activity.col_duration': 'Duration',
}, 'en');
const none = () => [];
const noop = () => {};

test('a running job shows its name as the one control that opens its details, the project, the status and the progress', () => {
  const line = fromQueue({ id: 'r', kind: 'training', status: 'running', position: null, done: 1, total: 4, project_id: 3, project_name: 'Cats', started: '2026-12-01T10:00:00Z' });
  let opened = 0;
  const row = jobRow(line, none, () => { opened += 1; });
  assert.equal(row.querySelector('button.act-name').textContent, 'Training');
  row.querySelector('button.act-name').click();
  assert.equal(opened, 1);
  assert.equal(row.querySelector('.act-actions').children.length, 0, 'no menu and no second button when the menu is empty');
  assert.equal(row.querySelector('.act-project').textContent, 'Cats');
  assert.match(row.querySelector('.act-state').textContent, /Running.*25%/);
  assert.ok(row.querySelector('.act-when').textContent.length > 0);
});

test('a waiting job says its place; a failed event never shows its raw kind and keeps the error as a title', () => {
  const waiting = jobRow(fromQueue({ id: 'w', kind: 'training', status: 'queued', position: 2, done: 0, total: 0, project_id: 3, project_name: 'Cats' }), none, noop);
  assert.match(waiting.querySelector('.act-state').textContent, /Waiting · #2/);
  const failed = jobRow(fromEvent({ id: 'j', kind: 'curation_map', type: 'map', status: 'failed', when: '2026-12-01T10:00:00Z', project_id: 3, project_name: 'Cats', project_deleted: false, error: 'boom' }), none, noop);
  assert.equal(failed.querySelector('.act-name').textContent, 'Map');
  assert.ok(!failed.textContent.includes('curation_map'));
  assert.equal(failed.querySelector('.act-state [title]').getAttribute('title'), 'boom');
  assert.equal(failed.querySelector('.act-state .act-badge.st-failed').textContent, 'Failed');
});

test('#2963: a failure with a known code shows its sentence in the interface language as the title, not the raw English output', () => {
  setMessages({ 'error.process_stopped': 'The process stopped with code {code}.' }, 'en');
  const failed = jobRow(fromEvent({ id: 'p', kind: 'preannotate', type: 'prediction', status: 'failed', when: '2026-12-01T10:00:00Z', project_id: 3, project_name: 'Cats', project_deleted: false, error: 'The prediction process stopped with code 1.', error_code: 'process_stopped', error_params: { code: 1 } }), none, noop);
  assert.equal(failed.querySelector('.act-state [title]').getAttribute('title'), 'The process stopped with code 1.');
});

test('a line with one entry gets that entry as a button, one with several keeps the menu (#1635)', () => {
  const line = fromEvent({ id: 'k', kind: 'curation_map', type: 'map', status: 'done', when: '2026-12-01T10:00:00Z', project_id: 3, project_name: 'Cats', project_deleted: false });
  let shown = 0;
  const one = jobRow(line, () => [{ label: 'Cancel', onclick: () => { shown += 1; } }], noop);
  assert.equal(one.querySelector('.menu-wrap'), null);
  one.querySelector('.act-actions button').click();
  assert.equal(shown, 1);
  const many = jobRow(line, () => [{ label: 'A', onclick: () => {} }, { label: 'B', onclick: () => {} }], noop);
  assert.ok(many.querySelector('.act-actions .menu-wrap'));
});

test('the duration is written as in the list of runs, or a dash when unknown', () => {
  assert.equal(durationText({ duration: 125 }), '2m 05s');
  assert.equal(durationText({ duration: null }), '—');
});

test('#1958: queued runs of one project are told apart by their number and version, and so is a finished run', () => {
  setMessages({ 'job.kind.training': 'Training', 'activity.type_training': 'Training' }, 'en');
  const a = fromQueue({ id: 'a', kind: 'training', status: 'queued', position: 1, done: 0, total: 0, project_id: 3, project_name: 'Cats', number: 101, version: 2 });
  const b = fromQueue({ id: 'b', kind: 'training', status: 'queued', position: 2, done: 0, total: 0, project_id: 3, project_name: 'Cats', number: 102, version: 2 });
  assert.deepEqual([a.name, b.name], ['Training #101 · v2', 'Training #102 · v2']);
  assert.notEqual(jobRow(a, none).dataset.sig, jobRow(b, none).dataset.sig);
  const done = fromEvent({ id: 'e', kind: 'training', type: 'training', status: 'done', when: '2026-12-01T10:00:00Z', project_id: 3, project_name: 'Cats', project_deleted: false, result: { number: 97 } });
  assert.equal(done.name, 'Training #97');
});

test('a job that ends loses its Cancel button, and a running job keeps its button (focus) while its bar moves', () => {
  const running = fromQueue({ id: 'r', kind: 'training', status: 'running', position: null, done: 1, total: 4, project_id: 3, project_name: 'Cats' });
  const cancel = (line) => () => (line.status === 'running' ? [{ label: 'Cancel', onclick: noop }] : []);
  const row = jobRow(running, cancel(running), noop);
  const button = row.querySelector('.act-actions button');
  assert.ok(button, 'running: Cancel');
  const half = { ...running, done: 2 };
  patchRow(row, half, cancel(half));
  assert.equal(row.querySelector('.act-actions button'), button, 'the bar moved: the same button stays');
  const ended = { ...running, status: 'done' };
  patchRow(row, ended, cancel(ended));
  assert.equal(row.querySelector('.act-actions').children.length, 0, 'done: no Cancel left');
});

test('#2528: a finished row shows what it gave and how long it took, the time to the second; a live row has neither', () => {
  const done = jobRow(fromEvent({ id: 'e', kind: 'project_export', type: 'export', status: 'done', when: '2026-12-01T10:00:05Z', duration: 65, project_id: 3, project_name: 'Cats', project_deleted: false, result: { images: 3, files: 9 } }), none, noop);
  assert.equal(done.querySelector('.act-duration').textContent, '1m 05s');
  assert.equal(done.querySelector('.act-when').textContent.split(':').length, 3, 'hours, minutes and seconds');
  assert.equal(done.querySelector('.act-result').getAttribute('title'), done.querySelector('.act-result').textContent);
  const failed = jobRow(fromEvent({ id: 'f', kind: 'curation_map', type: 'map', status: 'failed', when: '2026-12-01T10:00:00Z', duration: 3, project_id: 3, project_name: 'Cats', project_deleted: false, error: 'boom' }), none, noop);
  assert.equal(failed.querySelector('.act-result').textContent, 'boom');
  const live = jobRow(fromQueue({ id: 'r', kind: 'training', status: 'running', position: null, done: 1, total: 4, project_id: 3, project_name: 'Cats', started: '2026-12-01T10:00:00Z' }), none, noop);
  assert.equal(live.querySelector('.act-duration').textContent, '');
  assert.equal(live.querySelector('.act-result').textContent, '');
});

test('#4581: the name with the details under it, then the project, the status and the action, as the columns of the CL', () => {
  const done = fromEvent({ id: 'd', kind: 'curation_map', type: 'map', status: 'done', when: '2026-12-01T10:00:00Z', project_id: 3, project_name: 'Cats', project_deleted: false, duration: 125 });
  const row = jobRow(done, () => [{ label: 'Details and log', onclick: noop }], noop);
  assert.deepEqual([...row.children].map((c) => c.className), ['act-main', 'act-project', 'act-state', 'act-actions']);
  const details = [...row.querySelectorAll('.act-details > span')].map((c) => c.className);
  assert.deepEqual(details, ['act-result', 'act-duration', 'act-left', 'act-when']);
  assert.equal(row.querySelector(':scope > .act-project').textContent, 'Cats');
  assert.equal(row.querySelector('.act-duration').textContent, '2m 05s', 'every finished line says how long it took');
  assert.equal(row.querySelector('.act-bar').children.length, 0, 'no bar for a finished line');
});

test('#4581: the status is a badge with its icon and its word, a waiting job without an icon', () => {
  const done = stateBadge('done', 'Done');
  assert.equal(done.className, 'badge act-badge st-done');
  assert.ok(done.querySelector('.icon-check'), 'done: a check');
  assert.equal(done.textContent, 'Done');
  assert.ok(stateBadge('failed', 'Failed').querySelector('.icon-warning'));
  assert.ok(stateBadge('paused', 'Paused').querySelector('.icon-pause'));
  assert.equal(stateBadge('queued', 'Position 2').querySelector('.icon'), null, 'a waiting job has no clock');
});

test('#4067: a running line says "Running · 25%" in its status, has its bar under the details and the time left, and patches them', () => {
  setMessages({ 'job.kind.training': 'Training', 'queue.running': 'Running', 'activity.time_left': '{time} left', 'tr.est_min': '{m} min', 'tr.est_under_minute': 'under 1 min', 'activity.status_done': 'Done' }, 'en');
  const running = fromQueue({ id: 'r', kind: 'training', status: 'running', position: null, done: 1, total: 4, project_id: 3, project_name: 'Cats', eta_seconds: 300 });
  const row = jobRow(running, none, noop);
  assert.equal(row.querySelector('.act-state').textContent, 'Running · 25%');
  assert.ok(row.querySelector('.act-main .act-bar [role="progressbar"]'));
  assert.equal(row.querySelector('.act-left').textContent, '5 min left');
  assert.equal(row.querySelector('.act-duration').textContent, '', 'no duration while it runs');
  patchRow(row, { ...running, done: 3, eta_seconds: 60 }, none);
  assert.equal(row.querySelector('.act-state').textContent, 'Running · 75%');
  assert.equal(row.querySelector('.act-left').textContent, '1 min left');
  patchRow(row, { ...running, status: 'done', duration: 10 }, none);
  assert.equal(row.querySelector('.act-bar').children.length, 0, 'the bar goes once it ended');
  assert.equal(row.querySelector('.act-left').textContent, '');
});

test('#4626: every row shows its main action as a button; one more entry is a second button, more of them a menu beside it', () => {
  const line = fromQueue({ id: 'r', kind: 'training', status: 'running', position: null, done: 1, total: 4, project_id: 3, project_name: 'Cats' });
  let paused = 0;
  const pause = { label: 'Pause', onclick: () => { paused += 1; }, main: true };
  const two = jobRow(line, () => [{ label: 'Details and log', onclick: noop }, { separator: true }, pause], noop);
  assert.deepEqual([...two.querySelectorAll('.act-actions button')].map((b) => b.textContent), ['Pause', 'Details and log']);
  assert.equal(two.querySelector('.act-actions .menu-wrap'), null, 'a menu never holds a single entry');
  two.querySelector('.act-actions button').click();
  assert.equal(paused, 1);
  const many = jobRow(line, () => [{ label: 'Details and log', onclick: noop }, { separator: true }, pause, { separator: true }, { label: 'Cancel', onclick: noop }], noop);
  assert.equal(many.querySelector('.act-buttons > button').textContent, 'Pause');
  assert.ok(many.querySelector('.act-buttons > .menu-wrap'), 'the other entries in the menu beside it');
});

test('#4626: the entries beside the main one keep no separator at an end or twice in a row', () => {
  const main = { label: 'Pause', onclick: noop, main: true };
  const rest = otherEntries([{ label: 'A', onclick: noop }, { separator: true }, main, { separator: true }, { label: 'B', onclick: noop }]);
  assert.deepEqual(rest.map((e) => e.label || '|'), ['A', '|', 'B']);
  assert.deepEqual(otherEntries([main, { separator: true }, { label: 'B', onclick: noop }]).map((e) => e.label || '|'), ['B']);
  assert.deepEqual(otherEntries([{ label: 'A', onclick: noop }, { separator: true }, main]).map((e) => e.label || '|'), ['A']);
});
