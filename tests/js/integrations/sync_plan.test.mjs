import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const JS = '../../../src/activelabel/web/static/js/';
setMessages({ 'annotate.tool.cvat': 'CVAT', 'annotate.tool.fiftyone': 'FiftyOne' }, 'en');

/** The state of the step with what the modules read. */
function makeBlock(extra = {}) {
  return {
    ctx: { project: { counts: { active: 10, annotated: 3, empty: 1, preannotated: 2 } }, jobs: [], links: [], taskNames: new Map(), curationSelected: () => ['a', 'b'], ...extra.ctx },
    state: { tools: {}, sessions: [], issues: { blur: 2, dark: 0 }, scope: null, issue: '', loaded: true, pre: 2, cvat: { scope: 'project', task: null, job: null, direction: 'both' } },
    scopeKey: 'al-scope-9', projectId: 9, isActive: () => false, issueName: (x) => x, drawScope: () => {}, drawSend: () => {}, loadSessions: async () => {},
    ...extra,
  };
}

const { planCard } = await import(JS + 'integrations/sync_plan.js');

function makeHost(extra = {}) {
  const redraws = [];
  const host = {
    sync: {
      ctx: { syncDismissed: new Set(), syncTool: {}, tasksList: [] }, projectId: 5, diffView: () => document.createElement('div'),
      jobStarted: async () => {}, openLightbox: () => {}, planIsEmpty: (plan) => !plan.push && !plan.pull, startSync: async () => {}, syncJobTool: () => 'cvat', ...extra,
    },
    states: new Map(), redraw: () => redraws.push(1),
  };
  return { host, redraws };
}
const job = (plan) => ({ id: 'j1', kind: 'sync_plan', status: 'done', result: { plan_id: 'p1', tool: 'cvat', remote: { name: 'Remote', images: 3 }, scope: { scope: 'project' }, ...plan } });

test('planCard: a comparison with nothing to apply says the project is in sync and offers only to close', () => {
  const { host } = makeHost();
  const card = planCard(host, job({}));
  assert.equal(card.id, 'sync-plan');
  assert.equal(card.dataset.plan, 'p1');
  assert.equal(card.querySelector('#sync-apply'), null);
});

test('planCard: conflicts keep the apply button off until each one has a side chosen', () => {
  const { host } = makeHost();
  const conflicts = [{ image_id: 'i1', name: 'one.jpg', kind: 'labels', local: { per_class: { a: 1 } }, remote: { per_class: { a: 2 } } }];
  const card = planCard(host, job({ pull: 1, push: 0, conflicts }));
  const apply = card.querySelector('#sync-apply');
  assert.equal(apply.disabled, true);
  card.querySelector('input[value="local"]').checked = true;
  card.querySelector('input[value="local"]').dispatchEvent(new window.Event('change'));
  assert.equal(host.states.get('p1').res.i1, 'local');
  assert.equal(apply.disabled, false);
});

test('planCard: the buttons "all mine" and "all theirs" choose a side for every conflict', () => {
  const { host } = makeHost();
  const conflicts = [{ image_id: 'i1', name: 'one.jpg', kind: 'labels' }, { image_id: 'i2', name: 'two.jpg', kind: 'removed_remote' }];
  const card = planCard(host, job({ pull: 2, conflicts }));
  card.querySelector('.conflicts-all button:last-child').click();
  assert.deepEqual(host.states.get('p1').res, { i1: 'remote', i2: 'remote' });
  assert.equal(card.querySelector('#sync-apply').disabled, false);
});

test('planCard: discarding the comparison asks the server, dismisses it and redraws the block', async () => {
  const { host, redraws } = makeHost();
  const card = planCard(host, job({ pull: 1 }));
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => { asked.push([url, init.method]); return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    card.querySelectorAll('.session-actions button')[1].click();
    await settle();
  } finally { globalThis.fetch = real; }
  assert.deepEqual(asked, [['/api/projects/5/sync/cvat/p1', 'DELETE']]);
  assert.equal(host.sync.ctx.syncDismissed.has('p1'), true);
  assert.equal(redraws.length, 1);
});

const MSG = {
  'annotate.tool.cvat': 'CVAT', 'sync.row_images_new': 'New images to send', 'sync.row_new_annot': 'New labels to send',
  'sync.row_images_new_added_one': 'Of these, {n} goes to tasks in {tool}', 'sync.row_images_new_added_other': 'Of these, {n} go to tasks in {tool}',
  'sync.pull_no_remote': 'Nothing to bring: {tool} has no project yet', 'sync.in_sync': 'Everything is in sync', 'error.plan_not_found': 'Compare again',
};

test('planCard: new images and new labels are two lines, each with its own unit (#1703)', () => {
  setMessages(MSG, 'en');
  const { host } = makeHost();
  const text = planCard(host, job({ push: 1, images_new: 12, add: 2, labels_new: 5 })).textContent;
  assert.match(text, /New images to send12/);
  assert.match(text, /Of these, 2 go to tasks in CVAT/);
  assert.match(text, /New labels to send5/);
});

test('planCard: a task of the scope that is not sent is listed with why (upload not finished, no images)', () => {
  setMessages({ ...MSG, 'sync.row_tasks_skipped': 'Tasks not sent', 'sync.n_images_one': '{n} image', 'sync.n_images_other': '{n} images',
    'sync.skipped_open': '{name} · {n} · its upload is not finished', 'sync.skipped_no_images': '{name} · no images' }, 'en');
  const { host } = makeHost();
  const text = planCard(host, job({ push: 1, skipped_tasks: [{ task: 2, name: 'Lote B', reason: 'open', images: 4 }, { task: 3, name: 'Old', reason: 'no_images', images: 0 }] })).textContent;
  assert.match(text, /Tasks not sent2/);
  assert.match(text, /Lote B · 4 images · its upload is not finished/);
  assert.match(text, /Old · no images/);
});

