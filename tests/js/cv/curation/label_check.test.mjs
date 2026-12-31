import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { wait } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { labelCheckBlock, isLoading, needsEmbeddings, isEstimate, modelLabel, startBody, statusText, usedText } = await import('../../../../src/activelabel/web/static/js/cv/curation/label_check.js');

setMessages({
  'lc.check': 'Check the labels', 'lc.recheck': 'Check again', 'lc.title': 'Label check', 'lc.model': 'Model',
  'queue.waiting': 'Waiting', 'queue.position': 'Waiting · #{n}', 'lc.phase.predicting': 'Predicting', 'lc.phase.scoring': 'Comparing', 'lc.failed': 'Failed: {error}',
  'lc.interrupted': 'Closed', 'lc.cancelled': 'Cancelled', 'lc.no_models': 'Save a model first', 'lc.started': 'Queued it',
  'lc.out_of_fold': 'Out-of-fold', 'lc.out_of_fold_help': 'Honest', 'lc.out_of_fold_off': 'Needs folds', 'lc.cancel': 'Cancel',
  'lc.summary_one': '{n} image checked, {found} suspicious', 'lc.summary_other': '{n} images checked, {found} suspicious',
  'lc.model_auto': 'Best available', 'lc.model_used': 'Model in use: {model}', 'lc.model_used_estimate': 'In use: the estimate',
  'lc.cross_on': 'cross-validation on', 'lc.cross_unticked': 'cross-validation off', 'lc.more': 'More options', 'sim.not_computed': 'Not computed yet.', 'sim.compute': 'Compute map', 'lc.needs_embeddings': 'Uses the map embeddings', 'lc.needs_model': 'Save a model to check this type', 'common.loading': 'Loading', 'lc.estimate': 'Initial estimate', 'lc.estimate_stale': 'Stale estimate: check again', 'lc.seen_one': '{n} was trained on', 'lc.seen_other': '{n} were trained on', 'lc.is_out_of_fold': 'Honest check',
}, 'en');


test('the model is named by its number and architecture and the status line follows the job', () => {
  assert.equal(modelLabel({ number: 2, model: 'yolo26n', note: 'big' }, { yolo26n: 'YOLO26 n' }), 'm2 · YOLO26 n');   // as every screen writes it (#2770)
  assert.equal(modelLabel({ number: 2, model: 'yolo26n' }), 'm2 · yolo26n');
  assert.equal(modelLabel({ number: 3 }), 'm3');
  assert.equal(statusText({ status: 'queued' }), 'Waiting');
  assert.equal(statusText({ status: 'running', phase: 'scoring' }), 'Comparing');
  assert.equal(statusText({ status: 'failed', error: 'interrupted' }), 'Failed: Closed');
  assert.equal(statusText({ status: 'done' }), '');
});

/** Runs `body` with a fetch that answers from `routes` and records the requests. */
async function withServer(routes, body) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const [path] = url.split('?');
    calls.push({ method: init.method || 'GET', url, body: init.body ? JSON.parse(init.body) : null });
    const answer = routes[`${init.method || 'GET'} ${path}`] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(typeof answer === 'function' ? answer() : answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; }
}

const BASE = '/api/projects/4';

test('the block starts the check with the chosen model and offers out-of-fold only when it is available', async () => {
  let state = {};
  const routes = {
    [`GET ${BASE}/models`]: { models: [{ number: 1, note: '' }, { number: 2, note: 'folds' }] },
    [`GET ${BASE}/curation/mistakenness`]: () => state,
    [`GET ${BASE}/curation/mistakenness/out-of-fold`]: { available: true, folds: 2, models: { 0: 1, 1: 2 } },
    [`POST ${BASE}/curation/mistakenness`]: () => { state = { status: 'queued', model: 2 }; return state; },
  };
  await withServer(routes, async (calls) => {
    const block = labelCheckBlock({ projectId: 4, onChange: () => {} });
    document.body.append(block.node);
    await block.load();
    await wait();
    const select = block.node.querySelector('#lc-model');
    assert.equal(select.value, '');   // the automatic mode is chosen
    select.value = '2';
    select.dispatchEvent(new window.Event('change'));
    await wait();
    const fold = block.node.querySelector('#lc-fold');
    assert.equal(fold.disabled, false);
    fold.checked = true;
    fold.dispatchEvent(new window.Event('change'));
    block.node.querySelector('#lc-start').click();
    await wait();
    const post = calls.find((c) => c.method === 'POST');
    assert.deepEqual(post.body, { model: 2, device: 'auto', out_of_fold: true });
    assert.match(block.node.textContent, /Waiting/);
    assert.equal(block.node.textContent.split('Waiting').length - 1, 1);   // the status line is the live region too: said once (#1742)
    assert.ok(block.node.querySelector('#lc-start').disabled);
    block.node.remove();
  });
});

