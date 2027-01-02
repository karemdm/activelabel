import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
// jsdom may not parse `dialog:modal` (toasts look for an open modal): such a selector then matches nothing
const query = window.document.querySelectorAll.bind(window.document);
window.document.querySelectorAll = (selector) => {
  try { return query(selector); } catch (err) { return []; }
};
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { createSync } = await import('../../../src/activelabel/web/static/js/integrations/sync.js');

setMessages({ 'annotate.tool.cvat': 'CVAT' }, 'en');

/** A page object with what the sync reads; `started` collects the jobs handed to jobStarted. */
function makePage(isActive = () => false) {
  const started = [];
  const ctx = { jobs: [], links: [], syncTool: {}, syncDismissed: new Set(), panels: {} };
  const page = {
    ctx, projectId: 5, started, isActive, isRemoteGone: () => false, isStale: () => false,
    jobError: () => '', jobStarted: async (job) => { started.push(job); }, syncJobTool: () => 'cvat',
    planIsEmpty: () => true, refreshProject: async () => true, diffView: () => null, openLightbox: () => {},
  };
  return { page, ctx, sync: createSync(page) };
}

/** Calls fn with the API answering `body`; returns the [url, init] pairs asked. */
async function withApi(body, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push([url, init]);
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return asked;
}

test('syncBlock is the sync section of the Annotations step', () => {
  const { sync } = makePage();
  const block = sync.syncBlock();
  assert.equal(block.node.id, 'annotate-sync');
  assert.equal(typeof block.draw, 'function');
  assert.equal(typeof block.reveal, 'function');
});

test('the review shows task, class and project renames in their direction, and names kept on both sides (#587)', () => {
  setMessages({
    'annotate.tool.cvat': 'CVAT', 'sync.push': 'To {tool}', 'sync.pull': 'From {tool}', 'sync.row_tasks_rename': 'Task names',
    'sync.row_classes_rename': 'Renamed classes', 'sync.row_project_rename': 'Project name', 'sync.rename_item': '{old} → {new}',
    'sync.rename_conflicts': 'Renamed on both sides:', 'sync.rename_conflict_item': 'here "{here}", in {tool} "{there}"',
  }, 'en');
  const { ctx, sync } = makePage();
  ctx.jobs = [{
    id: 'p1', kind: 'sync_plan', status: 'done', created: '2026-11-26T10:00:00',
    result: {
      plan_id: 'x1', tool: 'cvat', remote: { name: 'P' }, scope: { kind: 'project' }, direction: 'both',
      tasks_rename: [{ task: 1, remote_task: '7', old: 'day 1', new: 'Day one', direction: 'push' }, { task: 2, remote_task: '8', old: 'b', new: 'Birds', direction: 'pull' }],
      renamed_classes: [{ from: 'car', to: 'vehicle' }],
      project_rename: { old: 'Street', new: 'Streets', direction: 'push' },
      tasks_rename_conflicts: [{ task: 3, remote_task: '9', local: 'A', remote: 'B' }],
      project_rename_conflict: { local: 'Roads', remote: 'Streets 2' },
    },
  }];
  const block = sync.syncBlock();
  document.body.append(block.node);
  block.draw(true);
  const [push, pull] = [...block.node.querySelectorAll('.sync-dir')].map((s) => s.textContent);
  assert.match(push, /Project name.*Street → Streets/);
  assert.match(push, /Task names.*day 1 → Day one/);
  assert.doesNotMatch(push, /Birds/);
  assert.match(pull, /Task names.*b → Birds/);
  assert.match(pull, /Renamed classes.*car → vehicle/);
  assert.match(block.node.textContent, /Renamed on both sides:.*here "A", in CVAT "B"/);
  assert.match(block.node.textContent, /here "Roads", in CVAT "Streets 2"/);
  block.node.remove();
});

