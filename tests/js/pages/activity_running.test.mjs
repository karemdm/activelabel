import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, history: window.history, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { menuItems, progressText, stepPosition } = await import('../../../src/activelabel/web/static/js/pages/activity_running.js');

setMessages({ 'activity.details': 'See details', 'activity.move_up': 'Move up', 'activity.move_down': 'Move down', 'queue.cancel': 'Cancel', 'queue.running': 'Running' }, 'en');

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

test('the menu of a finished row only has the details; a waiting one can move and cancel', () => {
  const act = { move: () => {}, cancel: () => {} };
  assert.deepEqual(menuItems({ status: 'done' }, act, []).map((i) => i.label), ['See details']);
  const items = menuItems(rows[1], act, rows);
  assert.deepEqual(items.filter((i) => i.label).map((i) => [i.label, !!i.disabled]), [['Move up', true], ['Move down', false], ['See details', false], ['Cancel', false]]);
  assert.deepEqual(menuItems(rows[0], act, rows).map((i) => i.label), ['See details', 'Cancel']);
});

test('progressText gives the steps and the percentage of a running job', () => {
  assert.equal(progressText({ done: 12, total: 40 }), '12 / 40 (30%)');
  assert.equal(progressText({ done: 0, total: 0 }), 'Running');
});
