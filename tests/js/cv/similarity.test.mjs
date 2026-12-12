import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { this.returnValue = value || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { GROUP_COLOURS, MAP_DRAWN, NO_GROUP, chosenModel, clusterStatusText, dotRadius, drawMap, groupColour, mapCanvas, mapPosition, mapSample, markedPoints, modelLabel, modelOptionText, noiseCount, regroupDialog, similarityBlock, statusText } = await import('../../../src/activelabel/web/static/js/cv/similarity.js');

setMessages({
  'sim.title': 'Similarity map',
  'sim.compute': 'Compute map',
  'sim.recompute': 'Compute again',
  'sim.cancel': 'Cancel',
  'sim.open_fo': 'Open in FiftyOne',
  'sim.queued': 'Queued',
  'sim.embedding': 'Reading {done} of {total}',
  'sim.phase.environment': 'Preparing',
  'sim.phase.map': 'Building the map',
  'sim.failed': 'Failed: {error}',
  'sim.interrupted': 'closed',
  'sim.cancelled': 'Cancelled',
  'sim.summary_one': '{n} image; groups: {groups} ({method})', 'sim.summary_other': '{n} images; groups: {groups} ({method})',
  'sim.method.tsne': 't-SNE',
  'sim.outdated': 'Outdated',
  'sim.group': 'Group {n}',
  'sim.images_n_one': '{n} image',
  'sim.images_n_other': '{n} images',
  'sim.map_label_sample_one': 'Map of {n} image, a sample of {shown}', 'sim.map_label_sample_other': 'Map of {n} images, a sample of {shown}', 'sim.map_label_one': 'Map of {n} image', 'sim.map_label_other': 'Map of {n} images',
  'sim.too_few': 'Needs {min} images, has {n}',
  'sim.install_title': 'Install PyTorch for the map?',
  'sim.model_label': 'Model',
  'sim.model_option': '{label} ({licence}, ~{size} MB)',
  'sim.model_licence': 'Licence of the weights: {licence}.',
  'sim.model_source.torchvision': 'From torchvision.',
  'sim.model_source.huggingface': '{checkpoint} from Hugging Face ({size} MB).',
  'sim.model_replaces': 'Made with {old}: {new} replaces it.',
  'sim.model_used': 'Embeddings by {model}.',
  'sim.install_confirm': 'Install and compute',
  'tr.packages_note': 'This computer still needs: {list}.',
  'tr.device_label': 'Device',
  'common.cancel': 'Cancel',
  'sim.no_group': 'No group',
  'sim.regroup': 'Regroup',
  'sim.regroup.title': 'Regroup the map',
  'sim.regroup.auto': 'Automatic',
  'sim.regroup.auto.help': 'the map chooses',
  'sim.regroup.kmeans': 'Number of groups',
  'sim.regroup.kmeans.help': 'you say how many',
  'sim.regroup.hdbscan': 'Groups of any size',
  'sim.regroup.hdbscan.help': 'some images may stay without a group',
  'sim.regroup.groups': 'Groups',
  'sim.regroup.min_size': 'Smallest group',
  'sim.regroup.noise_hint': 'Images outside every group are shown as no group.',
  'sim.regroup.groups_invalid': 'Groups: whole number from 2 to {max}',
  'sim.regroup.min_size_invalid': 'Smallest group: whole number, at least {min}',
  'sim.regroup.start': 'Start regrouping',
  'sim.regroup.started': 'Regrouping queued',
  'sim.regroup.cancel': 'Cancel regrouping',
  'sim.regroup.wait': 'Wait for the map to finish',
  'sim.regroup.done.kmeans': '{groups} groups asked for',
  'sim.regroup.done.hdbscan': 'Free size, smallest {min_size}, {noise} without group',
  'sim.cluster.queued': 'Regrouping queued',
  'sim.cluster.running': 'Regrouping',
  'sim.cluster.failed': 'Not regrouped: {error}',
  'sim.cluster.cancelled': 'Regrouping cancelled',
  'error.clustering_running': 'The map is already being regrouped.',
  'error.cluster_groups_range': 'The number of groups goes from {min} to {max}.',
  'error.similarity_running': 'The similarity map is already being computed.',
}, 'en');

const READY = { packages: ['torch'], missing: [], install_needed: false, devices: ['auto', 'cpu', 'cuda:0'], images: 9, min_images: 5 };

/** Runs fn with the API answering `body` (the requirements answer `reqs`); returns the [method, url, body] asked. */
/** What the server answers for the map: the points count and version, and no points with `?points=0` (#814). */
function asServer(body, url, opts) {
  if (!body.points || (opts && opts.method === 'POST')) return body;
  const answer = { ...body, points_count: body.points.ids.length, points_version: body.version || 'v1' };
  if (url.endsWith('?points=0')) delete answer.points;
  return answer;
}

async function withApi(body, fn, reqs = READY, cluster = {}, refuse = null) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    asked.push([(opts && opts.method) || 'GET', url, opts && opts.body ? JSON.parse(opts.body) : undefined]);
    if (refuse && refuse.url === url && opts && opts.method === 'POST') return { ok: false, status: refuse.status, text: async () => JSON.stringify(refuse.body) };
    const answer = url.split('?')[0].endsWith('/requirements') ? reqs : url.endsWith('/clustering') ? cluster : asServer(body, url, opts);
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await fn(asked); } finally { globalThis.fetch = real; }
  return asked;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Polls until `ok()` holds: a fixed delay races with the request under CPU load. */