/** Draws a review with `plan` (merged over a plan with no changes) and returns the block. */
function drawPlan(plan) {
  setMessages({
    'annotate.tool.cvat': 'CVAT', 'sync.push': 'To {tool}', 'sync.pull': 'From {tool}', 'sync.dir_empty': 'Nothing',
    'sync.row_not_converted': 'Shapes that stay only in {tool}', 'sync.not_converted_item': '{kind}: {n}',
    'sync.row_remove': 'Images to remove', 'sync.removed_task_item': '{name} · deleted in CVAT · {n}', 'sync.n_images_other': '{n} images',
    'sync.shape.ellipse': 'ellipses', 'sync.shape.mask': 'masks', 'sync.kind_geometry': 'Same classes: the position differs.',
    'sync.kind_labels': 'Edited on both sides', 'sync.kind_removed_local': 'Removed here', 'sync.kind_removed_remote': 'Removed in {tool}',
    'sync.no_labels': 'no labels', 'sync.side_local': 'Here', 'sync.pull_class_only_one': '{n} of them changes only by the class name', 'sync.pull_class_only_other': '{n} of them change only by the class name',
  }, 'en');
  const { ctx, sync } = makePage();
  ctx.jobs = [{
    id: 'p2', kind: 'sync_plan', status: 'done', created: '2026-11-26T10:00:00',
    result: { plan_id: 'x2', tool: 'cvat', remote: { name: 'P' }, scope: { kind: 'project' }, direction: 'both', ...plan },
  }];
  const block = sync.syncBlock();
  document.body.append(block.node);
  block.draw(true);
  return block;
}

test('the review lists the shapes that stay in the tool, with the total and each kind (#519)', () => {
  const block = drawPlan({ not_converted: { ellipse: 2, mask: 3, spiral: 1, cuboid: 0 } });
  const pull = block.node.querySelectorAll('.sync-dir')[1].textContent;
  assert.match(pull, /Shapes that stay only in CVAT.*6/);
  assert.match(pull, /ellipses: 2/);
  assert.match(pull, /masks: 3/);
  assert.match(pull, /spiral: 1/); // a kind without a text shows its raw name
  assert.doesNotMatch(pull, /cuboid/); // a zero count is left out
  assert.doesNotMatch(block.node.querySelectorAll('.sync-dir')[0].textContent, /Shapes that stay/);
  block.node.remove();
});

test('the review has no line for shapes that stay in the tool when there are none', () => {
  for (const not_converted of [{}, undefined, { mask: 0 }]) {
    const block = drawPlan({ not_converted });
    assert.doesNotMatch(block.node.textContent, /Shapes that stay/);
    block.node.remove();
  }
});

test('the review names the tasks deleted in the tool next to the images to remove (#695)', () => {
  const block = drawPlan({ remove_local: 6, tasks_removed_remote: [{ task: 2, name: 'Beta', images: 6 }] });
  const pull = block.node.querySelectorAll('.sync-dir')[1].textContent;
  assert.match(pull, /Images to remove.*6/);
  assert.match(pull, /Beta · deleted in CVAT/);
  block.node.remove();
});

test('a conflict with the same classes on both sides says that the position differs (#684)', () => {
  const side = (n) => ({ per_class: { car: n } });
  const block = drawPlan({ conflicts: [
    { image_id: 'a', name: 'a.png', kind: 'labels', local: side(2), remote: side(2) },
    { image_id: 'b', name: 'b.png', kind: 'labels', local: side(2), remote: side(3) },
    { image_id: 'c', name: 'c.png', kind: 'removed_local', local: side(2), remote: side(2) },
    { image_id: 'd', name: 'd.png', kind: 'removed_remote', local: side(2), remote: side(2) },
  ] });
  const rows = [...block.node.querySelectorAll('li.conflict')];
  assert.equal(rows.length, 4);
  const why = rows.map((r) => r.querySelector('.conflict-why')?.textContent ?? null);
  assert.deepEqual(why, ['Same classes: the position differs.', null, null, null]);
  block.node.remove();
});

