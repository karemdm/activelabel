import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { annotateHere, annotateTabBlock, reviewHere } = await import('../../../../src/activelabel/web/static/js/cv/annotations/annotate_tab.js');

window.HTMLDialogElement.prototype.showModal ||= function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close ||= function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
setMessages(JSON.parse(fs.readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const job = (n, first, last, annotated) => ({ n, first, last, images: last - first + 1, active: last - first + 1, annotated });
const TASKS = [
  { id: 1, name: 'Task 1', images: 10, active: 10, annotated: 4, job_count: 2, jobs: [job(1, 1, 5, 4), job(2, 6, 10, 0)] },
  { id: 2, name: 'Task 2', images: 3, active: 3, annotated: 3, job_count: 1, jobs: [job(1, 1, 3, 3)] },
  { id: 3, name: 'Empty', images: 0, active: 0, annotated: 0, job_count: 0, jobs: [] },
];
/** The requests the block made, in order. */
const calls = [];

/** What the server answers: the unsent count, a page of tasks (filtered like the server does) and the jobs of a task. */
function answer(url, unsent, tasks) {
  const [path, query = ''] = url.split('?');
  const params = new URLSearchParams(query);
  if (path.endsWith('/unsent')) return unsent;
  const jobs = path.match(/\/tasks\/(\d+)\/jobs$/);
  if (jobs) { const found = tasks.find((x) => x.id === Number(jobs[1])); return { jobs: found.jobs, total: found.jobs.length }; }
  let kept = tasks;
  if (params.get('ids')) kept = tasks.filter((x) => params.get('ids').split(',').includes(String(x.id)));
  if (params.get('progress') === 'missing') kept = kept.filter((x) => x.active && x.annotated < x.active);
  if (params.get('q')) kept = kept.filter((x) => x.name.toLowerCase().includes(params.get('q').toLowerCase()));
  const offset = Number(params.get('offset') || 0);
  const page = kept.slice(offset, params.get('limit') ? offset + Number(params.get('limit')) : undefined);
  return { tasks: page.map((x) => (params.get('jobs') === 'false' ? { ...x, jobs: undefined } : x)), total: kept.length, count: tasks.length };
}

/** Mounts the block with the API answering the tasks; `settle` waits for what a click reads. */
async function mount(project, unsent = { linked: false, count: 0 }, ways = {}, tasks = TASKS) {
  calls.length = 0;
  window.history.replaceState(null, '', '/');
  globalThis.fetch = async (url) => { calls.push(String(url)); return { ok: true, status: 200, text: async () => JSON.stringify(answer(String(url), unsent, tasks)) }; };
  const made = annotateTabBlock({ ctx: { project }, projectId: 7 }, ways);
  document.body.replaceChildren(made.node);
  await made.load();
  return made.node;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** Unfolds the jobs of a task. */
async function unfold(node, id) {
  node.querySelector(`tr[data-key="${id}"] .task-toggle`).click();
  await settle();
}

test('#1420: "Annotate here" of a task and of a job opens the annotator on that queue', () => {
  assert.equal(annotateHere(7, { id: 2, name: 'Task 2' }).getAttribute('href'), '/projects/7/annotate?task=2&from=annotations%2Fannotate');
  const jobLink = annotateHere(7, { id: 2, name: 'Task 2' }, 3);
  assert.equal(jobLink.getAttribute('href'), '/projects/7/annotate?task=2&job=3&from=annotations%2Fannotate');
  assert.match(jobLink.getAttribute('aria-label'), /job 3 of Task 2/);
  assert.ok(jobLink.classList.contains('small'));
});

test('#1420: the tab lists the tasks with the progress of confirmed labels, and the jobs of a task with several', async () => {
  const node = await mount({ task: 'classification', counts: { active: 13, preannotated: 5 } });
  assert.equal(node.querySelector('#annotate-open'), null, 'one Annotate per row, no second button for the whole project');
  const rows = [...node.querySelectorAll('tbody tr[data-key]')];
  assert.deepEqual(rows.map((r) => r.dataset.key), ['1', '2', '3']);
  assert.equal(rows[2].querySelector('.annotate-here'), null, 'a task without images has nothing to annotate');
  assert.doesNotMatch(rows[2].textContent, /0\/0/, 'no "0/0" for a task with no image to annotate (#3464)');
  assert.match(rows[0].textContent, /4\/10/);
  assert.equal(rows[0].querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '40');
  assert.equal(rows[0].querySelector('.annotate-here').getAttribute('href'), '/projects/7/annotate?task=1&from=annotations%2Fannotate');
  assert.equal(node.querySelectorAll('.annot-job').length, 0, 'the jobs are folded until asked for (#2296)');
  assert.equal(rows[1].querySelector('.task-toggle'), null, 'a task with one job has nothing to unfold');
  assert.ok(!calls.some((url) => url.includes('/jobs')), 'and not read yet');
  await unfold(node, 1);
  const jobs = [...node.querySelectorAll('.annot-job')];
  assert.equal(jobs.length, 2);
  assert.equal(node.querySelector('.task-toggle').getAttribute('aria-expanded'), 'true');
  assert.match(jobs[0].textContent, /4\/5/);
  assert.equal(jobs[1].querySelector('.annotate-here').getAttribute('href'), '/projects/7/annotate?task=1&job=2&from=annotations%2Fannotate');
});

test('#3541: with no task to unfold the names start at the edge of the header; with one, every name keeps the room of the arrow', async () => {
  const single = await mount({ task: 'classification', counts: { active: 3, preannotated: 0 } }, undefined, {}, [TASKS[1]]);
  assert.equal(single.querySelector('.task-toggle-spacer'), null);
  const mixed = await mount({ task: 'classification', counts: { active: 13, preannotated: 5 } });
  assert.equal(mixed.querySelectorAll('.task-toggle-spacer').length, 2, 'Task 2 and the empty one keep the room of the arrow Task 1 has');
});

test('#3958: the pointer to the review opens Pre-annotate; without that way it links to the review mode; none waiting, nothing', async () => {
  const opened = [];
  const lead = await mount({ task: 'detection', counts: { active: 13, preannotated: 1 } }, undefined, { preannotate: () => opened.push('preannotate') });
  const pointer = lead.querySelector('#annotate-review');
  assert.equal(pointer.tagName, 'BUTTON');
  pointer.click();
  assert.deepEqual(opened, ['preannotate']);
  let node = await mount({ task: 'detection', counts: { active: 13, preannotated: 1 } });
  assert.equal(node.querySelector('#annotate-review').getAttribute('href'), '/projects/7/annotate?mode=review&from=annotations%2Fannotate');
  assert.match(node.querySelector('#annotate-review').textContent, /1 image\)/);
  node = await mount({ task: 'detection', counts: { active: 13, preannotated: 0 } });
  assert.equal(node.querySelector('#annotate-review'), null);
});

test('#1420: another project type says what the screen labels', async () => {
  const node = await mount({ task: 'regression', counts: { active: 3 } });
  assert.equal(node.querySelector('#annotate-open'), null);
  assert.match(node.textContent, /classification, detection, polygon and keypoints/);
});

test('#1485: a CVAT project with unsent changes shows the count with a link to compare; otherwise no notice', async () => {
  const project = { task: 'classification', counts: { active: 13 } };
  let compared = 0;
  let node = await mount(project, { linked: true, count: 3 }, { compare: () => { compared += 1; } });
  const notice = node.querySelector('.annot-unsent-notice');
  assert.match(notice.textContent, /3 changed here, not sent to CVAT · Compare with CVAT/);
  notice.querySelector('a').click();
  assert.equal(compared, 1);
  node = await mount(project, { linked: false, count: 3 }, { compare: () => {} });
  assert.equal(node.querySelector('.annot-unsent-notice'), null, 'not linked to CVAT: nothing to compare');
  node = await mount(project, { linked: true, count: 0 }, { compare: () => {} });
  assert.equal(node.querySelector('.annot-unsent-notice'), null);
});

test('#1485: opening a job with unsent changes asks first to compare; without them it opens at once', async () => {
  const project = { task: 'classification', counts: { active: 13 } };
  let node = await mount(project, { linked: true, count: 2 }, { compare: () => {} });
  const link = node.querySelector('.annotate-here');
  const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  link.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  const dialog = document.querySelector('dialog');
  assert.match(dialog.textContent, /2 images changed here are not sent to CVAT yet/);
  assert.deepEqual([...dialog.querySelectorAll('.choices button')].map((b) => b.textContent), ['Compare with CVAT', 'Open anyway']);
  dialog.remove();
  node = await mount(project, { linked: true, count: 0 }, { compare: () => {} });
  const plain = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  node.querySelector('.annotate-here').addEventListener('click', (e) => e.preventDefault(), { once: true });
  node.querySelector('.annotate-here').dispatchEvent(plain);
  assert.equal(document.querySelector('dialog'), null);
});

test('#1807: a task or job with pre-annotations to review has its own Review link, to that queue; one without has none', async () => {
  assert.equal(reviewHere(7, { id: 2, name: 'Task 2' }, 0), null);
  const link = reviewHere(7, { id: 2, name: 'Task 2' }, 3, 1);
  assert.equal(link.getAttribute('href'), '/projects/7/annotate?task=2&job=1&mode=review&from=annotations%2Fannotate');
  assert.match(link.getAttribute('aria-label'), /Review the pre-annotations of 3 images of job 1 of task Task 2/);
  const before = JSON.stringify(TASKS);
  TASKS[0].waiting = 2;
  TASKS[0].jobs[1].waiting = 2;
  try {
    const node = await mount({ task: 'detection', counts: { active: 13, preannotated: 2 } });
    const rows = [...node.querySelectorAll('tbody tr[data-key]')];
    assert.equal(rows[0].querySelector('.review-here').getAttribute('href'), '/projects/7/annotate?task=1&mode=review&from=annotations%2Fannotate');
    assert.equal(rows[1].querySelector('.review-here'), null, 'nothing waits in task 2');
    await unfold(node, 1);
    const jobs = [...node.querySelectorAll('.annot-job')];
    assert.equal(jobs[0].querySelector('.review-here'), null);
    assert.equal(jobs[1].querySelector('.review-here').getAttribute('href'), '/projects/7/annotate?task=1&job=2&mode=review&from=annotations%2Fannotate');
  } finally {
    delete TASKS[0].waiting;
    delete TASKS[0].jobs[1].waiting;
    assert.equal(JSON.stringify(TASKS), before);
  }
});

test('#2296: the filter "left to annotate" and the search read the list again, and the address keeps them', async () => {
  const node = await mount({ task: 'detection', counts: { active: 13 } });
  assert.ok(calls.some((url) => url.includes('jobs=false') && url.includes('limit=20')), 'one page of tasks, without their jobs');
  const select = node.querySelector('#annot-progress');
  assert.deepEqual([...select.options].map((o) => o.value), ['', 'missing', 'done']);
  select.value = 'missing';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.deepEqual([...node.querySelectorAll('tbody tr[data-key]')].map((r) => r.dataset.key), ['1'], 'Task 2 is done and Empty has nothing left');
  assert.match(window.location.search, /aprogress=missing/);
  const search = node.querySelector('#annot-search');
  search.value = 'zzz';
  search.dispatchEvent(new window.Event('input'));
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.match(node.textContent, /No task matches the search or the filter/);
  assert.match(window.location.search, /aq=zzz/);
});

test('#2296: the list and the filter come back from the address, and a long list has a pager', async () => {
  window.history.replaceState(null, '', '/?aprogress=missing&apage=2');
  const many = Array.from({ length: 45 }, (_, i) => ({ id: i + 1, name: `Batch ${i + 1}`, images: 10, active: 10, annotated: 0, job_count: 1, jobs: [] }));
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(answer(String(url), { linked: false, count: 0 }, many)) });
  const made = annotateTabBlock({ ctx: { project: { task: 'detection', counts: {} } }, projectId: 7 });
  document.body.replaceChildren(made.node);
  await made.load();
  assert.equal(made.node.querySelector('#annot-progress').value, 'missing');
  assert.equal(made.node.querySelectorAll('tbody tr[data-key]').length, 20);
  assert.equal(made.node.querySelector('tbody tr[data-key]').dataset.key, '21', 'page 2');
  assert.ok(made.node.querySelector('#annot-pager'));
  assert.equal(made.node.querySelector('.annot-job'), null, 'every task folded');
});

