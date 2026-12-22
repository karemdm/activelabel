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

test('planCard: only bringing from a tool with no project says there is nothing to bring (#1702)', () => {
  setMessages(MSG, 'en');
  const { host } = makeHost();
  const text = planCard(host, job({ create: true, direction: 'pull' })).textContent;
  assert.match(text, /Nothing to bring: CVAT has no project yet/);
  assert.doesNotMatch(text, /Everything is in sync/);
});
