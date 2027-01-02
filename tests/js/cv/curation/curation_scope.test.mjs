import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { scopeBar, taskQuery, withTask } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_scope.js');

setMessages({ 'tasks.filter_task': 'Task', 'tasks.filter_all_tasks': 'All tasks' }, 'en');

test('#2422: the task scope joins an address with ? or &, and is nothing for the whole project', () => {
  assert.equal(taskQuery(3), 'task=3');
  assert.equal(taskQuery(null), '');
  assert.equal(withTask('/projects/1/curation', 3), '/projects/1/curation?task=3');
  assert.equal(withTask('/projects/1/curation/suggested?count=1', 3), '/projects/1/curation/suggested?count=1&task=3');
  assert.equal(withTask('/projects/1/curation', null), '/projects/1/curation');
});

test('#2422: the bar is hidden with one task, shown with several, and shown when a task is chosen', async () => {
  const real = globalThis.fetch;
  let total = 1;
  globalThis.fetch = async (url) => {
    const tasks = String(url).includes('ids=') ? [{ id: 2, name: 'Second' }] : [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ tasks, total, count: total }) };
  };
  try {
    const bar = scopeBar({ projectId: 1, onChange: () => {} });
    await bar.load();
    assert.equal(bar.node.hidden, true);
    await bar.set(2);
    assert.equal(bar.node.hidden, false, 'a task chosen from the address always shows');
    await until(() => bar.node.textContent.includes('Second'), { message: 'the task name is read' });
    await bar.set(null);
    assert.equal(bar.node.hidden, true);
    total = 3;
    await bar.load();
    assert.equal(bar.node.hidden, false);
  } finally {
    globalThis.fetch = real;
  }
});

test('#4577: a task the project does not have goes back to every task', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ tasks: [], total: 1, count: 1 }) });
  const changes = [];
  try {
    const bar = scopeBar({ projectId: 1, onChange: (task) => changes.push(task) });
    await bar.load();
    await bar.set(99);
    assert.deepEqual(changes, [null], 'the scope goes back to every task');
    assert.equal(bar.name(), '', 'no "#99" is left in the line');
    assert.equal(bar.node.hidden, true);
  } finally {
    globalThis.fetch = real;
  }
});