test('#2296: "Continue" leads to the task or job opened last, else to the next with images left', async () => {
  localStorage.clear();
  const project = { task: 'detection', counts: {} };
  let node = await mount(project);
  const next = node.querySelector('#annotate-continue');
  assert.equal(next.getAttribute('href'), '/projects/7/annotate?task=1&job=1&from=annotations%2Fannotate', 'the first job with images left');
  assert.match(next.textContent, /Next to annotate: Task 1 · Job 1/);
  await unfold(node, 1);
  node.querySelector('.annot-job[data-sub="2"] .annotate-here').addEventListener('click', (e) => e.preventDefault(), { once: true });
  node.querySelector('.annot-job[data-sub="2"] .annotate-here').click();
  node = await mount(project);
  const again = node.querySelector('#annotate-continue');
  assert.equal(again.getAttribute('href'), '/projects/7/annotate?task=1&job=2&from=annotations%2Fannotate');
  assert.match(again.textContent, /Continue: Task 1 · Job 2/);
  localStorage.setItem('activelabel.annotate.last.7', JSON.stringify({ task: 99, job: null, name: 'Gone' }));
  node = await mount(project);
  assert.match(node.querySelector('#annotate-continue').textContent, /Next to annotate: Task 1/, 'the task opened last was deleted');
  node = await mount(project, undefined, undefined, [TASKS[1]]);
  assert.equal(node.querySelector('#annotate-continue'), null, 'everything is annotated: nothing to continue');
  localStorage.clear();
});