async function until(ok, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out waiting for the request');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('the status line follows the phase of the computation', () => {
  assert.equal(statusText({ status: 'queued' }), 'Queued');
  assert.equal(statusText({ status: 'running', phase: 'embedding', done: 2, total: 9 }), 'Reading 2 of 9');
  assert.equal(statusText({ status: 'running', phase: 'map' }), 'Building the map');
  assert.equal(statusText({ status: 'running' }), 'Preparing');
  assert.equal(statusText({ status: 'failed', error: 'interrupted' }), 'Failed: closed');
  assert.equal(statusText({ status: 'cancelled' }), 'Cancelled');
  assert.equal(statusText({ status: 'done' }), '');
});

/** A canvas that records what is drawn on it (jsdom has no 2-D context). */
function recordingCanvas() {
  const calls = [];
  const ctx = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]), set: (_, name, value) => { calls.push(['set', name, value]); return true; } });
  const canvas = document.createElement('canvas');
  canvas.getContext = () => ctx;
  return { canvas, calls };
}

test('the map is drawn on a canvas: one dot per image, coloured by group, y upwards', () => {
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, { xy: [[0, 0], [1, 1]], group: [0, 9] });
  canvas.remove();
  assert.equal(calls.filter((c) => c[0] === 'arc').length, 2);
  assert.equal(canvas.width, 400);
  assert.equal(calls.find((c) => c[0] === 'arc')[2], 392);   // y = 0 is at the bottom
  assert.deepEqual(mapPosition([1, 1], 400), [392, 8]);
  assert.equal(groupColour(GROUP_COLOURS), 'var(--group-1)');   // groups beyond the palette reuse the colours
  assert.equal(calls.filter((c) => c[0] === 'fill').length, 2);   // one fill per colour, not per dot
});

test('#865: the marked images are drawn last, larger, with a ring, and only those on the map', () => {
  const points = { ids: ['a', 'b', 'c'], xy: [[0, 0], [0.5, 0.5], [1, 1]], group: [0, 0, 1] };
  assert.deepEqual(markedPoints(points, new Set(['c', 'a', 'gone'])), [[0, 0], [1, 1]]);
  assert.deepEqual(markedPoints(points, new Set()), []);
  assert.deepEqual(markedPoints(points, null), []);
  assert.deepEqual(markedPoints(null, new Set(['a'])), []);
  const { canvas, calls } = recordingCanvas();
  document.body.append(canvas);
  drawMap(canvas, points, new Set(['b']));
  canvas.remove();
  assert.equal(calls.filter((c) => c[0] === 'arc').length, 4);   // three dots, then the marked one again on top
  const last = calls.filter((c) => c[0] === 'arc').at(-1);
  assert.deepEqual(last.slice(1, 3), [200, 200]);
  assert.ok(last[3] > calls.find((c) => c[0] === 'arc')[3], 'the marked dot is larger');
  assert.equal(calls.filter((c) => c[0] === 'stroke').length, 1);
});

