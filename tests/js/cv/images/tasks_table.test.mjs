import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { everyText, taskMeta, tasksTable } = await import('../../../../src/activelabel/web/static/js/cv/images/tasks_table.js');

const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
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

const rowOf = (table, id = 't1') => table.querySelector(`tr[data-key="${id}"]`);

test('tasksTable: a row has the name, the numbers and the progress; the name filters, the toggle unfolds the jobs', () => {
  const { env, calls } = envOf();
  const table = tasksTable([task()], env);
  assert.ok(table.querySelector('table.dt.tasks-table'));
  const row = rowOf(table);
  assert.equal(row.querySelectorAll('td')[1].textContent.replace(/ \(.*\)$/, ''), '10');
  assert.equal(row.querySelectorAll('td')[2].textContent, '2');
  assert.match(row.querySelector('.task-progress-text').textContent, /4\/10/);
  assert.equal(table.querySelector('tr.dt-sub'), null, 'folded: no rows under the row');
  row.querySelector('.task-title').click();
  row.querySelector('.task-toggle').click();
  assert.deepEqual(calls, [['select', 't1', null], ['redraw']]);
  assert.equal(env.view.focusAfter, 'tr[data-key="t1"] .task-toggle');
  assert.ok(env.expanded.has('t1'));
});

test('tasksTable: a task CVAT no longer has wears a "Deleted in CVAT" badge, one whose project is gone too', () => {
  const { env } = envOf();
  const badge = (cvat) => rowOf(tasksTable([task({ cvat })], env)).querySelector('.state-removed');
  assert.equal(badge('removed_remote').firstChild.textContent, en['tasks.removed_badge']);
  assert.equal(badge('removed_remote').getAttribute('tabindex'), '0', '#3856: the keyboard reaches the reason');
  assert.equal(badge('removed_remote').title, en['tasks.cvat_removed_remote']);
  assert.equal(badge('remote_gone').title, en['tasks.cvat_remote_gone']);
  assert.equal(badge('ready'), null);
  assert.equal(badge(undefined), null);
});

test('tasksTable: the menu of the row has the tools, Rename and Delete, and they call the step', () => {
  const { env, calls } = envOf({ openItems: () => [{ label: 'Open in X', onclick: () => calls.push(['tool']) }] });
  const table = tasksTable([task()], env);
  document.body.appendChild(table);
  table.querySelector('.task-menu').click();
  const items = [...document.querySelectorAll('.menu [role="menuitem"]')];
  assert.deepEqual(items.map((x) => x.textContent), ['Open in X', en['tasks.rename'], en['tasks.delete']]);
  items[1].click();
  assert.equal(env.view.renaming, 't1', 'rename asks the step to draw the form');
  table.querySelector('.task-menu').click();
  [...document.querySelectorAll('.menu [role="menuitem"]')][2].click();
  assert.deepEqual(calls, [['redraw'], ['remove', 't1']]);
  table.remove();
});

test('tasksTable: an unfolded task shows its jobs under the row, and a job row filters by the job', () => {
  const { env, calls } = envOf({ filter: () => ({ task: 't1', job: 2 }) });
  env.expanded.add('t1');
  const table = tasksTable([task()], env);
  const rows = [...table.querySelectorAll('tr.dt-sub .job-row')];
  assert.deepEqual(rows.map((r) => r.getAttribute('aria-pressed')), ['false', 'true']);
  assert.ok(rowOf(table).classList.contains('is-chosen'), 'the task filtered by the gallery is marked');
  assert.equal(table.querySelectorAll('tr.dt-sub').length, 2);
  rows[0].click();
  assert.deepEqual(calls, [['select', 't1', 1]]);
});

test('tasksTable: the heads sort the rows and keep the sort in the shared state', () => {
  const { env, calls } = envOf();
  const table = tasksTable([task({ id: 'a', name: 'A', active: 3 }), task({ id: 'b', name: 'B', active: 9 })], env);
  table.querySelector('[data-sort="images"]').click();
  assert.deepEqual(env.view.sort, { key: 'images', dir: 'descending' });
  assert.deepEqual(calls, [['redraw']]);
  env.view.sort = { key: 'images', dir: 'descending' };
  const sorted = tasksTable([task({ id: 'a', name: 'A', active: 3 }), task({ id: 'b', name: 'B', active: 9 })], env);
  assert.deepEqual([...sorted.querySelectorAll('tbody tr')].map((r) => r.dataset.key), ['b', 'a']);
  assert.equal(sorted.querySelector('th[aria-sort]').getAttribute('aria-sort'), 'descending');
});