test('the result card lists the renamed classes with their names', () => {
  setMessages({
    'annotate.tool.cvat': 'CVAT', 'sync.result_title': 'Done', 'sync.res_pulled': 'Images updated here', 'sync.res_renamed_classes': 'Classes renamed',
    'sync.rename_item': '{old} → {new}', 'common.close': 'Close',
  }, 'en');
  const { ctx, sync } = makePage();
  ctx.jobs = [{ id: 'a2', kind: 'sync_apply', status: 'done', created: '2026-11-26T10:00:00', result: { pulled: 10, renamed_classes: [{ from: 'pessoa', to: 'pedestre' }] } }];
  const block = sync.syncBlock();
  document.body.append(block.node);
  block.draw(true);
  const text = block.node.querySelector('#sync-result').textContent;
  assert.match(text, /Classes renamed.*1/);
  assert.match(text, /pessoa → pedestre/);
  block.node.remove();
});

test('the review says how many images change only by the class name when classes were renamed', () => {
  const block = drawPlan({ renamed_classes: [{ from: 'a', to: 'b' }], pull: 10, diff_pull: { images_changed: 3 } });
  assert.match(block.node.querySelectorAll('.sync-dir')[1].textContent, /7 of them change only by the class name/);
  block.node.remove();
  const same = drawPlan({ renamed_classes: [{ from: 'a', to: 'b' }], pull: 3, diff_pull: { images_changed: 3 } });
  assert.doesNotMatch(same.node.textContent, /change only by the class name/);
  same.node.remove();
  const none = drawPlan({ pull: 10, diff_pull: { images_changed: 3 } });
  assert.doesNotMatch(none.node.textContent, /change only by the class name/);
  none.node.remove();
});

test('the result card lists the renames, not "everything is in sync" (#587)', () => {
  setMessages({
    'annotate.tool.cvat': 'CVAT', 'sync.result_title': 'Done', 'sync.in_sync': 'Everything is in sync',
    'sync.res_tasks_renamed': 'Tasks renamed', 'sync.res_project_renamed': 'Project name updated', 'common.close': 'Close',
  }, 'en');
  const { ctx, sync } = makePage();
  ctx.jobs = [{ id: 'a1', kind: 'sync_apply', status: 'done', created: '2026-11-26T10:00:00', result: { tasks_renamed: 2, project_renamed: true, pulled: 0 } }];
  const block = sync.syncBlock();
  document.body.append(block.node);
  block.draw(true);
  const text = block.node.querySelector('#sync-result').textContent;
  assert.match(text, /Tasks renamed.*2/);
  assert.match(text, /Project name updated.*1/);
  assert.doesNotMatch(text, /Everything is in sync/);
  block.node.remove();
});

const planOf = (id, created, status = 'done') => ({ id, kind: 'sync_plan', status, created, result: { plan_id: 'p-' + id, tool: 'cvat', remote: { name: 'R', images: 1 }, scope: { scope: 'project' } } });

test('the comparison card shows the newest finished comparison (#1702)', () => {
  const { sync, ctx } = makePage();
  ctx.jobs = [planOf('a', '2026-01-01')];
  const block = sync.syncBlock();
  block.draw();
  assert.equal(block.node.querySelector('#sync-plan').dataset.plan, 'p-a');
});

test('a newer comparison running or failed hides the old card (#1702)', () => {
  for (const status of ['running', 'failed']) {
    const { sync, ctx } = makePage();
    ctx.jobs = [planOf('a', '2026-01-01'), { ...planOf('b', '2026-01-02', status), result: null }];
    const block = sync.syncBlock();
    block.draw();
    assert.equal(block.node.querySelector('#sync-plan'), null, status);
  }
});