test('a large map draws small squares, one fill colour at a time, and the canvas is labelled', () => {
  assert.deepEqual([dotRadius(10), dotRadius(5000), dotRadius(200000)], [4, 2, 1]);
  const { canvas, calls } = recordingCanvas();
  const xy = Array.from({ length: 30000 }, (_, i) => [(i % 100) / 100, (i % 77) / 77]);
  drawMap(canvas, { xy, group: xy.map((_, i) => (i % 3 === 0 ? -1 : 0)) });
  assert.equal(calls.filter((c) => c[0] === 'fillRect').length, MAP_DRAWN);   // a sample, still squares (#902)
  assert.equal(calls.filter((c) => c[0] === 'set' && c[1] === 'fillStyle').length, 2);
  const labelled = mapCanvas();
  labelled.show({ xy: [[0, 0], [1, 1]], group: [0, 0] });
  assert.equal(labelled.getAttribute('aria-label'), 'Map of 2 images');
  assert.equal(labelled.getAttribute('role'), 'img');
  drawMap(document.createElement('canvas'), null);   // no 2-D context (jsdom): nothing is drawn, nothing breaks
});

test('a finished map shows its summary, groups and actions', async () => {
  const state = {
    status: 'done', method: 'tsne', outdated: true,
    groups: [{ group: 0, size: 2, typical: 'a' }, { group: 1, size: 1, typical: 'c' }],
    points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0.1, 0.1], [1, 1]], group: [0, 0, 1] },
  };
  const block = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });
  const asked = await withApi(state, () => block.load());
  assert.deepEqual(asked.map((a) => a.slice(0, 2)), [
    ['GET', '/api/projects/3/curation/similarity/clustering'], ['GET', '/api/projects/3/curation/similarity?points=0'],
    ['GET', '/api/projects/3/curation/similarity'], ['GET', '/api/projects/3/curation/similarity/requirements']]);
  const text = block.node.textContent;
  assert.match(text, /3 images; groups: 2 \(t-SNE\)/);
  assert.match(text, /Outdated/);
  assert.match(text, /Group 1.*2 images/);
  assert.match(text, /Compute again/);
  assert.match(text, /Open in FiftyOne/);
  assert.equal(block.node.querySelectorAll('.sim-group img')[1].getAttribute('src'), '/api/projects/3/images/c/thumb');
});

test('without a map the block offers to compute it, and starting posts the request', async () => {
  const block = similarityBlock({ projectId: 3 });
  assert.match(block.node.textContent, /Compute map/);
  assert.doesNotMatch(block.node.textContent, /Open in FiftyOne/);
  const button = [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Compute map');
  const asked = await withApi({ status: 'queued' }, async () => { button.click(); await tick(); await tick(); });
  assert.deepEqual(asked[0].slice(0, 2), ['GET', '/api/projects/3/curation/similarity/requirements']);
  assert.deepEqual(asked[1], ['POST', '/api/projects/3/curation/similarity', { device: 'auto' }]);
  assert.match(block.node.textContent, /Queued/);
  assert.match(block.node.textContent, /Cancel/);
});

test('#664: the chosen device is sent, and too few images keep the button off', async () => {
  const block = similarityBlock({ projectId: 3 });
  await withApi({}, () => block.load());
  const select = block.node.querySelector('#sim-device');
  assert.deepEqual([...select.options].map((o) => o.value), ['auto', 'cpu', 'cuda:0']);
  select.value = 'cuda:0';
  select.dispatchEvent(new window.Event('change'));
  const button = [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Compute map');
  const asked = await withApi({ status: 'queued' }, async () => { button.click(); await tick(); await tick(); });
  assert.deepEqual(asked.at(-1), ['POST', '/api/projects/3/curation/similarity', { device: 'cuda:0' }]);

  const few = similarityBlock({ projectId: 4 });
  await withApi({}, () => few.load(), { ...READY, images: 2 });
  const off = [...few.node.querySelectorAll('button')].find((b) => b.textContent === 'Compute map');
  assert.equal(off.disabled, true);
  assert.match(few.node.textContent, /Needs 5 images, has 2/);
});

test('#664: the first map asks before installing PyTorch, and nothing starts when declined', async () => {
  const need = { ...READY, missing: ['torch', 'torchvision'], install_needed: true };
  for (const answer of ['ok', 'cancel']) {
    const block = similarityBlock({ projectId: 3 });
    const button = [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Compute map');
    const asked = await withApi({ status: 'queued' }, async () => {
      button.click();
      await tick(); await tick();
      const dialog = document.querySelector('dialog');
      assert.match(dialog.textContent, /This computer still needs: torch, torchvision\./);
      assert.match(dialog.textContent, /Install and compute/);
      dialog.close(answer);
      await tick(); await tick();
    }, need);
    const posted = asked.filter((a) => a[0] === 'POST');
    assert.equal(posted.length, answer === 'ok' ? 1 : 0);
  }
});

const DONE = {
  status: 'done', method: 'tsne',
  groups: [{ group: 0, size: 2, typical: 'a' }],
  points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0.1, 0.1], [1, 1]], group: [0, 0, -1] },
};
const button = (root, label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label);