test('#3958: the row that "Continue" opens points to that button instead of a second link to the same place', async () => {
  localStorage.clear();
  const node = await mount({ task: 'detection', counts: {} });
  await unfold(node, 1);
  const href = node.querySelector('#annotate-continue').getAttribute('href');
  const same = [...node.querySelectorAll('a')].filter((a) => a.getAttribute('href') === href);
  assert.equal(same.length, 1, 'one control per place');
  const note = node.querySelector('.annot-job[data-sub="1"] .annotate-above');
  assert.equal(note.textContent, 'Use the button above');
  assert.equal(note.tagName, 'SPAN');
  assert.equal(node.querySelector('[aria-hidden="true"].annotate-here'), null, 'nothing hidden from a screen reader');
  assert.ok(node.querySelector('.annot-job[data-sub="2"] a.annotate-here'), 'the other job keeps its link');
  assert.ok(node.querySelector('tr[data-key="1"] a.annotate-here'), 'the whole task is another queue');
  localStorage.clear();
});

test('#2296: the language switch writes "Continue" again and keeps the unfolded jobs', async () => {
  localStorage.clear();
  const english = JSON.parse(fs.readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  const node = await mount({ task: 'detection', counts: {} });
  await unfold(node, 1);
  setMessages({ ...english, 'annot_tab.next': 'Próximo: {where}' }, 'pt');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.match(node.querySelector('#annotate-continue').textContent, /Próximo: Task 1 · Job 1/);
  assert.equal(node.querySelectorAll('.annot-job').length, 2);
  setMessages(english, 'en');
});

test('#4094: the jobs are rows of the table, under the columns of their task, with "Show images" and a check on a done job', async () => {
  const shown = [];
  const done = [{ ...TASKS[0], jobs: [job(1, 1, 5, 5), job(2, 6, 10, 0)] }, TASKS[1]];
  const node = await mount({ task: 'detection', counts: {} }, undefined, { showImages: (task, n) => shown.push([task, n]) }, done);
  assert.deepEqual([...node.querySelectorAll('thead th')].map((th) => th.dataset.col), ['name', 'images', 'jobs', 'progress', 'menu']);
  assert.equal(node.querySelector('tr[data-key="1"] td[data-col="jobs"]').textContent, '2');
  await unfold(node, 1);
  const rows = [...node.querySelectorAll('tr.annot-job')];
  assert.deepEqual(rows.map((r) => r.dataset.sub), ['1', '2']);
  assert.match(rows[0].querySelector('td[data-col="name"]').textContent, /Job 1/);
  assert.equal(rows[0].querySelector('td[data-col="images"]').textContent, '5');
  assert.match(rows[0].querySelector('.job-done').textContent, /Done/, 'every image annotated: a check and "Done"');
  assert.ok(rows[1].querySelector('[role="progressbar"]'), 'the other job keeps its bar');
  assert.equal(node.querySelector('.task-toggle').getAttribute('aria-controls'), 'annot-jobs-1');
  assert.ok(node.querySelector('#annot-jobs-1'), 'the arrow names a node that exists');
  rows[1].querySelector('[data-act="show-task"]').click();
  node.querySelector('tr[data-key="2"] [data-act="show-task"]').click();
  assert.deepEqual(shown, [[1, 2], [2, null]]);
});

test('#4094: without a way to the gallery there is no "Show images"', async () => {
  const node = await mount({ task: 'detection', counts: {} });
  assert.equal(node.querySelector('[data-act="show-task"]'), null);
});

test('#4094: in the Summary the block has a title, its own ids, Back to the Summary, and no second review link', async () => {
  const node = await mount({ task: 'detection', counts: { preannotated: 3 } }, { linked: true, count: 2 }, { place: 'summary', compare: () => {}, showImages: () => {} });
  assert.equal(node.querySelector('h4').textContent, 'Tasks');
  assert.ok(node.querySelector('#summary-annot-search') && node.querySelector('#summary-annot-progress'));
  assert.equal(node.querySelector('#annot-search'), null, 'no id the tab already uses');
  assert.match(node.querySelector('#summary-annotate-continue').getAttribute('href'), /from=annotations%2Fsummary/);
  assert.match(node.querySelector('tr[data-key="1"] a.annotate-here').getAttribute('href'), /from=annotations%2Fsummary/);
  assert.ok(node.querySelector('.annot-unsent-notice'), 'the CVAT notice is on top of the Summary too');
  assert.equal(node.querySelector('#annotate-review'), null, 'the Summary has its own review button');
});

test('#4094: in the Summary, Continue is the primary button unless pre-annotations wait for review (#336)', async () => {
  for (const [waiting, primary] of [[3, false], [0, true]]) {
    const node = await mount({ task: 'detection', counts: { preannotated: waiting } }, undefined, { place: 'summary', showImages: () => {} });
    assert.equal(node.querySelector('#summary-annotate-continue').classList.contains('primary'), primary);
  }
});

test('#4094: the Summary lists the tasks of a type the annotator does not label, without Annotate nor Continue', async () => {
  const node = await mount({ task: 'regression', counts: {} }, undefined, { place: 'summary', showImages: () => {} });
  assert.equal(node.querySelectorAll('tbody tr[data-key]').length, 3);
  assert.equal(node.querySelector('a.annotate-here'), null);
  assert.equal(node.querySelector('.annotate-continue'), null);
  assert.ok(node.querySelector('[data-act="show-task"]'));
});