test('tasksTable: while renaming the row shows the form, keeps the text typed and has no menu', () => {
  const { env } = envOf();
  env.view.renaming = 't1';
  env.view.renameDraft = 'Draft';
  const table = tasksTable([task({ jobs: [job(1, 1, 10)] })], env);
  const input = table.querySelector('input');
  assert.equal(input.value, 'Draft');
  assert.equal(table.querySelector('.task-menu'), null);
  assert.equal(table.querySelector('tr.dt-sub'), null, 'one job: no rows');
  assert.equal(env.view.focusAfter, '#task-t1-name');
  input.value = 'Other';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(env.view.renameDraft, 'Other');
});

test('tasksTable: renaming with no name says so under the field, and a save in progress is busy and locked', async () => {
  const { env } = envOf();
  env.view.renaming = 't1';
  const table = tasksTable([task({ jobs: [job(1, 1, 10)] })], env);
  const form = table.querySelector('form.task-rename');
  const input = form.querySelector('input');
  input.value = '   ';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  const error = form.querySelector('.field-error');
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, en['error.task_name_empty']);
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(input.getAttribute('aria-describedby'), error.id);   // #2759
  input.value = 'x';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(error.hidden, true);
  let release;
  globalThis.fetch = () => new Promise((resolve) => { release = () => resolve({ ok: true, status: 200, text: async () => '{}' }); });
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(input.disabled, true);
  assert.equal(form.querySelector('button[type=submit]').getAttribute('aria-busy'), 'true');
  release();
  await settle();
  delete globalThis.fetch;
});

test('#3022: a name another task has stays in the form with its message; a task deleted elsewhere closes it', async () => {
  const answers = [[409, { detail: "A task named 'Cats' already exists.", code: 'task_name_taken', params: { name: 'Cats' } }], [404, { detail: 'gone', code: 'task_not_found' }]];
  for (const [status, body] of answers) {
    const { env, calls } = envOf({ changed: async () => { calls.push(['changed']); return true; } });
    env.view.renaming = 't1';
    const table = tasksTable([task({ jobs: [job(1, 1, 10)] })], env);
    const form = table.querySelector('form.task-rename');
    form.querySelector('input').value = 'Cats';
    globalThis.fetch = async () => ({ ok: false, status, text: async () => JSON.stringify(body) });
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    const error = form.querySelector('.field-error');
    if (status === 409) {
      assert.equal(error.hidden, false);
      assert.equal(error.textContent, en['error.task_name_taken'].replace('{name}', 'Cats'));
      assert.equal(form.querySelector('input').disabled, false, 'the person can type another name');
      assert.deepEqual(calls, []);
    } else {
      assert.deepEqual(calls, [['changed']], 'a deleted task makes the step read its tasks again');
    }
  }
  delete globalThis.fetch;
});

test('tasksTable: a task being deleted is dimmed and its menu says Deleting', () => {
  const { env } = envOf();
  env.view.busy = new Set(['t1']);
  const table = tasksTable([task()], env);
  assert.ok(rowOf(table).classList.contains('is-busy'));
  assert.equal(rowOf(table).querySelector('.task-menu'), null);
  assert.equal(rowOf(table).querySelector('[role=status]').textContent, en['tasks.deleting']);
});

test('tasksTable: a task with one job shows its CVAT state on the row; the Video column is there only with a video', () => {
  const { env } = envOf();
  const one = task({ jobs: [job(1, 1, 10)], remote: { jobs: [{ n: 1, state: 'in progress', assignee: 'ana' }] } });
  const table = tasksTable([one], env);
  const badge = rowOf(table).querySelector('.job-state');
  assert.ok(badge && badge.classList.contains('state-in_progress'));
  assert.match(badge.title, /ana/);
  assert.match(badge.textContent, /^CVAT: /, 'the badge says whose state it is: the task state is the progress next to it (#3521)');
  assert.equal(rowOf(tasksTable([task({ remote: { jobs: [{ n: 1, state: 'new' }] } })], env)).querySelector('.job-state'), null, 'several jobs: the job rows say it');
  const video = tasksTable([task({ source: { video: true, step: 30 } })], env);
  assert.ok([...video.querySelectorAll('th')].some((th) => th.textContent === en['tasks.col_video']));
  assert.ok(![...table.querySelectorAll('th')].some((th) => th.textContent === en['tasks.col_video']));
});