test('#667: the images without a group have a neutral colour, a row of their own and are counted', async () => {
  assert.equal(groupColour(NO_GROUP), 'var(--group-none)');
  assert.equal(noiseCount(DONE.points), 1);
  assert.equal(noiseCount(null), 0);
  const seen = [];
  const block = similarityBlock({ projectId: 3, onMap: (m) => seen.push(m) });
  await withApi(DONE, () => block.load());
  assert.deepEqual(seen.at(-1), { ready: true, noise: 1, model: '', total: 3, clusters: [{ group: 0, size: 2, typical: 'a' }] });
  await withApi({ ...DONE, backbone: 'clip_vit_b32' }, () => block.load());
  assert.equal(seen.at(-1).model, 'clip_vit_b32');   // the text search depends on the model of the map (#624)
  const row = block.node.querySelector('.sim-nogroup');
  assert.match(row.textContent, /No group.*1 image/);
  assert.match(row.querySelector('.sim-swatch').getAttribute('style'), /--group-none/);
});

test('#667: the regroup button appears with a map, is off while the map computes, and Cancel replaces it while regrouping', async () => {
  const none = similarityBlock({ projectId: 3 });
  await withApi({}, () => none.load());
  assert.equal(button(none.node, 'Regroup'), undefined);  // no map: nothing to regroup

  const block = similarityBlock({ projectId: 3 });
  await withApi(DONE, () => block.load());
  assert.equal(button(block.node, 'Regroup').disabled, false);

  const busy = similarityBlock({ projectId: 3 });
  await withApi({ ...DONE, status: 'running' }, () => busy.load());
  assert.equal(button(busy.node, 'Regroup').disabled, true);
  assert.match(busy.node.textContent, /Wait for the map to finish/);

  const regrouping = similarityBlock({ projectId: 3 });
  const asked = await withApi(DONE, async () => {
    await regrouping.load();
    assert.equal(button(regrouping.node, 'Regroup'), undefined);
    assert.match(regrouping.node.textContent, /Regrouping/);
    button(regrouping.node, 'Cancel regrouping').click();
    await tick(); await tick();
  }, READY, { status: 'running', method: 'kmeans', groups: 4 });
  assert.ok(asked.some((a) => a[0] === 'POST' && a[1] === '/api/projects/3/curation/similarity/clustering/cancel'));
  assert.equal(clusterStatusText({ status: 'queued' }), 'Regrouping queued');
  assert.equal(clusterStatusText({ status: 'failed', error: 'interrupted' }), 'Not regrouped: closed');
  assert.equal(clusterStatusText({ status: 'cancelled' }), 'Regrouping cancelled');
  assert.equal(clusterStatusText({ status: 'done' }), '');
});

/** Opens the dialog of the block, runs `fn(dialog)` and returns the [method, url, body] asked.
 *  With `posted`, waits until the dialog has sent its POST before returning. */
async function inDialog(fn, { state = DONE, cluster = {}, refuse = null, posted = false } = {}) {
  const block = similarityBlock({ projectId: 3 });
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  document.getElementById('toasts').replaceChildren();
  return withApi(state, async (asked) => {
    await block.load();
    button(block.node, 'Regroup').click();
    const dialog = document.querySelector('dialog');
    await fn(dialog);
    if (posted) await until(() => asked.some((a) => a[0] === 'POST'));
    await tick(); await tick();
  }, READY, cluster, refuse);
}

/** The last POST asked: a GET made after it (a reload of the block) must not hide it. */
const lastPost = (asked) => asked.filter((a) => a[0] === 'POST').at(-1);

const choose = (dialog, method) => {
  const radio = dialog.querySelector(`input[name="rg-method"][value="${method}"]`);
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
};
const submit = (dialog) => dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));