test('a comparison or an apply under way shows a card with its title, a bar, its step and that leaving is safe', () => {
  setMessages({ 'sync.comparing': 'Comparing', 'sync.apply_started': 'Synchronizing', 'sync.running_wait': 'Starting', 'sync.running_leave': 'You can leave', 'jobmsg.Writing to cvat': 'Writing' }, 'en');
  for (const [kind, title] of [['sync_plan', 'Comparing'], ['sync_apply', 'Synchronizing']]) {
    const { sync, ctx } = makePage((job) => job.status === 'running');
    ctx.jobs = [{ id: 'r', kind, status: 'running', created: '2026-12-25T10:00:00+00:00', done: 1, total: 4, message: '' }];
    const block = sync.syncBlock();
    block.draw();
    const card = block.node.querySelector('.sync-running');
    assert.ok(card, kind);
    assert.equal(card.querySelector('strong').textContent, title);
    assert.equal(card.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '25');
    assert.match(card.textContent, /Starting/);
    assert.match(card.textContent, /You can leave/);
    assert.equal(card.querySelector('.indeterminate'), null, 'a job with a total has a real bar');
    ctx.jobs[0].total = 0;
    ctx.jobs[0].message = 'Writing to cvat';
    block.draw();
    assert.ok(block.node.querySelector('.act-progress.indeterminate'), 'no total: the bar slides');
  }
});

test('an apply hides the comparison it names, not the next one that starts in the same second', () => {
  const second = '2026-12-23T15:00:00+00:00';   // job times have no fraction: an apply and the next comparison can share one
  const shown = (jobs) => {
    const { sync, ctx } = makePage();
    ctx.jobs = jobs;
    const block = sync.syncBlock();
    block.draw();
    return block.node.querySelector('#sync-plan') !== null;
  };
  const apply = (planId) => ({ id: 'ap', kind: 'sync_apply', status: 'done', created: second, params: planId ? { plan_id: planId } : {} });
  assert.equal(shown([planOf('a', second), apply('p-z')]), true, 'the apply was of an earlier comparison');
  assert.equal(shown([planOf('a', second), apply('p-a')]), false, 'the apply was of this one');
  assert.equal(shown([planOf('a', second), apply(null)]), false, 'an apply without a name still hides a comparison of the same second');
  assert.equal(shown([planOf('a', '2026-12-23T14:59:59+00:00'), apply('p-z')]), false, 'a later apply hides an older comparison');
});

test('a failed apply keeps the comparison and says nothing was changed when it stopped while reading (#2512)', () => {
  setMessages({ 'annotate.tool.cvat': 'CVAT', 'sync.apply_failed_reading': 'Nothing was changed in {tool}.', 'common.close': 'Close' }, 'en');
  const { sync, ctx } = makePage();
  ctx.jobs = [planOf('a', '2026-01-01'), { id: 'ap', kind: 'sync_apply', status: 'failed', created: '2026-01-02', params: { plan_id: 'p-a', stage: 'reading' } }];
  const block = sync.syncBlock();
  block.draw();
  assert.equal(block.node.querySelector('#sync-plan').dataset.plan, 'p-a');
  assert.match(block.node.querySelector('.error-state').textContent, /Nothing was changed in CVAT/);
});

test('a failed apply that had begun to write hides the old comparison and offers a new one (#2512)', () => {
  setMessages({ 'annotate.tool.cvat': 'CVAT', 'sync.apply_failed_writing': 'Some changes may be in {tool}.', 'sync.again': 'Compare again' }, 'en');
  const { sync, ctx } = makePage();
  ctx.jobs = [planOf('a', '2026-01-01'), { id: 'ap', kind: 'sync_apply', status: 'failed', created: '2026-01-02', params: { plan_id: 'p-a', stage: 'writing' } }];
  const block = sync.syncBlock();
  block.draw();
  assert.equal(block.node.querySelector('#sync-plan'), null);
  assert.match(block.node.querySelector('.error-state').textContent, /Some changes may be in CVAT.*Compare again/);
});