test('#3991: the model in use is text, the choices are under More options and cross-validation is on when it can be', async () => {
  let state = {};
  const routes = {
    [`GET ${BASE}/models`]: { models: [{ number: 1, model: 'yolo26n' }, { number: 2 }] },
    [`GET ${BASE}/curation/mistakenness`]: () => state,
    [`GET ${BASE}/curation/mistakenness/out-of-fold`]: { model: 1, available: true, folds: 2, models: { 0: 3, 1: 4 } },
    [`POST ${BASE}/curation/mistakenness`]: () => { state = { status: 'queued', model: 1 }; return state; },
  };
  await withServer(routes, async (calls) => {
    const block = labelCheckBlock({ projectId: 4, onChange: () => {} });
    document.body.append(block.node);
    await block.load();
    await wait();
    const offer = calls.find((c) => c.url.includes('/out-of-fold'));
    assert.ok(!offer.url.includes('model='));   // the automatic mode asks which model it would use
    assert.match(block.node.querySelector('#lc-model-used').textContent, /Model in use: m1 · yolo26n · cross-validation on/);
    const more = block.node.querySelector('details.lc-more');
    assert.equal(more.open, false);
    assert.ok(more.querySelector('#lc-model') && more.querySelector('#lc-fold'));   // nothing is gone, only out of the way
    assert.equal(block.node.querySelector('#lc-fold').checked, true);
    block.node.querySelector('#lc-start').click();
    await wait();
    assert.deepEqual(calls.find((c) => c.method === 'POST').body, { out_of_fold: true });
    block.node.remove();
  });
  assert.equal(usedText({ offer: { model: null }, models: [], names: {} }), 'In use: the estimate');
  assert.deepEqual(startBody({ model: null, outOfFold: false }), {});
});

test('an unticked cross-validation stays off when another model is chosen', async () => {
  const routes = {
    [`GET ${BASE}/models`]: { models: [{ number: 1 }, { number: 2 }] },
    [`GET ${BASE}/curation/mistakenness`]: {},
    [`GET ${BASE}/curation/mistakenness/out-of-fold`]: { model: 1, available: true, folds: 2, models: {} },
  };
  await withServer(routes, async () => {
    const block = labelCheckBlock({ projectId: 4 });
    document.body.append(block.node);
    await block.load();
    await wait();
    const fold = block.node.querySelector('#lc-fold');
    fold.checked = false;
    fold.dispatchEvent(new window.Event('change'));
    const select = block.node.querySelector('#lc-model');
    select.value = '2';
    select.dispatchEvent(new window.Event('change'));
    await wait();
    assert.equal(block.node.querySelector('#lc-fold').checked, false);
    assert.match(block.node.querySelector('#lc-model-used').textContent, /cross-validation off/);
    block.node.remove();
  });
});

test('without folds the out-of-fold box is off, a finished check is summarised and the training warning shows', async () => {
  const done = { status: 'done', model: 1, checked: 3, seen_in_training: 2, suspects: 1 };
  const routes = {
    [`GET ${BASE}/models`]: { models: [{ number: 1 }] },
    [`GET ${BASE}/curation/mistakenness`]: done,
    [`GET ${BASE}/curation/mistakenness/out-of-fold`]: { available: false, folds: 0, models: {} },
  };
  await withServer(routes, async () => {
    const block = labelCheckBlock({ projectId: 4 });
    document.body.append(block.node);
    await block.load();
    await wait();
    assert.equal(block.node.querySelector('#lc-fold').disabled, true);
    assert.match(block.node.textContent, /Needs folds/);
    assert.match(block.node.textContent, /3 images checked, 1 suspicious/);
    assert.match(block.node.textContent, /2 were trained on/);
    assert.equal(block.node.querySelector('#lc-start').textContent, 'Check again');
    block.node.remove();
  });
});

test('without a saved model the check starts in the automatic mode with an empty body', async () => {
  let state = {};
  const routes = {
    [`GET ${BASE}/models`]: { models: [] },
    [`GET ${BASE}/curation/mistakenness`]: () => state,
    [`POST ${BASE}/curation/mistakenness`]: () => { state = { status: 'queued', source: 'estimate' }; return state; },
  };
  await withServer(routes, async (calls) => {
    const block = labelCheckBlock({ projectId: 4 });
    document.body.append(block.node);
    await block.load();
    assert.match(block.node.textContent, /Save a model first/);
    assert.equal(block.node.querySelector('#lc-start').disabled, false);
    block.node.querySelector('#lc-start').click();
    await wait();
    assert.deepEqual(calls.find((c) => c.method === 'POST').body, {});
    block.node.remove();
  });
});