test('tasksTable: the last edit made in the annotator of the application shows its date', () => {
  const { env } = envOf();
  const table = tasksTable([task({ last_session: { tool: 'annotator', at: '2026-01-02T03:04:05+00:00', status: 'saved' } })], env);
  assert.match(rowOf(table).querySelector('.dt-date').title, /annotator/);
});

test('tasksTable: a task cut off midway and the excluded images say so on the row', () => {
  const { env } = envOf();
  const table = tasksTable([task({ incomplete: true, images: 12 })], env);
  assert.ok(table.querySelector('.task-incomplete'));
  assert.equal(rowOf(table).querySelectorAll('td')[1].textContent.replace(/ \(.*\)$/, ''), '10 / 12');
});

test('#3464: a task whose every image left reads as one fact, with no jobs or progress of nothing', () => {
  const { env } = envOf();
  const gone = task({ images: 5, active: 0, annotated: 0 });
  const cells = [...rowOf(tasksTable([gone], env)).querySelectorAll('td')].map((td) => td.textContent);
  assert.equal(cells[1].replace(/ \(.*\)$/, ''), '05 excluded');   // the 0, and under it "5 excluded"
  assert.equal(cells[2], '—');
  assert.equal(cells[3], '—');
});

test('#1420: with canAnnotate, a task row and each job row have "Annotate here" opening that queue', () => {
  const { env } = envOf({ canAnnotate: () => true });
  env.expanded.add(4);
  const t1 = task({ id: 4 });
  const table = tasksTable([t1], env);
  assert.equal(rowOf(table, '4').querySelector('.annotate-here').getAttribute('href'), '/projects/3/annotate?task=4&from=images%2Ftasks');
  assert.deepEqual([...table.querySelectorAll('.job-li .annotate-here')].map((a) => a.getAttribute('href')), ['/projects/3/annotate?task=4&job=1&from=images%2Ftasks', '/projects/3/annotate?task=4&job=2&from=images%2Ftasks']);
  const off = tasksTable([t1], envOf().env);
  assert.equal(off.querySelector('.annotate-here'), null, 'a project type the annotator does not label has no button');
});

test('a job row says how many of its images are excluded, and who works on it in CVAT as text, not as a tooltip (#413, #1701)', () => {
  const { env } = envOf();
  env.expanded.add('t1');
  const jobs = [job(1, 1, 5, { active: 3, remote: { state: 'new', stage: 'annotation', assignee: 'ana' } }), job(2, 6, 10)];
  const table = tasksTable([task({ jobs })], env);
  const [first, second] = [...table.querySelectorAll('.job-li')];
  assert.equal(first.querySelector('.job-excluded').textContent, en['tasks.job_excluded_other'].replace('{n}', '2'));
  assert.equal(second.querySelector('.job-excluded'), null, 'a job with every image active says nothing');
  assert.equal(first.querySelector('.job-who').textContent, `${en['tasks.job_stage.annotation']} · ${en['tasks.job_assignee'].replace('{name}', 'ana')}`);
  assert.equal(second.querySelector('.job-who'), null);
  assert.equal(first.querySelector('.job-who').title, first.querySelector('.job-who').textContent, 'a narrow row cuts the text: the tooltip has all of it');
});

