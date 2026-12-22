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
  { id: 1, name: 'Task 1', images: 10, active: 10, annotated: 4, jobs: [job(1, 1, 5, 4), job(2, 6, 10, 0)] },
  { id: 2, name: 'Task 2', images: 3, active: 3, annotated: 3, jobs: [job(1, 1, 3, 3)] },
  { id: 3, name: 'Empty', images: 0, active: 0, annotated: 0, jobs: [] },
];

/** Mounts the block with the API answering the tasks. */
async function mount(project, unsent = { linked: false, count: 0 }, ways = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(String(url).includes('/unsent') ? unsent : { tasks: TASKS }) });
  try {
    const made = annotateTabBlock({ ctx: { project }, projectId: 7 }, ways);
    document.body.replaceChildren(made.node);
    await made.load();
    return made.node;
  } finally { globalThis.fetch = real; }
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
  assert.equal(node.querySelector('#annotate-open').getAttribute('href'), '/projects/7/annotate?from=annotations%2Fannotate');
  assert.equal(node.querySelector('#annotate-open').textContent, 'Open the annotator');
  const rows = [...node.querySelectorAll('tbody tr[data-key]')];
  assert.deepEqual(rows.map((r) => r.dataset.key), ['1', '2'], 'a task without images is left out');
  assert.match(rows[0].textContent, /4\/10/);
  assert.equal(rows[0].querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '40');
  assert.equal(rows[0].querySelector('.annotate-here').getAttribute('href'), '/projects/7/annotate?task=1&from=annotations%2Fannotate');
  const jobs = [...node.querySelectorAll('.annot-job')];
  assert.equal(jobs.length, 2, 'only the task with two jobs unfolds them');
  assert.match(jobs[0].textContent, /4\/5/);
  assert.equal(jobs[1].querySelector('.annotate-here').getAttribute('href'), '/projects/7/annotate?task=1&job=2&from=annotations%2Fannotate');
});

test('#1420: the review link shows the images waiting, and goes to review mode; none, no link', async () => {
  let node = await mount({ task: 'detection', counts: { active: 13, preannotated: 1 } });
  assert.equal(node.querySelector('#annotate-review').getAttribute('href'), '/projects/7/annotate?mode=review&from=annotations%2Fannotate');
  assert.match(node.querySelector('#annotate-review').textContent, /1 image\)/);
  node = await mount({ task: 'detection', counts: { active: 13, preannotated: 0 } });
  assert.equal(node.querySelector('#annotate-review'), null);
});

test('#1420: another project type says what the screen labels, and no images keeps the primary from opening', async () => {
  let node = await mount({ task: 'regression', counts: { active: 3 } });
  assert.equal(node.querySelector('#annotate-open'), null);
  assert.match(node.textContent, /classification, detection, polygon and keypoints/);
  node = await mount({ task: 'classification', counts: { active: 0 } });
  assert.equal(node.querySelector('#annotate-open').getAttribute('aria-disabled'), 'true');
  assert.equal(node.querySelector('#annotate-open').getAttribute('href'), null);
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
    const jobs = [...node.querySelectorAll('.annot-job')];
    assert.equal(jobs[0].querySelector('.review-here'), null);
    assert.equal(jobs[1].querySelector('.review-here').getAttribute('href'), '/projects/7/annotate?task=1&job=2&mode=review&from=annotations%2Fannotate');
  } finally {
    delete TASKS[0].waiting;
    delete TASKS[0].jobs[1].waiting;
    assert.equal(JSON.stringify(TASKS), before);
  }
});
