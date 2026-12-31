import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, Event: window.Event, KeyboardEvent: window.KeyboardEvent, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { scopeControl, rememberedAddress, SCOPE_KEY } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_scope.js');

setMessages({ 'annotator.scope_all': 'All images', 'tasks.filter_all_jobs': 'All jobs', 'tasks.job_name': 'Job {n}', 'tasks.job_option': 'Job {n} · {range}', 'tasks.filter_task': 'Task', 'tasks.filter_job': 'Job', 'tasks.meta_images_one': '{n} image', 'tasks.meta_images_other': '{n} images', 'annotator.job_prev': 'Previous job', 'annotator.job_next': 'Next job', 'annotator.job_of': 'Job {n} of {total}', 'annotator.job_done': 'Completed' }, 'en');
const TASKS = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, name: `Field ${i + 1}`, images: 4, job_count: i === 1 ? 3 : 1 }));
const scopeName = (s) => (s.round != null ? `Round ${s.round}` : s.task == null ? 'All images' : `Task ${s.task}`);

/** A server of 120 tasks (task 2 has three jobs) that records what is asked. */
function serve() {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    const u = new URL(url, 'http://localhost');
    let body;
    if (u.pathname.endsWith('/images')) body = { items: [], total: 480 };
    else if (/\/tasks\/\d+\/jobs$/.test(u.pathname)) body = { jobs: [1, 2, 3].map((n) => ({ n, first: n, last: n, active: 1, annotated: 0 })), total: 3 };
    else {
      const ids = u.searchParams.get('ids');
      const q = u.searchParams.get('q') || '';
      const found = TASKS.filter((x) => (ids ? ids.split(',').includes(String(x.id)) : x.name.includes(q)));
      const offset = Number(u.searchParams.get('offset') || 0);
      body = { tasks: found.slice(offset, offset + 50), total: found.length };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return asked;
}

/** The control on the page, with the queues it asked for. */
function make(scope) {
  const picked = [];
  const control = scopeControl({ projectId: 5, scope, scopeName, onScope: (s) => picked.push(s) });
  document.body.replaceChildren(control.node);
  return { control, picked, node: control.node };
}
const value = (node, id) => node.querySelector(`#${id} .ipk-value`).textContent;

test('every image: the task picker says so, no job picker, and nothing is read until it opens', () => {
  const asked = serve();
  const { node } = make({ task: null, job: null });
  assert.equal(value(node, 'annot-task'), 'All images');
  assert.equal(node.querySelector('#annot-job').hidden, true);
  assert.deepEqual(asked, []);
});

test('a task of the address shows its number first, then its name read by id, and its job picker when it has jobs', async () => {
  const asked = serve();
  const { node } = make({ task: 2, job: null });
  assert.equal(value(node, 'annot-task'), 'Task 2');
  await settle();
  assert.ok(asked[0].startsWith('/api/projects/5/tasks?ids=2&'));
  assert.equal(value(node, 'annot-task'), 'Field 2');
  assert.equal(node.querySelector('#annot-job').hidden, false, 'three jobs');
});

test('opening the task picker reads one page; picking a task asks for its queue, all its jobs', async () => {
  const asked = serve();
  const { node, picked } = make({ task: null, job: null });
  node.querySelector('#annot-task-btn').click();
  await settle();
  const tasks = asked.filter((u) => u.includes('/tasks?'));
  assert.equal(tasks.length, 1);
  assert.equal(new URL(tasks[0], 'http://localhost').searchParams.get('limit'), '50');
  assert.equal(node.querySelectorAll('#annot-task .ipk-option').length, 51, 'All images and a page of tasks');
  [...node.querySelectorAll('#annot-task .ipk-option')][3].click();
  assert.deepEqual(picked, [{ task: 3, job: null }]);
});

test('picking a job keeps the task; setScope shows the new queue without reading a known task again', async () => {
  const asked = serve();
  const { control, node, picked } = make({ task: 2, job: null });
  await settle();
  node.querySelector('#annot-job-btn').click();
  await settle();
  [...node.querySelectorAll('#annot-job .ipk-option')].find((o) => o.textContent.includes('Job 3')).click();
  assert.deepEqual(picked, [{ task: 2, job: 3 }]);
  const reads = asked.length;
  control.setScope({ task: 2, job: 3 });
  assert.equal(value(node, 'annot-job'), 'Job 3');
  assert.equal(value(node, 'annot-task'), 'Field 2');
  assert.equal(asked.length, reads);
});

test('a round shows as the value of the task picker, and a task that is gone keeps its number', async () => {
  const asked = serve();
  const { control, node } = make({ task: null, job: null, round: 4 });
  assert.equal(value(node, 'annot-task'), 'Round 4');
  assert.equal(node.querySelector('#annot-job').hidden, true);
  control.setScope({ task: 999, job: null });
  await settle();
  assert.ok(asked.some((u) => u.includes('ids=999')));
  assert.equal(value(node, 'annot-task'), 'Task 999');
});

test('#3423: "All images" shows the count of the whole project like each task, read once with the first page', async () => {
  const asked = serve();
  const { node } = make({ task: null, job: null });
  node.querySelector('#annot-task-btn').click();
  await settle();
  const first = node.querySelector('#annot-task-list .ipk-option');
  assert.equal(first.querySelector('.ipk-name').textContent, 'All images');
  assert.equal(first.querySelector('.ipk-meta').textContent, '480 images');
  assert.equal(asked.filter((u) => u.includes('/images?')).length, 1);
  assert.equal(new URL(asked.find((u) => u.includes('/images?')), 'http://localhost').searchParams.get('limit'), '1');
});

test('#4093 in a job of three: the arrows move by one job, each off at its end, "Job k of m" between them, Completed once all is annotated', async () => {
  serve();
  const { control, node, picked } = make({ task: 2, job: 1 });
  await settle();
  const [prev, next] = node.querySelectorAll('.annot-job-step');
  assert.equal(node.querySelector('.annot-job-steps').hidden, false);
  assert.equal(node.querySelector('.annot-job-where').textContent, 'Job 1 of 3');
  assert.equal(prev.disabled, true);
  assert.equal(next.disabled, false);
  assert.equal(next.getAttribute('aria-label'), 'Next job');
  next.click();
  assert.deepEqual(picked.at(-1), { task: 2, job: 2 });
  assert.equal(typeof control.nextJob(), 'function');
  control.setScope({ task: 2, job: 3 });
  assert.equal(next.disabled, true);
  assert.equal(control.nextJob(), null);   // the last job offers no next one
  control.setDone(true);
  assert.equal(node.querySelector('.annot-job-where').textContent, 'Completed');
  control.setScope({ task: 2, job: null });
  assert.equal(node.querySelector('.annot-job-steps').hidden, true);   // the whole task: no arrows
});

test('#4093 a task of one job has no arrows', async () => {
  serve();
  const { node } = make({ task: 3, job: 1 });
  await settle();
  assert.equal(node.querySelector('.annot-job-steps').hidden, true);
});

test('#4093 the task and job chosen are remembered per project and open again on an address with no queue', () => {
  serve();
  localStorage.clear();
  const { control } = make({ task: 2, job: 2 });
  assert.equal(rememberedAddress(5, 'http://localhost/projects/5/annotate'), '/projects/5/annotate?task=2&job=2');
  assert.equal(rememberedAddress(6, 'http://localhost/projects/6/annotate'), '/projects/6/annotate');   // another project keeps its own
  assert.equal(rememberedAddress(5, 'http://localhost/projects/5/annotate?task=7'), '/projects/5/annotate?task=7');   // the address wins
  control.setScope({ task: 4, job: 1, round: 3 });   // a round is opened from its own screen, not remembered
  assert.equal(rememberedAddress(5, 'http://localhost/projects/5/annotate?filter=done'), '/projects/5/annotate?filter=done&task=2&job=2');
  control.setScope({ task: null, job: null });
  assert.equal(rememberedAddress(5, 'http://localhost/projects/5/annotate'), '/projects/5/annotate');
  localStorage.setItem(SCOPE_KEY(5), '{broken');
  assert.equal(rememberedAddress(5, 'http://localhost/projects/5/annotate'), '/projects/5/annotate');
  localStorage.clear();
});

test('#4093 Completed holds when the name of the task comes after the progress, and goes with another job', async () => {
  serve();
  const { control, node } = make({ task: 2, job: 1 });
  control.setDone(true);
  await settle();   // the task is read now: the same job, still completed
  control.setScope({ task: 2, job: 1 });
  assert.equal(node.querySelector('.annot-job-where').textContent, 'Completed');
  control.setScope({ task: 2, job: 2 });
  assert.equal(node.querySelector('.annot-job-where').textContent, 'Job 2 of 3');
});
