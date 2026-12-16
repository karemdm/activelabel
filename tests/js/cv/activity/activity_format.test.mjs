import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const format = await import('../../../../src/activelabel/web/static/js/cv/activity/activity_format.js');

setMessages({ 'activity.type_map': 'Map', 'activity.project_deleted': '{id} (deleted)', 'activity.result_added': 'added' }, 'en');

test('a moment is said relative to now', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  assert.equal(format.relativeTime('2026-12-14T10:00:00Z', now), '2 hours ago');
  assert.equal(format.relativeTime('2026-12-12T12:00:00Z', now), '2 days ago');
  assert.equal(format.relativeTime('not a date', now), '');
});

test('the result is the error of a failure, the number of a run or version, or the numbers of a job', () => {
  assert.equal(format.resultText({ type: 'map', status: 'failed', error: 'Out of memory', result: {} }), 'Out of memory');
  assert.equal(format.resultText({ type: 'training', status: 'done', result: { number: 3 } }), '#3');
  assert.equal(format.resultText({ type: 'version', status: 'done', result: { version: 2 } }), 'v2');
  assert.equal(format.resultText({ type: 'import', status: 'done', result: { added: 120, note: 'x' } }), 'added 120');
  assert.equal(format.resultText({ type: 'map', status: 'done', result: {} }), '');
});

test('a deleted project has no link and says so', () => {
  const link = format.projectCell({ project_id: 4, project_name: 'Cats', project_deleted: false });
  assert.equal(link.tagName, 'A');
  assert.equal(link.getAttribute('href'), '/projects/4');
  const gone = format.projectCell({ project_id: 4, project_name: '', project_deleted: true });
  assert.equal(gone.tagName, 'SPAN');
  assert.equal(gone.textContent, '#4 (deleted)');
  assert.equal(format.projectCell({ project_id: 0 }), '—');
  assert.equal(format.eventName({ type: 'map' }), 'Map');
});

test('the status is a dot and a word', () => {
  const mark = format.statusDot('failed', 'Failed');
  assert.equal(mark.className, 'act-status st-failed');
  assert.equal(mark.textContent, 'Failed');
});
