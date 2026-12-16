import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { changeTask, drawnInTask, gridScope, keepInTask, taskParam, taskPicker } = await import('../../../../src/activelabel/web/static/js/cv/map/map_task.js');

setMessages({
  'maptask.label': 'Task', 'maptask.all': 'All tasks',
  'maptask.dropped_one': '{n} image outside the task left the selection.', 'maptask.dropped_other': '{n} images outside the task left the selection.',
}, 'en');

/** Answers each request with the body `answer(url)` gives, and keeps the urls asked. */
function serve(answer) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(String(url)); return { ok: true, status: 200, text: async () => JSON.stringify(answer(String(url))) }; };
  return { asked, restore: () => { globalThis.fetch = real; } };
}

test('the requests of the map and the grid name the task only when one is chosen', () => {
  assert.equal(taskParam(null, '?'), '');
  assert.equal(taskParam(3, '&'), '&task=3');
  assert.deepEqual(gridScope('cluster:1', null), { group: 1, drawn: null });
  assert.deepEqual(gridScope('group:g2', 4), { group: null, drawn: 'g2', task: 4 });
});

test('a drawn group counts only the images of the task on the map', () => {
  const drawn = [{ id: 'g', name: 'G', color_index: 0, size: 3, status: 'ok', ids: ['a', 'b', 'c'] }];
  assert.equal(drawnInTask(drawn, null, ['a']), drawn);
  assert.equal(drawnInTask(drawn, 2, ['a', 'c', 'z'])[0].size, 2);
  assert.equal(drawnInTask(drawn, 2, [])[0].size, 0);
});

test('the selection keeps the images of the new task and counts the others', () => {
  assert.deepEqual(keepInTask(new Set(['a', 'b', 'c']), new Set(['b', 'x'])), { kept: ['b'], dropped: 2 });
  assert.deepEqual(keepInTask(new Set(['a']), null), { kept: ['a'], dropped: 0 });
});

test('changing the task reads its images, then the map and the grid, and keeps the selection inside it', async () => {
  const server = serve(() => ({ ids: ['b', 'x'] }));
  const order = [];
  const grid = { selected: new Set(['a', 'b']), setSelected: (ids) => order.push(['selected', ids]) };
  try {
    const env = { projectId: 1, grid, setTask: (k) => order.push(['task', k]), reload: async () => { order.push(['reload']); }, onKept: (n) => order.push(['kept', n]) };
    const dropped = await changeTask(env, 5);
    assert.equal(dropped, 1);
    assert.ok(server.asked[0].includes('task=5') && server.asked[0].includes('ids_only=true'));
    assert.deepEqual(order, [['task', 5], ['reload'], ['kept', 1], ['selected', ['b']]]);
  } finally { server.restore(); }
});

test('the picker lists every task with its images and hides with a single task', async () => {
  let chosen = 'none';
  let tasks = [{ id: 1, name: 'Day', images: 4 }, { id: 2, name: 'Night', images: 1200 }];
  const server = serve(() => ({ tasks }));
  try {
    const picker = taskPicker({ projectId: 1, task: () => null, onChange: (k) => { chosen = k; } });
    await picker.load();
    const select = picker.node.querySelector('select');
    assert.equal(picker.node.hidden, false);
    assert.equal(picker.node.querySelector('label').textContent.startsWith('Task'), true);
    assert.deepEqual([...select.options].map((o) => o.textContent), ['All tasks', 'Day (4)', 'Night (1,200)']);
    select.value = '2';
    select.dispatchEvent(new window.Event('change'));
    assert.equal(chosen, 2);
    select.value = '';
    select.dispatchEvent(new window.Event('change'));
    assert.equal(chosen, null);
    assert.equal(picker.name(), '');
    tasks = [tasks[0]];
    await picker.load();
    assert.equal(picker.node.hidden, true);
  } finally { server.restore(); }
});