test('#667: the dialog offers the three ways and sends the chosen one', async () => {
  const asked = await inDialog(async (dialog) => {
    assert.deepEqual([...dialog.querySelectorAll('input[type=radio]')].map((r) => r.value), ['auto', 'kmeans', 'hdbscan']);
    assert.equal(dialog.querySelector('input[value=auto]').checked, true);
    assert.equal(dialog.querySelector('#rg-groups'), null);   // the number is asked only for its method
    choose(dialog, 'kmeans');
    dialog.querySelector('#rg-groups').value = '3';
    submit(dialog);
  }, { posted: true });
  assert.deepEqual(lastPost(asked), ['POST', '/api/projects/3/curation/similarity/clustering', { method: 'kmeans', groups: 3, min_size: 5 }]);

  const hdb = await inDialog(async (dialog) => {
    choose(dialog, 'hdbscan');
    assert.match(dialog.textContent, /Images outside every group/);
    dialog.querySelector('#rg-size').value = '8';
    submit(dialog);
  }, { posted: true });
  assert.deepEqual(lastPost(hdb)[2], { method: 'hdbscan', groups: 0, min_size: 8 });

  const auto = await inDialog(async (dialog) => submit(dialog), { posted: true });
  assert.deepEqual(lastPost(auto)[2], { method: 'auto', groups: 0, min_size: 5 });
});

test('#667: the dialog refuses a number out of range before asking the server', async () => {
  const asked = await inDialog(async (dialog) => {
    choose(dialog, 'kmeans');
    for (const bad of ['1', '2,5', 'abc', '', '51']) {
      dialog.querySelector('#rg-groups').value = bad;
      submit(dialog);
      assert.equal(dialog.hasAttribute('open'), true, bad);
      assert.equal(dialog.querySelector('#rg-error').hidden, false, bad);
      assert.equal(dialog.querySelector('#rg-groups').getAttribute('aria-invalid'), 'true');
    }
    assert.match(dialog.querySelector('#rg-error').textContent, /from 2 to 3/);   // never more groups than the map has images
    choose(dialog, 'hdbscan');
    assert.equal(dialog.querySelector('#rg-error').hidden, true);
    dialog.querySelector('#rg-size').value = '1';
    submit(dialog);
    assert.match(dialog.querySelector('#rg-error').textContent, /at least 2/);
    dialog.close('cancel');
  });
  assert.equal(asked.filter((a) => a[0] === 'POST').length, 0);
});

test('#667: Cancel in the dialog sends nothing', async () => {
  const asked = await inDialog(async (dialog) => { button(dialog, 'Cancel').click(); });
  assert.equal(asked.filter((a) => a[0] === 'POST').length, 0);
  assert.equal(document.querySelector('dialog'), null);
});

test('#667: a refused regrouping shows the server error in plain words', async () => {
  for (const [status, code, text] of [
    [409, 'clustering_running', /already being regrouped/],
    [409, 'similarity_running', /already being computed/],
    [400, 'cluster_groups_range', /The number of groups goes from 2 to 50\./],
  ]) {
    const refuse = { url: '/api/projects/3/curation/similarity/clustering', status, body: { code, params: { min: 2, max: 50 } } };
    let seen = null;
    const asked = await inDialog(async (dialog) => {
      submit(dialog);
      await tick(); await tick();
      seen = document.getElementById('toasts').textContent;
    }, { refuse });
    assert.ok(asked.some((a) => a[0] === 'POST'));
    assert.match(seen, text);
  }
});

const MODELS = [
  { key: 'mobilenet_v3_small', label: 'MobileNetV3 small', source: 'torchvision', checkpoint: '', licence: 'BSD-3-Clause', size_mb: 10 },
  { key: 'dinov2_small', label: 'DINOv2 small', source: 'huggingface', checkpoint: 'facebook/dinov2-small', licence: 'Apache-2.0', size_mb: 90 },
];
const WITH_MODELS = { ...READY, models: MODELS, default_model: 'mobilenet_v3_small' };
const MAP = { status: 'done', method: 'tsne', backbone: 'mobilenet_v3_small', groups: [], points: { ids: ['a', 'b'], xy: [[0, 0], [1, 1]], group: [0, 0] } };

test('the model to use is the pick, else the map\'s own, else the default', () => {
  assert.equal(chosenModel(MODELS, 'dinov2_small', MAP, 'mobilenet_v3_small'), 'dinov2_small');
  assert.equal(chosenModel(MODELS, null, { backbone: 'dinov2_small' }, 'mobilenet_v3_small'), 'dinov2_small');
  assert.equal(chosenModel(MODELS, 'gone', { backbone: 'gone_too' }, 'mobilenet_v3_small'), 'mobilenet_v3_small');
  assert.equal(chosenModel(undefined, null, {}, undefined), undefined);
  assert.equal(modelLabel(MODELS, 'dinov2_small'), 'DINOv2 small');
  assert.equal(modelLabel(MODELS, 'old_model'), 'old_model');
  assert.equal(modelOptionText(MODELS[1]), 'DINOv2 small (Apache-2.0, ~90 MB)');
});