test('the open icon of a job opens its own menu: the step is asked for the items of that task and that job (#1701)', () => {
  const asked = [];
  const { env } = envOf({ openItems: (task, n) => { asked.push([task.id, n]); return [{ label: n ? `Job ${n}` : 'Task' }]; } });
  env.expanded.add('t1');
  const table = tasksTable([task()], env);
  document.body.appendChild(table);
  const buttons = [...table.querySelectorAll('.job-li .menu-wrap button')];
  assert.deepEqual(buttons.map((b) => b.getAttribute('aria-label')), [1, 2].map((n) => en['tasks.open_menu_job'].replace('{n}', n).replace('{name}', 'Task 1')));
  buttons[1].click();
  assert.deepEqual(asked.at(-1), ['t1', 2]);
  assert.equal(document.querySelector('.menu [role="menuitem"]').textContent, 'Job 2');
  buttons[1].click();
  table.querySelector('.task-menu').click();
  assert.deepEqual(asked.at(-1), ['t1', null], 'the row menu of the task asks for the items of the task alone');
  table.remove();
});

test('#2201: the name of a task is marked as the person\'s, the tooltip around it is the interface', () => {
  const { env } = envOf();
  const row = rowOf(tasksTable([task()], env));
  const mark = row.querySelector('.task-title [translate="no"]');
  assert.equal(mark?.textContent, task().name);
  assert.equal(row.querySelector('.task-title').hasAttribute('translate'), false);
});

test('#2270: the jobs are rows with the columns of the table, in the same format as their task, and every name starts at the same place', () => {
  const { env } = envOf({ canAnnotate: () => true });
  env.expanded.add('t2');
  const table = tasksTable([task({ id: 't1', jobs: [job(1, 1, 10)] }), task({ id: 't2', name: 'Task 2' })], env);
  const heads = table.querySelectorAll('thead th').length;
  const subs = [...table.querySelectorAll('tr.dt-sub')];
  assert.equal(subs.length, 2);
  for (const sub of subs) assert.equal(sub.querySelectorAll('td').length, heads, 'a job row has a cell under every head');
  const progress = (tr) => tr.querySelector('[data-col="progress"] .task-progress-text').textContent;
  assert.equal(progress(subs[0]), en['tasks.progress'].replace('{done}', '0').replace('{total}', '5'));
  assert.equal(progress(rowOf(table, 't2')), en['tasks.progress'].replace('{done}', '4').replace('{total}', '10'));
  assert.ok(subs[0].querySelector('[data-col="annotate"] .annotate-here'));
  assert.ok(subs[0].querySelector('[data-col="menu"] .menu-wrap'));
  assert.ok(rowOf(table, 't1').querySelector('.task-toggle-spacer'), 'a task without jobs keeps the room of the arrow');
  assert.equal(rowOf(table, 't1').querySelector('.task-toggle'), null);
});

test('#2636: with no task that unfolds, the names start at the edge, with no room for an arrow', () => {
  const { env } = envOf({});
  const table = tasksTable([task({ id: 't1', jobs: [job(1, 1, 10)] })], env);
  assert.equal(table.querySelector('.task-toggle-spacer'), null);
  assert.equal(table.querySelector('.task-toggle'), null);
});

test('#3273: the progress says how many images wait for review, and a project save is the last edit', () => {
  const { env } = envOf({ canAnnotate: () => true });
  const table = tasksTable([task({ id: 't1', name: 'Task 1', annotated: 1, active: 12, waiting: 10, last_session: { tool: 'project', at: '2026-12-23T08:02:00+00:00', status: 'saved' } })], env);
  const row = rowOf(table, 't1');
  assert.equal(row.querySelector('[data-col="progress"] .task-progress-text').textContent, `${en['tasks.progress'].replace('{done}', '1').replace('{total}', '12')} · ${en['tasks.progress_waiting'].replace('{n}', '10')}`);
  assert.notEqual(row.querySelector('[data-col="edited"]').textContent.trim(), '—');
});

test('#4160: in both Tasks tables the bar spans the progress column and the numbers sit under it, also on a phone', () => {
  const css = readFileSync(new URL('../../../../src/activelabel/web/static/css/tasks.css', import.meta.url), 'utf8');
  assert.ok(css.includes('.tasks-table .task-progress { display: block; min-width: 9rem; white-space: normal; }'));
  assert.ok(css.includes('.tasks-table .task-progress .progress { display: block; width: 100%; }'));
  assert.ok(css.includes('.tasks-table .task-progress .task-progress-text { display: block; min-width: 0;'));
  const phone = css.slice(css.indexOf('@media (max-width: 767px)'));
  assert.doesNotMatch(phone.slice(0, phone.indexOf('\n}')), /\.task-progress-text \{ display: none/);
});