test('a finished estimate carries the initial-estimate mark and a model check does not', async () => {
  assert.equal(isEstimate({ source: 'estimate' }), true);
  assert.equal(isEstimate({ source: 'model' }), false);
  for (const [source, shown] of [['estimate', true], ['model', false]]) {
    const routes = {
      [`GET ${BASE}/models`]: { models: [] },
      [`GET ${BASE}/curation/mistakenness`]: { status: 'done', source, checked: 1, suspects: 1 },
    };
    await withServer(routes, async () => {
      const block = labelCheckBlock({ projectId: 4 });
      document.body.append(block.node);
      await block.load();
      await wait();
      assert.equal(!!block.node.querySelector('#lc-estimate'), shown);
      assert.match(block.node.textContent, /1 image checked/);
      block.node.remove();
    });
  }
});

test('#2305: once a model can check, the estimate says to check again instead of promising to go away', async () => {
  for (const [models, text] of [[[{ number: 1 }], /Stale estimate/], [[{ number: 2, blocker: 'check' }], /Initial estimate/]]) {
    const routes = {
      [`GET ${BASE}/models`]: { models },
      [`GET ${BASE}/curation/mistakenness`]: { status: 'done', source: 'estimate', checked: 1, suspects: 1 },
    };
    await withServer(routes, async () => {
      const block = labelCheckBlock({ projectId: 4 });
      document.body.append(block.node);
      await block.load();
      await wait();
      assert.match(block.node.querySelector('#lc-estimate').textContent, text);
      block.node.remove();
    });
  }
});

test('without a model and without the map embeddings the block says it is not computed and offers to compute them', async () => {
  assert.equal(needsEmbeddings([], false), true);
  assert.equal(needsEmbeddings([], null), false);
  assert.equal(needsEmbeddings([{ number: 1 }], false), false);
  let ready = false;
  let computed = 0;
  const routes = { [`GET ${BASE}/models`]: { models: [] }, [`GET ${BASE}/curation/mistakenness`]: {} };
  await withServer(routes, async () => {
    const block = labelCheckBlock({ projectId: 4, mapReady: () => ready, compute: () => { computed += 1; } });
    document.body.append(block.node);
    await block.load();
    assert.match(block.node.querySelector('#lc-not-computed').textContent, /Not computed yet/);
    assert.equal(block.node.querySelector('#lc-no-models'), null, 'the note of the map already says what the check uses: no second text (#2966)');
    assert.equal(block.node.querySelector('#lc-start'), null);
    block.node.querySelector('#lc-compute').click();
    assert.equal(computed, 1);
    ready = true;
    block.refresh();
    assert.equal(block.node.querySelector('#lc-not-computed'), null);
    assert.ok(block.node.querySelector('#lc-start'));
    block.node.remove();
  });
});

test('while the map it waits for is computed, the block says where the map is and offers no second Compute', async () => {
  let status = 'Reading the images…';
  const routes = { [`GET ${BASE}/models`]: { models: [] }, [`GET ${BASE}/curation/mistakenness`]: {} };
  await withServer(routes, async () => {
    const block = labelCheckBlock({ projectId: 4, mapReady: () => false, mapStatus: () => status, compute: () => {} });
    document.body.append(block.node);
    await block.load();
    assert.equal(block.node.querySelector('#lc-map-building').textContent, 'Reading the images…');
    assert.equal(block.node.querySelector('#lc-not-computed'), null);
    assert.equal(block.node.querySelector('#lc-compute'), null);
    status = '';   // the computation ended without a map (failed or cancelled): Compute comes back
    block.refresh();
    assert.equal(block.node.querySelector('#lc-map-building'), null);
    assert.ok(block.node.querySelector('#lc-compute'));
    block.node.remove();
  });
});

test('the check of a scope of the map sends its cluster or drawn group and its name (#1339)', () => {
  assert.deepEqual(startBody({ model: null, outOfFold: false }), {});
  assert.deepEqual(startBody({ model: 2, outOfFold: true }), { model: 2, device: 'auto', out_of_fold: true });
  assert.deepEqual(startBody({ model: null, outOfFold: false }, { scope: 'cluster:1', name: 'Cluster 2' }), { group: 1, drawn: '', scope_name: 'Cluster 2' });
  assert.deepEqual(startBody({ model: null, outOfFold: false }, { scope: 'group:g7', name: 'Night' }), { group: null, drawn: 'g7', scope_name: 'Night' });
});