test('the model is chosen where the map is computed, with its licence, and the request carries it', async () => {
  const block = similarityBlock({ projectId: 3 });
  await withApi({}, () => block.load(), WITH_MODELS);
  const select = block.node.querySelector('#sim-model');
  assert.deepEqual([...select.options].map((o) => o.textContent), ['MobileNetV3 small (BSD-3-Clause, ~10 MB)', 'DINOv2 small (Apache-2.0, ~90 MB)']);
  assert.equal(select.value, 'mobilenet_v3_small');
  assert.match(block.node.textContent, /Licence of the weights: BSD-3-Clause/);
  const asked = await withApi({}, async () => { select.value = 'dinov2_small'; select.dispatchEvent(new window.Event('change')); await tick(); await tick(); }, WITH_MODELS);
  assert.deepEqual(asked[0].slice(0, 2), ['GET', '/api/projects/3/curation/similarity/requirements?model=dinov2_small']);   // its packages
  assert.match(block.node.textContent, /Licence of the weights: Apache-2\.0\. facebook\/dinov2-small from Hugging Face \(90 MB\)/);
  const start = [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Compute map');
  const posted = await withApi({ status: 'queued' }, async () => { start.click(); await tick(); await tick(); }, WITH_MODELS);
  assert.deepEqual(posted.find((a) => a[0] === 'POST')[2], { device: 'auto', model: 'dinov2_small' });
});

test('a map shows its model, and another choice says that it replaces the map', async () => {
  const block = similarityBlock({ projectId: 3 });
  await withApi(MAP, () => block.load(), WITH_MODELS);
  assert.match(block.node.textContent, /Embeddings by MobileNetV3 small\./);
  assert.doesNotMatch(block.node.textContent, /replaces it/);
  const select = block.node.querySelector('#sim-model');
  await withApi(MAP, async () => { select.value = 'dinov2_small'; select.dispatchEvent(new window.Event('change')); await tick(); await tick(); }, WITH_MODELS);
  assert.match(block.node.textContent, /Made with MobileNetV3 small: DINOv2 small replaces it\./);
});

test('#814: the points are read once per map; polling a running map asks for the state only', async () => {
  const block = similarityBlock({ projectId: 3 });
  const asked = await withApi(DONE, async () => { await block.load(); await block.load(); await block.load(); });
  const maps = asked.filter((a) => a[1].includes('/curation/similarity') && !a[1].includes('/clustering') && !a[1].endsWith('/requirements'));
  assert.equal(maps.filter((a) => a[1].endsWith('?points=0')).length, 3);   // the state, every time
  assert.equal(maps.filter((a) => !a[1].endsWith('?points=0')).length, 1);   // the points, once
  assert.equal(block.ready(), true);

  const running = { ...DONE, status: 'running', phase: 'map' };   // the old map stays while a new one is computed
  const during = await withApi(running, async () => { await block.load(); await block.load(); });
  assert.equal(during.filter((a) => a[1].endsWith('/curation/similarity')).length, 0);
  assert.match(block.node.textContent, /Building the map/);
  assert.equal(block.node.querySelectorAll('canvas').length, 1);

  const regrouped = { ...DONE, version: 'v2', points: { ...DONE.points, group: [1, 1, 1] } };   // a new version: read again
  const after = await withApi(regrouped, () => block.load());
  assert.equal(after.filter((a) => a[1].endsWith('/curation/similarity')).length, 1);
});

test('a map above MAP_DRAWN images draws an even sample of them, and says so to a screen reader (#902)', () => {
  const small = { xy: [[0, 0], [1, 1]], group: [0, 1] };
  assert.deepEqual(mapSample(small), { xy: small.xy, group: small.group });
  const xy = Array.from({ length: 10 }, (_, i) => [i, i]);
  const group = xy.map((_, i) => (i < 5 ? 0 : 1));
  const sample = mapSample({ xy, group }, 4);
  assert.deepEqual(sample.xy, [[0, 0], [2, 2], [5, 5], [7, 7]]);
  assert.deepEqual(sample.group, [0, 0, 1, 1]);   // each group keeps its share
  assert.deepEqual(mapSample(null), { xy: [], group: [] });
  const big = { xy: Array.from({ length: MAP_DRAWN + 1 }, () => [0, 0]), group: [] };
  assert.equal(mapSample(big).xy.length, MAP_DRAWN);
  const canvas = mapCanvas();
  canvas.show(big);
  assert.match(canvas.getAttribute('aria-label'), /sample/);
});