test('Compare again after a failed apply asks for the same scope and direction, and creates the remote project while there is no link', async () => {
  setMessages({ 'annotate.tool.cvat': 'CVAT', 'sync.apply_failed_writing': 'Some changes may be in {tool}.', 'sync.again': 'Compare again' }, 'en');
  const plan = planOf('a', '2026-01-01');
  Object.assign(plan.result, { scope: { scope: 'task', task: 3, job: null }, direction: 'push' });
  for (const [links, create] of [[[], true], [[{ tool: 'cvat' }], false]]) {
    const { sync, ctx } = makePage();
    ctx.links = links;
    ctx.jobs = [plan, { id: 'ap', kind: 'sync_apply', status: 'failed', created: '2026-01-02', params: { plan_id: 'p-a', stage: 'writing' } }];
    const block = sync.syncBlock();
    block.draw();
    const asked = await withApi({ id: 'j9' }, async () => {
      [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Compare again').click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(asked[0][0], '/api/projects/5/sync/cvat');
    assert.deepEqual(JSON.parse(asked[0][1].body), { scope: 'task', task: 3, direction: 'push', ...(create ? { create } : {}) });
  }
});

test('the comparison card is hidden while CVAT is forgotten (#1702)', () => {
  const { sync, ctx } = makePage();
  ctx.jobs = [planOf('a', '2026-01-01')];
  ctx.cvatReady = false;
  const block = sync.syncBlock();
  block.draw();
  assert.equal(block.node.querySelector('#sync-plan'), null);
});

/** Every count the engine's apply result carries (`sync/apply.py`) that the result card names in a row. */
const ENGINE_COUNTS = ['pulled', 'pushed', 'images_new', 'labels_new', 'removed_remote', 'removed_local', 'restored_remote', 'restored_local',
  'tasks_created', 'tasks_imported', 'tasks_deleted', 'tasks_half_made_deleted', 'tasks_kept_remote', 'tasks_renamed', 'project_renamed', 'conflicts_left'];

test('the result card has a row, with its text in both languages, for each count the engine sends', async () => {
  const { readFileSync } = await import('node:fs');
  const result = Object.fromEntries(ENGINE_COUNTS.map((key, i) => [key, i + 1]));
  for (const lang of ['en', 'pt']) {
    const texts = JSON.parse(readFileSync(new URL(`../../../src/activelabel/i18n/${lang}.json`, import.meta.url), 'utf8'));
    setMessages(texts, lang);
    const { ctx, sync } = makePage();
    ctx.jobs = [{ id: 'a1', kind: 'sync_apply', status: 'done', created: '2026-11-26T10:00:00', result }];
    const block = sync.syncBlock();
    document.body.append(block.node);
    block.draw(true);
    const rows = [...block.node.querySelectorAll('#sync-result .dir-row')];
    assert.equal(rows.length, ENGINE_COUNTS.length, `${lang}: one row per count`);
    rows.forEach((row, i) => {
      assert.doesNotMatch(row.firstChild.textContent, /^sync\.res_/, `${lang}: ${ENGINE_COUNTS[i]} has its text`);
      assert.equal(row.querySelector('strong').textContent, String(i + 1));
    });
    block.node.remove();
  }
  setMessages({}, 'en');
});

test('#3028: unlinking from the card of a project deleted in CVAT also removes that card', async () => {
  setMessages({ 'annotate.tool.cvat': 'CVAT', 'sync.unlink': 'Unlink', 'common.close': 'Close', 'sync.unlinked': 'Unlinked from {tool}.', 'ds.empty': 'x' }, 'en');
  const { page, ctx } = makePage();
  page.isRemoteGone = () => true;
  page.jobError = () => 'The CVAT project was deleted.';
  const sync = createSync(page);
  ctx.links = [{ tool: 'cvat' }];
  ctx.jobs = [{ id: 'f1', kind: 'sync_plan', status: 'failed', created: '2026-12-27T10:00:00', params: {} }];
  page.refreshProject = async () => { ctx.links = []; return true; };
  const block = sync.syncBlock();
  document.body.append(block.node);
  block.draw(true);
  const unlink = [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Unlink');
  assert.ok(unlink, 'the failed comparison offers to unlink');
  await withApi({}, async () => {
    unlink.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.equal(block.node.querySelector('.error-state, .report-line.error, [role=alert]'), null, 'the error card is gone');
  assert.equal([...block.node.querySelectorAll('button')].some((b) => b.textContent === 'Unlink'), false);
  block.node.remove();
});
