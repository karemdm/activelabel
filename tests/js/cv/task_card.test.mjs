import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { everyText, taskMeta, taskCard } = await import('../../../src/activelabel/web/static/js/cv/task_card.js');

const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const job = (n, first, last, extra = {}) => ({ n, first, last, images: last - first + 1, active: last - first + 1, annotated: 0, ...extra });
const task = (extra = {}) => ({ id: 't1', name: 'Task 1', images: 10, active: 10, annotated: 4, jobs: [job(1, 1, 5), job(2, 6, 10)], ...extra });

/** A card environment that records what the card asks of the step. */
function envOf(over = {}) {
  const calls = [];
  const env = {
    projectId: 3, view: { renaming: null, renameDraft: null, focusAfter: null }, expanded: new Set(), filter: () => ({ task: null, job: null }),
    openItems: (...a) => calls.push(['open', ...a]), select: (...a) => calls.push(['select', ...a]), redraw: () => calls.push(['redraw']),
    reload: async () => calls.push(['reload']), remove: (x) => calls.push(['remove', x.id]), changed: async () => false, ...over,
  };
  return { env, calls };
}

test('everyText: the frame step of a video as seconds or frames, nothing for images', () => {
  assert.equal(everyText(null), null);
  assert.equal(everyText({ step: 25, fps: 25 }), en['video.meta_every_seconds'].replace('{s}', '1'));
  assert.equal(everyText({ every_seconds: 2 }), en['video.meta_every_seconds'].replace('{s}', '2'));
  assert.match(everyText({ step: 30 }), /30/);
});

test('taskMeta: images, excluded, video step, images per job and jobs, joined with a middle dot', () => {
  assert.equal(taskMeta(task()), '10 images · 2 jobs');
  const text = taskMeta(task({ images: 12, job_size: 5, source: { video: true, step: 25, fps: 25 } }));
  assert.equal(text.split(' · ').length, 5);
  assert.match(text, /^10 images · 2 excluded/);
});

test('taskCard: the name filters by the task, the jobs unfold, and the actions call the step', () => {
  const { env, calls } = envOf();
  const card = taskCard(task(), env);
  assert.equal(card.id, 'task-t1');
  assert.equal(card.querySelector('.task-meta').textContent, '10 images · 2 jobs');
  assert.equal(card.querySelector('.task-jobs').hidden, true);
  card.querySelector('.task-title').click();
  card.querySelector('#task-t1-rename').click();
  card.querySelector('.icon-btn.danger').click();
  card.querySelector('.task-toggle').click();
  assert.deepEqual(calls, [['select', 't1', null], ['redraw'], ['remove', 't1'], ['redraw']]);
  assert.equal(env.view.renaming, 't1', 'rename asks the step to draw the form');
  assert.equal(env.view.focusAfter, '#task-t1 .task-toggle');
  assert.ok(env.expanded.has('t1'));
});

test('taskCard: a job row filters by the job and marks the one chosen', () => {
  const { env, calls } = envOf({ filter: () => ({ task: 't1', job: 2 }) });
  env.expanded.add('t1');
  const card = taskCard(task(), env);
  const rows = [...card.querySelectorAll('.job-row')];
  assert.deepEqual(rows.map((r) => r.getAttribute('aria-pressed')), ['false', 'true']);
  assert.equal(card.querySelector('.task-jobs').hidden, false);
  rows[0].click();
  assert.deepEqual(calls, [['select', 't1', 1]]);
});

test('taskCard: while renaming it shows the form, keeps the text typed and has no action buttons', () => {
  const { env } = envOf();
  env.view.renaming = 't1';
  env.view.renameDraft = 'Draft';
  const card = taskCard(task({ jobs: [job(1, 1, 10)] }), env);
  const input = card.querySelector('input');
  assert.equal(input.value, 'Draft');
  assert.equal(card.querySelector('.task-actions'), null);
  assert.equal(card.querySelector('.task-jobs'), null, 'one job: no list');
  assert.equal(env.view.focusAfter, '#task-t1-name');
  input.value = 'Other';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(env.view.renameDraft, 'Other');
});