test('a detection project without a model asks for a model and does not offer to compute the map (#1364)', async () => {
  assert.equal(needsEmbeddings([], false, false), false);
  const routes = { [`GET ${BASE}/models`]: { models: [] }, [`GET ${BASE}/curation/mistakenness`]: {} };
  await withServer(routes, async () => {
    const block = labelCheckBlock({ projectId: 4, mapReady: () => false, classification: () => false, compute: () => {} });
    document.body.append(block.node);
    await block.load();
    assert.match(block.node.querySelector('#lc-no-models').textContent, /Save a model to check this type/);
    assert.equal(block.node.querySelector('#lc-compute'), null);
    assert.equal(block.node.querySelector('#lc-not-computed'), null);
    assert.equal(block.node.querySelector('#lc-start').disabled, true);
    block.node.remove();
  });
});

test('the block says it is loading until the models and the map are read, never "not computed" first (#1358)', async () => {
  assert.equal(isLoading(false, [], true), true);
  assert.equal(isLoading(true, [], null), true);
  assert.equal(isLoading(true, [{ number: 1 }], null), false);
  assert.equal(isLoading(true, [], null, false), false);
  let ready = null;
  const routes = { [`GET ${BASE}/models`]: { models: [] }, [`GET ${BASE}/curation/mistakenness`]: {} };
  await withServer(routes, async () => {
    const block = labelCheckBlock({ projectId: 4, mapReady: () => ready, compute: () => {} });
    document.body.append(block.node);
    assert.ok(block.node.querySelector('#lc-loading'));
    await block.load();
    assert.ok(block.node.querySelector('#lc-loading'));
    assert.equal(block.node.querySelector('#lc-not-computed'), null);
    ready = false;
    block.refresh();
    assert.ok(block.node.querySelector('#lc-not-computed'));
    block.node.remove();
  });
});

test('a model that cannot predict here is listed disabled with the reason and does not count as a model (#2250)', async () => {
  setMessages({ 'lc.model_cannot': '{model} (cannot predict here)', 'lc.needs_model': 'Save a model to check this type', 'lc.cannot_predict': 'Saved models cannot predict here', 'lc.model_auto': 'Automatic', 'lc.model': 'Model', 'lc.title': 'Label check', 'lc.check': 'Check the labels' }, 'en');
  assert.equal(modelLabel({ number: 3, blocker: 'check' }), 'm3 (cannot predict here)');
  const routes = { [`GET ${BASE}/models`]: { models: [{ number: 2, note: 'own', blocker: 'check' }] }, [`GET ${BASE}/curation/mistakenness`]: {} };
  await withServer(routes, async () => {
    const block = labelCheckBlock({ projectId: 4, mapReady: () => true, classification: () => false, compute: () => {} });
    document.body.append(block.node);
    await block.load();
    const option = block.node.querySelector('#lc-model option[value="2"]');
    assert.equal(option.disabled, true);
    assert.match(option.textContent, /cannot predict here/);
    assert.match(block.node.querySelector('#lc-no-models').textContent, /Saved models cannot predict here/);   // a model exists: the notice must not ask to save one
    assert.equal(block.node.querySelector('#lc-start').disabled, true);
    block.node.remove();
  });
});

test('a label kept in the list is counted at once in the summary of the check and in the counts of the step', async () => {
  setMessages({ 'lc.summary_one': '{n} image checked, {found} suspicious', 'lc.summary_other': '{n} images checked, {found} suspicious', 'lcs.keep': 'Keep', 'lcs.kept': '{name}: kept', 'bulk.undo': 'Undo' }, 'en');
  let suspects = 2;
  let changes = 0;
  const routes = {
    [`GET ${BASE}/models`]: { models: [{ number: 1 }] },
    [`GET ${BASE}/curation/mistakenness`]: () => ({ status: 'done', model: 1, checked: 3, suspects }),
    [`GET ${BASE}/curation/mistakenness/out-of-fold`]: { available: false, folds: 0, models: {} },
    [`GET ${BASE}/curation/mistakenness/suspects`]: () => ({ items: [{ id: 'a', name: 'a.jpg', labels: ['rose'], score: 0.9 }], total: suspects, all: suspects, classes: {}, kept: 2 - suspects }),
    [`POST ${BASE}/curation/mistakenness/keep`]: () => { suspects -= 1; return { kept: 1 }; },
  };
  await withServer(routes, async () => {
    const block = labelCheckBlock({ projectId: 4, task: () => 'classification', classification: () => true, onChange: () => { changes += 1; } });
    document.body.append(block.node);
    await block.load();
    await wait();
    assert.match(block.node.textContent, /3 images checked, 2 suspicious/);
    block.node.querySelector('[data-act="keep"]').click();
    await wait();
    await wait();
    assert.match(block.node.textContent, /3 images checked, 1 suspicious/);
    assert.ok(changes >= 1);
    block.node.remove();
  });
});