test('planCard: only bringing from a tool with no project says there is nothing to bring (#1702)', () => {
  setMessages(MSG, 'en');
  const { host } = makeHost();
  const text = planCard(host, job({ create: true, direction: 'pull' })).textContent;
  assert.match(text, /Nothing to bring: CVAT has no project yet/);
  assert.doesNotMatch(text, /Everything is in sync/);
});

/** Presses Apply on a comparison with something to apply, while the API answers `status`. */
async function applyWith(status) {
  setMessages({ 'error.plan_not_found': 'The comparison is out of date', 'sync.again': 'Compare again', 'sync.apply_started': 'Applying' }, 'en');
  document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
  const { host } = makeHost();
  const card = planCard(host, job({ pull: 1 }));
  document.body.append(card);
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: status < 400, status, text: async () => JSON.stringify(status < 400 ? { id: 'j2' } : { code: 'plan_not_found', detail: 'x', params: {} }) });
  try {
    card.querySelector('#sync-apply').click();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  const toasts = [...document.querySelectorAll('#toasts .toast-error')].map((n) => n.dataset.text);
  card.remove();
  return { card, toasts };
}

test('Apply on a comparison that no longer exists (404) says it is out of date and offers to compare again', async () => {
  const { card, toasts } = await applyWith(404);
  assert.match(card.querySelector('.report-line').textContent, /out of date/);
  assert.equal([...card.querySelectorAll('button')].some((b) => b.textContent === 'Compare again'), true);
  assert.deepEqual(toasts, []);
});

test('Apply refused because a job is running (409) is an error, not an out-of-date comparison', async () => {
  const { card, toasts } = await applyWith(409);
  assert.equal(card.querySelector('.report-line'), null, 'the comparison is still good');
  assert.equal(toasts.length, 1);
  assert.equal(card.querySelector('#sync-apply').disabled, false, 'it can be pressed again');
});

test('the header of the comparison says how many images the tool holds, with the tool named', () => {
  setMessages({ 'sync.remote_images_one': '{n} image in {tool}', 'sync.remote_images_other': '{n} images in {tool}' }, 'en');
  const { host } = makeHost();
  const meta = (images) => planCard(host, { id: 'j1', kind: 'sync_plan', status: 'done', result: { plan_id: 'p1', tool: 'cvat', remote: { name: 'Remote', images }, scope: { scope: 'project' } } })
    .querySelector('.session-meta').textContent;
  assert.match(meta(3), /3 images in cvat/);
  assert.match(meta(1), /1 image in cvat/);
});

test('the project rename is its own checkbox: unchecked, Apply sends rename_project false (#3941)', async () => {
  setMessages({ ...MSG, 'sync.rename_project_in_tool': 'Rename the project in {tool}', 'sync.rename_project_here': 'Rename the project here' }, 'en');
  const { host } = makeHost();
  const card = planCard(host, job({ push: 1, project_rename: { old: 'Team', new: 'QA', direction: 'push' } }));
  const box = card.querySelector('#sync-rename-project');
  assert.equal(box.checked, true, 'the rename is applied unless refused');
  assert.match(box.parentElement.textContent, /Rename the project in CVAT/);
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => '{"id":"j2"}' }; };
  try {
    card.querySelector('#sync-apply').click();
    await settle();
  } finally { globalThis.fetch = real; }
  assert.equal(sent[0].rename_project, false);
  const pulled = planCard(makeHost().host, job({ pull: 1, project_rename: { old: 'QA', new: 'Team', direction: 'pull' } }));
  assert.match(pulled.querySelector('#sync-rename-project').parentElement.textContent, /Rename the project here/);
});

test('the review lists the classes the apply creates in the tool (#3937)', () => {
  setMessages({ ...MSG, 'sync.row_classes_new': 'Classes to create in {tool}' }, 'en');
  const { host } = makeHost();
  const card = planCard(host, job({ push: 1, classes_new: ['dog', 'bird'] }));
  const row = [...card.querySelectorAll('.dir-line')].find((n) => n.textContent.startsWith('Classes to create in CVAT'));
  assert.ok(row, 'a line of its own in the side sent to the tool');
  assert.deepEqual([...row.querySelectorAll('li')].map((n) => n.textContent), ['dog', 'bird']);
  assert.equal(planCard(makeHost().host, job({ push: 1 })).textContent.includes('Classes to create'), false);
});

test('planCard: the incomplete tasks a stopped send left in the tool are listed, as the apply deletes them (#4609)', () => {
  const { host } = makeHost({ planIsEmpty: () => false });
  const card = planCard(host, job({ push: 1, tasks_half_made: [{ remote_task: '12', name: 'street' }, { remote_task: '13', name: '' }] }));
  const row = [...card.querySelectorAll('.dir-line')].find((x) => x.textContent.includes('sync.row_tasks_half_made'));
  assert.ok(row, 'the row is drawn');
  assert.equal(row.querySelector('strong').textContent, '2');
  assert.deepEqual([...row.querySelectorAll('li')].map((x) => x.textContent), ['street', '#13']);
  assert.ok(row.textContent.includes('sync.row_tasks_half_made_help'));
});
