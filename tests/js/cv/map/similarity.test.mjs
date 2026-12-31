import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, tick } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const kept = new Map();
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) }, configurable: true, writable: true });
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { this.returnValue = value || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { canDraw, chosenModel, clusterStatusText, isFresh, noiseCount, progressOf, secondsLeft, similarityBlock, statusText } = await import('../../../../src/activelabel/web/static/js/cv/map/similarity.js');
const { modelFacts, modelLabel } = await import('../../../../src/activelabel/web/static/js/cv/map/map_dialogs.js');
const { NO_GROUP, groupColour } = await import('../../../../src/activelabel/web/static/js/cv/map/map_canvas.js');

setMessages({
  'sel.bar': 'Selection', 'sel.count_one': '{n} selected', 'sel.count_other': '{n} selected', 'sel.view': 'View images', 'sel.clear': 'Clear', 'sel.clear_key': 'Clear (Esc)',
  'scope.cluster': 'Cluster {n}', 'scope.none': 'No group', 'scope.clusters': 'Clusters',
  'sim.title': 'Similarity map',
  'sim.compute': 'Compute map', 'sim.compute_start': 'Compute', 'sim.advanced': 'Advanced',
  'sim.empty': 'The map groups similar images.', 'sim.empty_note': 'Your images are not sent anywhere.', 'sim.empty_title': 'No map yet', 'sim.retry': 'Try again', 'sim.details': 'See details', 'common.loading': 'Loading',
  'sim.options': 'Map options', 'sim.about_licence': 'Licence of the model', 'sim.model_facts': '{licence} · ~{size} MB',
  'sim.recompute': 'Recompute',
  'sim.colour_by': 'Colour by', 'sim.colour.cluster': 'Cluster', 'sim.colour.annotated': 'Annotated × not', 'sim.colour.class': 'Class', 'sim.show_clusters': 'Show clusters', 'sim.clusters_hidden': 'Clusters hidden: draw a group on the clean map.',
  'sim.order_by': 'Order clusters by', 'sim.order.size': 'Size', 'sim.order.coverage': 'Lowest coverage', 'sim.order.mixed': 'Most mixed', 'sim.mixed': 'Mixed classes.', 'sim.top_of': 'Dominant class: {name} ({share} of the classes annotated).', 'sim.cov_none': 'no annotation', 'sim.cov_of_one': '{done} of {n} image annotated', 'sim.cov_of_other': '{done} of {n} images annotated',
  'sim.legend': 'Legend', 'sim.legend.annotated': 'Annotated', 'sim.legend.not_annotated': 'Not annotated', 'sim.legend.no_class': 'No class',
  'sim.cancel': 'Cancel',
  'sim.open_fo': 'FiftyOne ↗', 'sim.recompute_other': 'Compute with another model…', 'sim.fresh': 'The map is up to date.',
  'queue.waiting': 'Waiting', 'queue.position': 'Waiting · #{n}', 'sim.queued_why': 'another process runs first.',
  'sim.embedding': 'Reading {done} of {total}', 'sim.left': '{time} left', 'tr.est_min': '{m} min', 'tr.est_under_minute': 'under 1 min',
  'sim.phase.environment': 'Preparing',
  'sim.phase.map': 'Building the map',
  'sim.phase.weights': 'Downloading the weights', 'sim.phase.loading': 'Loading the model',
  'sim.weights_pct': 'Weights {pct}% ({done} of {total} MB)', 'sim.starting': 'Starting…',
  'sim.failed': 'Failed: {error}', 'error.sim_test_code': 'Translated text',
  'sim.interrupted': 'closed',
  'sim.cancelled': 'Cancelled',
  'sim.outdated': 'Outdated',
  'sim.provisional': 'Provisional map',
  'sim.group': 'Group {n}',
  'sim.images_n_one': '{n} image',
  'sim.images_n_other': '{n} images',
  'sim.map_label_sample_one': 'Map of {n} image, a sample of {shown}', 'sim.map_label_sample_other': 'Map of {n} images, a sample of {shown}', 'sim.map_label_one': 'Map of {n} image', 'sim.map_label_other': 'Map of {n} images',
  'sim.too_few': 'Needs {min} images, has {n}',
  'sim.install_title': 'Install {list} for the map?',
  'sim.model_label': 'Model',
  'sim.model_licence': 'Licence of the weights: {licence}.',
  'sim.model_source.torchvision': 'From torchvision.',
  'sim.model_source.huggingface': '{checkpoint} from Hugging Face ({size} MB).',
  'sim.model_replaces': 'Made with {old}: {new} replaces it.',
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
  'sim.cluster.running': 'Regrouping',
  'sim.cluster.failed': 'Not regrouped: {error}',
  'sim.cluster.cancelled': 'Regrouping cancelled',
  'error.clustering_running': 'The map is already being regrouped.',
  'error.cluster_groups_range': 'The number of groups goes from {min} to {max}.',
  'error.similarity_running': 'The similarity map is already being computed.',
  'sim.busy_map': 'A map is already being computed', 'sim.busy_regroup': 'The map is already being regrouped',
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
    const answer = url.split('?')[0].endsWith('/similarity/clusters') ? { clusters: body.stats || [] } : url.split('?')[0].endsWith('/similarity/marks') ? { points_version: body.version || 'v1', classes: ['cat', 'dog'], codes: [2, 3] } : url.split('?')[0].endsWith('/requirements') ? reqs : url.endsWith('/clustering') ? cluster
      : url.endsWith('/curation/groups') ? { groups: body.drawn || [] } : asServer(body, url, opts);
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await fn(asked); } finally { globalThis.fetch = real; }
  return asked;
}


/** Polls until `ok()` holds: a fixed delay races with the request under CPU load. */
async function until(ok, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out waiting for the request');
    await settle();
  }
}

test('#3698: the pace counts from the first image read, and a finished download is not a stuck 99%', () => {
  const started = new Date(Date.now() - 180000).toISOString();   // three minutes ago, mostly the download and the start of the worker
  const read_started = new Date(Date.now() - 10000).toISOString();   // the images began ten seconds ago
  assert.ok(Math.abs(secondsLeft({ started, read_started, done: 25, total: 100 }) - 30) < 2);
  assert.match(statusText({ status: 'running', phase: 'weights', done: 250000, total: 10000000 }), /^Weights 2% /);
  assert.equal(statusText({ status: 'running', phase: 'weights', done: 10000000, total: 10000000 }), 'Loading the model');
  assert.equal(statusText({ status: 'running', phase: 'weights', done: 9990000, total: 10000000 }), 'Weights 99% (10 of 10 MB)');
});

test('the status line follows the phase of the computation', () => {
  assert.equal(statusText({ status: 'queued' }), 'Waiting: another process runs first.');   // what holds it (#3990)
  assert.equal(statusText({ status: 'queued', queue_position: 2 }), 'Waiting · #2: another process runs first.');
  const started = new Date(Date.now() - 60000).toISOString();   // a minute ago, a quarter read: three minutes to go
  assert.ok(Math.abs(secondsLeft({ started, done: 25, total: 100 }) - 180) < 2);
  assert.equal(secondsLeft({ started, done: 0, total: 100 }), null);
  assert.match(statusText({ status: 'running', phase: 'embedding', started, done: 25, total: 100 }), /^Reading 25 of 100 · .+ left$/);
  assert.equal(statusText({ status: 'failed', error: 'English text', error_code: 'nope' }), 'Failed: English text');
  assert.equal(statusText({ status: 'failed', error: 'English text', error_code: 'sim_test_code', error_params: {} }), 'Failed: Translated text');
  assert.equal(statusText({ status: 'running', phase: 'embedding', done: 2, total: 9 }), 'Reading 2 of 9');
  assert.equal(statusText({ status: 'running', phase: 'map' }), 'Building the map');
  assert.equal(statusText({ status: 'running', phase: 'weights', done: 0, total: 0 }), 'Downloading the weights');   // #1736: not 'Reading 0 of 9'
  assert.equal(statusText({ status: 'running', phase: 'weights', done: 4_500_000, total: 9_000_000 }), 'Weights 50% (5 of 9 MB)');   // the bytes, not images (#3229)
  assert.equal(statusText({ status: 'running', phase: 'weights', done: 9_000_000, total: 9_000_000 }), 'Loading the model');   // all the bytes are there: the network loads before the first image (#3698)
  assert.equal(statusText({ status: 'running', phase: 'weights', done: 36_079, total: 90_000_000 }), 'Downloading the weights');   // the worker still starting: no "0%" for a minute
  assert.equal(statusText({ status: 'running', phase: 'embedding', started: new Date(Date.now() - 60_000).toISOString(), done: 9, total: 9 }), 'Reading 9 of 9');   // all read: no time left
  assert.equal(statusText({ status: 'running' }), 'Preparing');
  assert.equal(statusText({ status: 'failed', error: 'interrupted' }), 'Failed: closed');
  assert.equal(statusText({ status: 'cancelled' }), 'Cancelled');
  assert.equal(statusText({ status: 'done' }), '');
});

test('a finished map shows its bar, groups and the lists', async () => {
  const state = {
    status: 'done', method: 'tsne', outdated: true,
    groups: [{ group: 0, size: 2, typical: 'a' }, { group: 1, size: 1, typical: 'c' }],
    points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0.1, 0.1], [1, 1]], group: [0, 0, 1] },
  };
  const block = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });
  const asked = await withApi(state, () => block.load());
  assert.deepEqual(asked.map((a) => a.slice(0, 2)), [
    ['GET', '/api/projects/3/curation/similarity/requirements'],   // the first read asks for the packages, the grouping and the state at once, then the points, then what hangs on them at once (#2440)
    ['GET', '/api/projects/3/curation/similarity/clustering'], ['GET', '/api/projects/3/curation/similarity?points=0'],
    ['GET', '/api/projects/3/curation/similarity'], ['GET', '/api/projects/3/curation/similarity/clusters'], ['GET', '/api/projects/3/curation/groups']]);
  const text = block.node.textContent;
  assert.match(text, /Outdated/);
  assert.match(text, /Cluster 1\s*2/);
  assert.match(text, /Map options/);   // Recompute is in it (#3987)
  assert.doesNotMatch(text, /FiftyOne ↗/);   // in Map options (#3987)
  assert.doesNotMatch(text, /Similarity map|groups: 2/);   // no title, no explaining paragraph (#1398)
  assert.equal(block.node.firstElementChild.className, 'map-bar');   // the bar is the first thing above the map
  assert.equal(block.node.querySelectorAll('.sim-row-thumb')[1].getAttribute('src'), '/api/projects/3/images/c/thumb');
});

test('#1294: a provisional map says so, in place of the outdated note', async () => {
  const state = {
    status: 'running', method: 'pca', outdated: true, provisional: true, groups: [],
    points: { ids: ['a', 'b'], xy: [[0, 0], [1, 1]], group: [-1, -1] },
  };
  const block = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });
  await withApi(state, () => block.load());
  assert.match(block.node.textContent, /Provisional map/);
  assert.doesNotMatch(block.node.textContent, /Outdated/);
});

test('#1535: a provisional map lists no clusters, reads no coverage and reports none to the step', async () => {
  const state = {
    status: 'done', method: 'pca', outdated: true, provisional: true, groups: [],
    points: { ids: ['a', 'b'], xy: [[0, 0], [1, 1]], group: [-1, -1] },
  };
  const told = [];
  const block = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() }, onMap: (m) => told.push(m) });
  const asked = await withApi(state, () => block.load());
  assert.equal(block.node.querySelector('.sim-row'), null, 'no row: "No group" would count every image');
  assert.doesNotMatch(block.node.textContent, /No group/);
  assert.ok(!asked.some(([, url]) => url.includes('/similarity/clusters')), 'no coverage of clusters that are not there');
  assert.deepEqual([told.at(-1).noise, told.at(-1).clusters], [0, []]);
});

/** Loads the block, opens its "Compute map" dialog with the button of the panel and returns the dialog. */
async function openCompute(block, reqs = READY, state = {}, label = 'Compute map') {
  await withApi(state, () => block.load(), reqs);
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  (button(block.node, label) || option(block.node, label)).click();
  await until(() => document.querySelector('dialog'));
  return document.querySelector('dialog');
}
const startBtn = (dialog) => button(dialog, 'Compute');

test('#1398: without a map the panel says what the map is and offers its button, a plain one beside the primary of Curation (#3973)', async () => {
  const block = similarityBlock({ projectId: 3 });
  assert.match(block.node.textContent, /Loading/);   // nothing to offer before the first read
  assert.equal(button(block.node, 'Compute map'), undefined);
  await withApi({}, () => block.load());
  assert.match(block.node.textContent, /The map groups similar images\./);
  assert.match(block.node.querySelector('.sim-empty-note').textContent, /not sent anywhere/, '#2251: the images stay here, the licence comes first');
  assert.equal(block.node.querySelector('.sim-empty .ds-empty-title').textContent, 'No map yet', '#2636: the empty map has a title');
  assert.equal(button(block.node, 'Compute map').classList.contains('primary'), false);
  assert.equal(block.node.querySelector('.map-bar'), null);
  assert.doesNotMatch(block.node.textContent, /FiftyOne|Regroup/);
});

test('#1398: Compute map opens the dialog, and its button posts the request', async () => {
  const block = similarityBlock({ projectId: 3 });
  const dialog = await openCompute(block);
  assert.equal(dialog.className, 'dialog map-compute');
  assert.match(dialog.textContent, /Device/);
  const asked = await withApi({ status: 'queued' }, async () => { startBtn(dialog).click(); await until(() => !document.querySelector('dialog')); await tick(); await tick(); });
  assert.deepEqual(asked.at(-1).slice(0, 2), ['POST', '/api/projects/3/curation/similarity']);
  assert.match(block.node.textContent, /Waiting/);
  assert.ok(button(block.node, 'Cancel'));
});

test('the "Map queued" message goes when the map starts to run, or when the step changes', async () => {
  const toasts = () => document.getElementById('toasts').textContent;
  for (const leave of ['runs', 'hashchange']) {
    document.getElementById('toasts').replaceChildren();
    const block = similarityBlock({ projectId: 3 });
    const dialog = await openCompute(block);
    const body = { status: 'queued' };
    await withApi(body, async () => {
      startBtn(dialog).click(); await until(() => !document.querySelector('dialog')); await tick(); await tick();
      assert.match(toasts(), /sim\.started/, 'queued: the message is up');
      if (leave === 'runs') { body.status = 'running'; await block.load(); } else window.dispatchEvent(new window.Event('hashchange'));
      assert.equal(toasts(), '', `the message is gone (${leave})`);
    });
  }
});

test('#1398: Cancel in the compute dialog asks nothing and gives the focus back', async () => {
  const block = similarityBlock({ projectId: 3 });
  document.body.appendChild(block.node);
  const dialog = await openCompute(block);
  const asked = await withApi({}, async () => { button(dialog, 'Cancel').click(); await tick(); await tick(); });
  assert.equal(asked.filter((a) => a[0] === 'POST').length, 0);
  assert.equal(document.querySelector('dialog'), null);
  assert.equal(document.activeElement, block.node.querySelector('#sim-compute'));
  block.node.remove();
});

test('#664: the chosen device is sent, and too few images keep the button off', async () => {
  const block = similarityBlock({ projectId: 3 });
  const dialog = await openCompute(block);
  const select = dialog.querySelector('#sim-device');
  assert.deepEqual([...select.options].map((o) => o.value), ['auto', 'cpu', 'cuda:0']);
  select.value = 'cuda:0';
  const asked = await withApi({ status: 'queued' }, async () => { startBtn(dialog).click(); await until(() => !document.querySelector('dialog')); await tick(); await tick(); });
  assert.deepEqual(asked.at(-1), ['POST', '/api/projects/3/curation/similarity', { device: 'cuda:0', grouping: { method: 'auto', groups: 0, min_size: 5 } }]);

  const few = similarityBlock({ projectId: 4 });
  await withApi({}, () => few.load(), { ...READY, images: 2 });
  assert.equal(button(few.node, 'Compute map').disabled, true);
  assert.match(few.node.textContent, /Needs 5 images, has 2/);
});

test('#664: the first map asks before installing PyTorch, and nothing starts when declined', async () => {
  const need = { ...READY, missing: ['torch', 'torchvision'], install_needed: true };
  for (const answer of ['ok', 'cancel']) {
    const block = similarityBlock({ projectId: 3 });
    const dialog = await openCompute(block, need);
    const asked = await withApi({ status: 'queued' }, async () => {
      startBtn(dialog).click();
      await until(() => document.querySelector('dialog') && /Install and compute/.test(document.querySelector('dialog').textContent));
      const confirm = document.querySelector('dialog');
      assert.match(confirm.textContent, /This computer still needs: torch, torchvision\./);
      assert.match(confirm.textContent, /Install torch, torchvision for the map\?/);   // #1736: the title names what is missing
      confirm.close(answer);
      await tick(); await tick();
    }, need);
    const posted = asked.filter((a) => a[0] === 'POST');
    assert.equal(posted.length, answer === 'ok' ? 1 : 0);
  }
});

test('#1398, #1505: the grouping under Advanced is closed at first and goes in the request to compute', async () => {
  const block = similarityBlock({ projectId: 3 });
  const dialog = await openCompute(block);
  const advanced = dialog.querySelector('details.sim-advanced');
  assert.equal(advanced.open, false);
  assert.deepEqual([...advanced.querySelectorAll('input[type=radio]')].map((r) => r.value), ['auto', 'kmeans', 'hdbscan']);
  const radio = advanced.querySelector('input[value=kmeans]');
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
  dialog.querySelector('#rg-groups').value = '1';
  dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(advanced.open, true);   // the error is shown where it is
  assert.match(dialog.querySelector('#rg-error').textContent, /from 2 to 9/);
  assert.equal(dialog.open || dialog.hasAttribute('open'), true);
  dialog.querySelector('#rg-groups').value = '3';
  const asked = await withApi({ status: 'queued' }, async () => { startBtn(dialog).click(); await until(() => !document.querySelector('dialog')); await tick(); await tick(); });
  const posts = asked.filter((a) => a[0] === 'POST');
  assert.equal(posts.length, 1);   // one request: the grouping goes with it, nothing is asked once the map is done
  assert.equal(posts[0][1], '/api/projects/3/curation/similarity');
  assert.deepEqual(posts[0][2].grouping, { method: 'kmeans', groups: 3, min_size: 5 });
  const after = await withApi({ ...DONE, groups: [{ group: 0, size: 2, typical: 'a' }] }, () => block.load());
  assert.equal(after.filter((a) => a[0] === 'POST').length, 0);
});

test('#1398: a failed computation shows the error with Try again and a link to the details', async () => {
  const block = similarityBlock({ projectId: 3 });
  await withApi({ status: 'failed', error: 'interrupted' }, () => block.load());
  assert.match(block.node.textContent, /Failed: closed/);
  assert.ok(button(block.node, 'Try again'));
  assert.equal(block.node.querySelector('a[href="/activity"]').textContent, 'See details');
  assert.equal(button(block.node, 'Compute map'), undefined);
});

test('#1398: while it computes without a map, the panel shows where it is and Cancel', async () => {
  const block = similarityBlock({ projectId: 3 });
  const asked = await withApi({ status: 'running', phase: 'embedding', done: 2, total: 9, job: 'j7' }, async () => {
    await block.load();
    assert.match(block.node.textContent, /Reading 2 of 9/);
    assert.equal(button(block.node, 'Compute map'), undefined);
    button(block.node, 'Cancel').click();
    await tick(); await tick();
  });
  assert.ok(asked.some((a) => a[0] === 'POST' && a[1] === '/api/jobs/j7/cancel'));
});

const DONE = {
  status: 'done', method: 'tsne',
  groups: [{ group: 0, size: 2, typical: 'a' }],
  points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0.1, 0.1], [1, 1]], group: [0, 0, -1] },
};
const button = (root, label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label);
/* Recompute and Regroup are items of Map options (#3987): opens the menu and gives the item, `disabled` as a button has it */
const option = (root, label) => {
  const trigger = root.querySelector('#sim-options');
  if (!trigger) return undefined;
  if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
  const item = [...root.querySelectorAll('[role=menuitem]')].find((x) => x.querySelector('.menu-label').textContent === label);
  return item && { disabled: item.getAttribute('aria-disabled') === 'true', click: () => item.click() };
};

test('#667: the images without a group have a neutral colour, a row of their own and are counted', async () => {
  assert.equal(groupColour(NO_GROUP), 'var(--group-none)');
  assert.equal(noiseCount(DONE.points), 1);
  assert.equal(noiseCount(null), 0);
  const seen = [];
  const block = similarityBlock({ projectId: 3, onMap: (m) => seen.push(m) });
  await withApi(DONE, () => block.load());
  assert.deepEqual(seen.at(-1), { loaded: true, ready: true, noise: 1, model: '', version: '', total: 3, clusters: [{ group: 0, size: 2 }], drawn: [] });
  await withApi({ ...DONE, backbone: 'clip_vit_b32' }, () => block.load());
  assert.equal(seen.at(-1).model, 'clip_vit_b32');   // the text search depends on the model of the map (#624)
  const row = block.node.querySelector('.sim-row[data-scope="none"]');
  assert.match(row.textContent, /No group\s*1/);
  assert.equal(row.querySelector('button').getAttribute('aria-label'), 'No group, 1 image');
  assert.ok(row.querySelector('.sim-swatch').classList.contains('is-hollow'));   // the neutral ring of the images without a group
});

test('#667: the regroup button appears with a map, is off while the map computes, and Cancel replaces it while regrouping', async () => {
  const none = similarityBlock({ projectId: 3 });
  await withApi({}, () => none.load());
  assert.equal(option(none.node, 'Regroup'), undefined);  // no map: nothing to regroup

  const block = similarityBlock({ projectId: 3 });
  await withApi(DONE, () => block.load());
  assert.equal(option(block.node, 'Regroup').disabled, false);

  const busy = similarityBlock({ projectId: 3 });
  await withApi({ ...DONE, status: 'running' }, () => busy.load());
  assert.equal(option(busy.node, 'Regroup').disabled, true);
  assert.match(busy.node.textContent, /Wait for the map to finish/);

  const regrouping = similarityBlock({ projectId: 3 });
  const asked = await withApi(DONE, async () => {
    await regrouping.load();
    assert.equal(option(regrouping.node, 'Regroup').disabled, true);   // the bar stays; the cancel is on the progress line
    assert.match(regrouping.node.textContent, /Regrouping/);
    button(regrouping.node, 'Cancel regrouping').click();
    await tick(); await tick();
  }, READY, { status: 'running', method: 'kmeans', groups: 4, job: 'j8' });
  assert.ok(asked.some((a) => a[0] === 'POST' && a[1] === '/api/jobs/j8/cancel'));
  assert.equal(clusterStatusText({ status: 'queued', position: 2 }), 'Waiting · #2');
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
    option(block.node, 'Regroup').click();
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
  assert.equal(modelFacts(MODELS[1]), 'Apache-2.0 · ~90 MB');
});

test('the model is chosen in the dialog, with its licence and size, and the request carries it', async () => {
  const block = similarityBlock({ projectId: 3 });
  const dialog = await openCompute(block, WITH_MODELS);
  const rows = [...dialog.querySelectorAll('.sim-model-row')];
  assert.deepEqual(rows.map((r) => r.textContent), ['MobileNetV3 smallBSD-3-Clause · ~10 MB', 'DINOv2 smallApache-2.0 · ~90 MB']);
  assert.equal(dialog.querySelector('input[name="sim-model"]:checked').value, 'mobilenet_v3_small');
  assert.match(dialog.querySelector('#sim-model-note').textContent, /From torchvision/);
  const radio = dialog.querySelector('input[value="dinov2_small"]');
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
  assert.match(dialog.querySelector('#sim-model-note').textContent, /facebook\/dinov2-small from Hugging Face \(90 MB\)/);
  const asked = await withApi({ status: 'queued' }, async () => { startBtn(dialog).click(); await until(() => !document.querySelector('dialog')); await tick(); await tick(); }, WITH_MODELS);
  assert.deepEqual(asked[0].slice(0, 2), ['GET', '/api/projects/3/curation/similarity/requirements?model=dinov2_small']);   // its packages
  assert.deepEqual(asked.find((a) => a[0] === 'POST')[2], { device: 'auto', model: 'dinov2_small', grouping: { method: 'auto', groups: 0, min_size: 5 } });
});

test('#3987: Map options shows the model of the map with its date, the grouping and the licence, above Recompute and Regroup', async () => {
  const block = similarityBlock({ projectId: 3 });
  await withApi({ ...MAP, finished: '2026-12-13T14:05:00' }, () => block.load(), WITH_MODELS);
  const bar = block.node.querySelector('.map-bar');
  assert.deepEqual([...bar.querySelectorAll('.map-bar-end > .btn')].map((b) => b.textContent), []);
  assert.equal(bar.querySelector('.map-bar-about'), null, 'no line of text under the bar');
  bar.querySelector('#sim-options').click();
  const lines = bar.querySelector('.menu-head').textContent.split('\n');
  assert.match(lines[0], /^sim.about_model: MobileNetV3 small · Dec 13, 2026, 2:05 PM$/);
  assert.match(lines.at(-1), /^Licence of the weights: BSD-3-Clause$/);
  assert.deepEqual([...bar.querySelectorAll('[role=menuitem] .menu-label')].map((x) => x.textContent), ['Recompute', 'Compute with another model…', 'Regroup', 'FiftyOne ↗']);
  bar.querySelector('#sim-options').click();
  assert.doesNotMatch(block.node.textContent, /Embeddings by|Similarity map/);   // no paragraph about the license or the model
});

test('#3987: a map is up to date when it is finished, whole and made from the images and the model of now', () => {
  assert.equal(isFresh({ status: 'done' }), true);
  assert.equal(isFresh({ status: 'done', outdated: true }), false);
  assert.equal(isFresh({ status: 'done', provisional: true }), false);
  assert.equal(isFresh({ status: 'done', left: 3 }), false);
  assert.equal(isFresh({ status: 'running' }), false);
});

test('#1398: another choice in the dialog says that it replaces the map', async () => {
  const block = similarityBlock({ projectId: 3 });
  const dialog = await openCompute(block, WITH_MODELS, MAP, 'Compute with another model…');   // the map is up to date: Recompute is off (#3987)
  assert.doesNotMatch(dialog.querySelector('#sim-model-note').textContent, /replaces it/);
  const radio = dialog.querySelector('input[value="dinov2_small"]');
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
  assert.match(dialog.querySelector('#sim-model-note').textContent, /Made with MobileNetV3 small: DINOv2 small replaces it\./);
});

test('#814: the points are read once per map; polling a running map asks for the state only', async () => {
  const block = similarityBlock({ projectId: 3 });
  const asked = await withApi(DONE, async () => { await block.load(); await block.load(); await block.load(); });
  const maps = asked.filter((a) => a[1].includes('/curation/similarity') && !a[1].includes('/clustering') && !a[1].endsWith('/clusters') && !a[1].endsWith('/requirements'));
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

test('#1289: the map is focusable, its keys pick through the step, and the scope of the step stands out', async () => {
  const picks = [];
  let scope = 'cluster:0';
  const block = similarityBlock({ projectId: 3, scope: () => scope, onScope: (s) => { picks.push(s); scope = s; } });
  await withApi(DONE, () => block.load());
  const canvas = block.node.querySelector('canvas');
  assert.equal(canvas.getAttribute('tabindex'), '0');
  assert.ok(canvas.closest('.sim-mapbox'));
  canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.deepEqual(picks, ['cluster:0', 'all']);
  block.refresh();   // drawing again with the scope of the step does not break without a 2-D context
});

test('#1403: "Colour by" is in the bar, kept per project; annotated and class read the marks and show a legend', async () => {
  kept.clear();
  const ctx = { openWhenDone: new Map(), project: { id: 3, task: 'detection', capabilities: CAPABILITIES.detection, classes: ['cat', 'dog'], class_colors: { cat: '#aabbcc' } } };
  const block = similarityBlock({ projectId: 3, ctx });
  const asked = await withApi(DONE, () => block.load());
  assert.equal(asked.some((a) => a[1].split('?')[0].endsWith('/similarity/marks')), false);   // the clusters need no marks
  const select = block.node.querySelector('#sim-colour-by');
  assert.deepEqual([...select.options].map((o) => o.value), ['cluster', 'annotated', 'class']);
  assert.equal(block.node.querySelector('.map-bar #sim-show-clusters').checked, true);
  assert.equal(block.node.querySelector('.map-legend').hidden, true);
  const later = await withApi(DONE, async () => {
    select.value = 'class';
    select.dispatchEvent(new window.Event('change'));
    await until(() => block.node.querySelector('.map-legend li'));
  });
  assert.ok(later.some((a) => a[1].split('?')[0].endsWith('/similarity/marks')));
  assert.equal(kept.get('al-map-colour:3'), 'class');
  assert.deepEqual([...block.node.querySelectorAll('.map-legend li')].map((li) => li.textContent), ['cat', 'dog', 'No class']);
  assert.equal(block.node.querySelector('.map-legend').hidden, false);
  const again = similarityBlock({ projectId: 3, ctx });   // remembered: opens colored by class
  await withApi(DONE, () => again.load());
  assert.equal(again.node.querySelector('#sim-colour-by').value, 'class');
  const regression = similarityBlock({ projectId: 4, ctx: { openWhenDone: new Map(), project: { id: 4, task: 'regression', capabilities: CAPABILITIES.regression, classes: ['x'] } } });
  await withApi(DONE, () => regression.load());
  assert.deepEqual([...regression.node.querySelectorAll('#sim-colour-by option')].map((o) => o.value), ['cluster', 'annotated']);
  kept.clear();
});

test('#3988: hiding the clusters takes their list, the scope select and "Colour by: Cluster" away; C brings them back, kept per project', async () => {
  kept.clear();
  const picks = [];
  let scope = 'cluster:0';
  const tools = document.createElement('div');
  tools.id = 'scope-tools';
  const block = similarityBlock({ projectId: 3, tools, scope: () => scope, onScope: (s) => { picks.push(s); scope = s; } });
  await withApi(DONE, () => block.load());
  assert.ok(block.node.querySelector('.sim-clusters'));
  assert.ok(block.node.querySelector('#scope-tools'));
  assert.equal(block.node.querySelector('#sim-clusters-hidden'), null);
  await withApi(DONE, async () => {
    const box = block.node.querySelector('#sim-show-clusters');
    box.checked = false;
    box.dispatchEvent(new window.Event('change'));
    await until(() => block.node.querySelector('#sim-clusters-hidden'));
  });
  assert.equal(kept.get('al-map-clusters:3'), 'off');
  assert.deepEqual(picks, ['all']);   // the cluster in use is let go
  assert.equal(block.node.querySelector('.sim-clusters'), null);
  assert.equal(block.node.querySelector('#scope-tools'), null);
  assert.deepEqual([...block.node.querySelectorAll('#sim-colour-by option')].map((o) => o.value), ['annotated', 'class']);
  assert.ok(block.node.querySelector('.sim-drawn, .sim-lists'));   // the drawn groups stay
  const canvas = block.node.querySelector('canvas');
  document.body.append(block.node);
  canvas.focus();
  await withApi(DONE, async () => {
    canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'c', bubbles: true }));
    await until(() => block.node.querySelector('.sim-clusters'));
  });
  assert.equal(kept.get('al-map-clusters:3'), 'on');
  assert.equal(block.node.querySelector('#sim-clusters-hidden'), null);
  assert.equal(document.activeElement, canvas);   // the map keeps the focus for the next key
  block.node.remove();
  kept.clear();
});

test('#3989: images of a cluster, a finding or a search are saved as a group at once, with the suggested name and the next free color', async () => {
  const block = similarityBlock({ projectId: 3 });
  const asked = await withApi(DONE, async () => {
    await block.load();
    await block.saveIds(['a', 'b']);
  });
  const post = asked.find((a) => a[0] === 'POST' && a[1] === '/api/projects/3/curation/groups');
  assert.deepEqual(post[2], { name: 'groups.suggest', color_index: 0, ids: ['a', 'b'] });   // "Group N" (map_draw suggestedName)
});

test('#1404: each cluster shows how much is annotated, and "Lowest coverage" puts the ones without annotation first', async () => {
  kept.clear();
  const map = {
    ...DONE, groups: [{ group: 0, size: 2, typical: 'a' }, { group: 1, size: 3, typical: 'c' }],
    points: { ids: ['a', 'b', 'c', 'd', 'e'], xy: [[0, 0], [0.1, 0.1], [1, 1], [1, 1.1], [1.1, 1]], group: [0, 0, 1, 1, 1] },
    stats: [{ group: 0, size: 2, labelled: 2, annotated: 1 }, { group: 1, size: 3, labelled: 0, annotated: 0 }],
  };
  const block = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });
  await withApi(map, () => block.load());
  const rows = () => [...block.node.querySelectorAll('.sim-rows')[0].querySelectorAll('.sim-row')];
  assert.deepEqual(rows().map((r) => r.dataset.scope), ['cluster:1', 'cluster:0']);   // by size: the largest first
  assert.equal(rows()[0].querySelector('.sim-row-none').textContent, 'no annotation');
  assert.equal(rows()[0].querySelector('.sim-cov-pct'), null, 'a badge instead of an empty meter (#2995)');
  assert.equal(rows()[1].querySelector('.sim-row-none'), null);
  assert.equal(rows()[1].querySelector('.sim-cov-pct').textContent, '100%');
  const select = block.node.querySelector('#sim-order');
  select.value = 'coverage';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(kept.get('al-map-order:3'), 'coverage');
  assert.deepEqual(rows().map((r) => r.dataset.scope), ['cluster:1', 'cluster:0']);   // the one without annotation first
  const again = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });   // remembered
  await withApi({ ...map, stats: [{ group: 0, size: 2, labelled: 0, annotated: 0 }, { group: 1, size: 3, labelled: 3, annotated: 1 }] }, () => again.load());
  assert.equal(again.node.querySelector('#sim-order').value, 'coverage');
  assert.deepEqual([...again.node.querySelectorAll('.sim-rows')[0].querySelectorAll('.sim-row')].map((r) => r.dataset.scope), ['cluster:0', 'cluster:1']);
  kept.clear();
});

test('#1412, #1740: "Most mixed" puts the cluster with two classes in equal parts before the pure one, marked as mixed', async () => {
  kept.clear();
  const map = {
    ...DONE, groups: [{ group: 0, size: 3, typical: 'a' }, { group: 1, size: 2, typical: 'd' }],
    points: { ids: ['a', 'b', 'c', 'd', 'e'], xy: [[0, 0], [0.1, 0.1], [0, 0.1], [1, 1], [1, 1.1]], group: [0, 0, 0, 1, 1] },
    stats: [{ group: 0, size: 3, labelled: 3, annotated: 1, bits: 0, top: { name: 'cat', share: 1 } }, { group: 1, size: 2, labelled: 2, annotated: 1, bits: 1, top: { name: 'cat', share: 0.5 } }],
  };
  const block = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });
  await withApi(map, () => block.load());
  const rows = () => [...block.node.querySelectorAll('.sim-rows')[0].querySelectorAll('.sim-row')];
  assert.deepEqual(rows().map((r) => r.dataset.scope), ['cluster:0', 'cluster:1']);   // by size
  const select = block.node.querySelector('#sim-order');
  assert.deepEqual([...select.options].map((o) => o.value), ['size', 'coverage', 'mixed']);
  select.value = 'mixed';
  select.dispatchEvent(new window.Event('change'));
  assert.deepEqual(rows().map((r) => r.dataset.scope), ['cluster:1', 'cluster:0']);
  assert.ok(rows()[0].querySelector('.sim-row-top.is-mixed'));
  assert.equal(rows()[1].querySelector('.sim-row-top.is-mixed'), null);
  assert.equal(rows()[1].querySelector('.sim-row-top').textContent, 'cat');
  kept.clear();
});

test('#1409, #3975: selectIds makes the images of a round the selection, the page hears the ones the map has, and clearing ends it', async () => {
  const told = [];
  const block = similarityBlock({ projectId: 3, onMapSelection: (n, ids) => told.push([n, ids]) });
  await withApi(DONE, () => block.load());
  assert.equal(block.selectIds(['a', 'c', 'zzz']), 2);
  assert.ok(block.selected());
  assert.deepEqual(told.at(-1), [2, ['a', 'c']]);
  assert.equal(block.node.querySelector('#sim-selbar'), null, 'the map has no bar of its own: Curation draws the actions');
  assert.equal(block.canSave(), false, 'a round has no outline to save');
  assert.equal(block.saveSelection(), false);
  block.clearSelection();
  assert.deepEqual(told.at(-1), [0, []]);
  assert.ok(!block.selected());
  assert.equal(block.selectIds(['zzz']), 0);
  assert.ok(!block.selected());
});

test('#1629: while the map regroups, the lists show it is busy and nothing new is started', async () => {
  const block = similarityBlock({ projectId: 3 });
  const asked = await withApi(DONE, async () => {
    await block.load();
    document.getElementById('toasts').replaceChildren();
    assert.equal(block.node.querySelector('.sim-lists').hasAttribute('inert'), false);
  });
  const running = { status: 'running' };
  const again = await withApi(DONE, async (calls) => {
    await block.load();
    await until(() => block.node.querySelector('#sim-progress'));
    assert.equal(block.node.querySelector('.sim-lists').getAttribute('aria-busy'), 'true');
    assert.ok(block.node.querySelector('.sim-lists').hasAttribute('inert'));
    assert.match(block.node.querySelector('#sim-progress').textContent, /Regrouping/);
    assert.equal(block.node.textContent.split('Regrouping').length - 1, 1);   // #3640: the status is in the page once, the line is the live region
    assert.equal(block.node.querySelector('#sim-progress [role=status]').textContent, 'Regrouping');
    assert.equal(option(block.node, 'Regroup').disabled, true);
    assert.equal(option(block.node, 'Recompute').disabled, true);
    block.compute(block.node.querySelector('#sim-options'));   // the second "Compute map" of the step
    await tick();
    assert.match(document.getElementById('toasts').textContent, /already being regrouped/);
    assert.equal(calls.filter((a) => a[0] === 'POST').length, 0);
  }, READY, running);
  assert.ok(asked.length && again.length);
});

test('#1629: a running map refuses another start with a message; a 409 from the server says the same', async () => {
  const block = similarityBlock({ projectId: 3 });
  await withApi({ ...DONE, status: 'running', phase: 'map' }, async (calls) => {
    await block.load();
    document.getElementById('toasts').replaceChildren();
    block.compute(block.node.querySelector('#sim-options'));
    await tick();
    assert.match(document.getElementById('toasts').textContent, /already being computed/);
    assert.equal(calls.filter((a) => a[0] === 'POST').length, 0);
  });
  const idle = similarityBlock({ projectId: 3 });
  const refuse = { url: '/api/projects/3/curation/similarity', status: 409, body: { code: 'similarity_running', params: { job: 'j1', project: 3 } } };
  await withApi(DONE, async () => {
    await idle.load();
    document.getElementById('toasts').replaceChildren();
    // another tab started the map: this page's state is old, so the dialog opens and the server answers 409
    idle.compute(idle.node.querySelector('#sim-options'));
    await until(() => document.querySelector('dialog'));
    const dialog = document.querySelector('dialog');
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await until(() => document.getElementById('toasts').textContent.includes('already being computed'));
  }, READY, {}, refuse);
});

test('#3229: "Starting…" shows beside the button from the confirmation until the server answers', async () => {
  const block = similarityBlock({ projectId: 3 });
  document.body.appendChild(block.node);
  const dialog = await openCompute(block);
  await withApi({ status: 'queued' }, async () => {
    const answer = globalThis.fetch;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    globalThis.fetch = async (url, opts) => { if (opts && opts.method === 'POST') await gate; return answer(url, opts); };
    startBtn(dialog).click();
    await until(() => !document.querySelector('dialog'));
    await tick();
    assert.equal(block.node.querySelector('.sim-starting')?.textContent, 'Starting…');
    assert.equal(block.node.querySelector('#sim-compute').disabled, true);
    release();
    await until(() => !block.node.querySelector('.sim-starting'));
  });
  block.node.remove();
});

test('#3343: a model tried in the dialog and canceled leaves the map as it was, not outdated and provisional', async () => {
  const block = similarityBlock({ projectId: 3 });
  document.body.appendChild(block.node);
  await withApi(MAP, () => block.load(), WITH_MODELS);
  const opened = withApi(MAP, () => block.compute(block.node.querySelector('#sim-options'), 'dinov2_small'), WITH_MODELS);   // as "Recompute the map with OpenCLIP" of the text search
  await until(() => document.querySelector('dialog'));
  const dialog = document.querySelector('dialog');
  assert.equal(dialog.querySelector('input[name="sim-model"]:checked').value, 'dinov2_small');   // the dialog opens on the model asked for
  button(dialog, 'Cancel').click();
  await opened;
  const asked = await withApi(MAP, () => block.load(), WITH_MODELS);
  assert.ok(asked.length > 0);
  assert.ok(asked.every((a) => !a[1].includes('model=dinov2_small')), 'the next reads do not ask for the canceled model');
  block.node.remove();
});

test('#3399: drawing is allowed on the new map while it is published to FiftyOne, not while it is computed', () => {
  assert.equal(canDraw({ status: 'done' }), true);
  assert.equal(canDraw({ status: 'running', phase: 'map' }), false);
  assert.equal(canDraw({ status: 'running', phase: 'fiftyone' }), true);
  assert.equal(canDraw({ status: 'running', phase: 'fiftyone' }, { status: 'running' }), false, 'not while regrouping');
  assert.equal(canDraw({ status: 'done', provisional: true }), false);
});

test('#3437: a computation cut short that kept embeddings offers Resume with the images left, first', async () => {
  setMessages({
    'sim.resume_one': 'Resume ({n} image left)', 'sim.resume_other': 'Resume ({n} images left)', 'sim.resume_reason': 'Goes on',
    'sim.cancelled_kept': 'Canceled; kept', 'sim.interrupted_kept': 'Stopped with the app; kept', 'sim.compute': 'Compute map',
    'sim.empty_title': 'No map', 'sim.empty': 'Compute one', 'sim.empty_note': 'Stays here',
  }, 'en');
  const block = similarityBlock({ projectId: 3 });
  await withApi({ status: 'failed', error: 'interrupted', left: 4 }, () => block.load());
  assert.match(block.node.textContent, /Stopped with the app; kept/);
  assert.equal(block.node.querySelector('[role="alert"]'), null);   // not a failure: it goes on
  const resume = button(block.node, 'Resume (4 images left)');
  assert.equal(resume.className, 'btn primary small');
  assert.equal(button(block.node, 'Compute map').className, 'btn');
  const posted = (list) => list.some(([method, url]) => method === 'POST' && url === '/api/projects/3/curation/similarity/resume');
  await withApi({ status: 'queued', job: 'j' }, async (asked) => { resume.click(); await until(() => posted(asked)); await settle(); });
  assert.equal(button(block.node, 'Resume (4 images left)'), undefined);
  const cancelled = similarityBlock({ projectId: 3 });
  await withApi({ status: 'cancelled', left: 1 }, () => cancelled.load());
  assert.match(cancelled.node.textContent, /Canceled; kept/);
  assert.ok(button(cancelled.node, 'Resume (1 image left)'));
  const none = similarityBlock({ projectId: 3 });
  await withApi({ status: 'cancelled', left: 0 }, () => none.load());
  assert.equal(none.node.querySelector('#sim-resume'), null);
});

test('#3437: a recomputation cut short keeps the map and offers Resume beside it', async () => {
  setMessages({ 'sim.resume_other': 'Resume ({n} images left)', 'sim.cancelled_kept': 'Canceled; kept' }, 'en');
  const state = {
    status: 'cancelled', left: 2, method: 'tsne', groups: [{ group: 0, size: 2, typical: 'a' }],
    points: { ids: ['a', 'b'], xy: [[0, 0], [0.1, 0.1]], group: [0, 0] },
  };
  const block = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });
  await withApi(state, () => block.load());
  const note = block.node.querySelector('#sim-resume-note');
  assert.match(note.textContent, /Canceled; kept/);
  assert.equal(note.querySelector('button').textContent, 'Resume (2 images left)');
  assert.equal(note.querySelector('button').className, 'btn primary small');
});

test('#3969: a canceled recomputation shows one notice, the Resume one, under the outdated or provisional map', async () => {
  setMessages({ 'sim.resume_other': 'Resume ({n} images left)', 'sim.cancelled_kept': 'Canceled; kept', 'sim.outdated': 'Outdated', 'sim.provisional': 'Provisional map', 'groups.draw_reason': 'Compute to draw' }, 'en');
  const points = { ids: ['a', 'b'], xy: [[0, 0], [0.1, 0.1]], group: [0, 0] };
  const kept = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });
  await withApi({ status: 'cancelled', left: 2, outdated: true, method: 'tsne', groups: [{ group: 0, size: 2, typical: 'a' }], points }, () => kept.load());
  assert.equal(kept.node.querySelectorAll('.sim-note').length, 1);
  assert.doesNotMatch(kept.node.textContent, /Outdated/);
  const provisional = similarityBlock({ projectId: 3, ctx: { openWhenDone: new Map() } });
  await withApi({ status: 'cancelled', left: 2, outdated: true, provisional: true, method: 'pca', groups: [], points: { ...points, group: [-1, -1] } }, () => provisional.load());
  assert.equal(provisional.node.querySelectorAll('.sim-note').length, 1);
  assert.doesNotMatch(provisional.node.textContent.replace(provisional.node.querySelector('#sim-draw-reason').textContent, ''), /Provisional map/);
  assert.equal(provisional.node.querySelector('#sim-draw-reason').className, 'sr-only', 'the reason stays for the draw buttons, out of sight');
});

test('#3990: a running map has a bar, filled to the images read, moving without a count', () => {
  assert.equal(progressOf({ status: 'queued' }, 'x'), null, 'no bar in the queue: the line says why');
  assert.equal(progressOf({ status: 'done' }, 'x'), null);
  const reading = progressOf({ status: 'running', phase: 'embedding', done: 40, total: 200 }, 'Reading 40 of 200');
  assert.equal(reading.querySelector('[role=progressbar]').getAttribute('aria-valuenow'), '20');
  assert.equal(reading.querySelector('[role=progressbar]').getAttribute('aria-label'), 'Reading 40 of 200');
  assert.ok(!reading.classList.contains('indeterminate'));
  assert.ok(progressOf({ status: 'running', phase: 'map' }, 'x').classList.contains('indeterminate'), 'the layout has no count');
  assert.ok(progressOf({ status: 'running', phase: 'weights', done: 36_079, total: 90_000_000 }, 'x').classList.contains('indeterminate'), 'the worker still starting');
  assert.equal(progressOf({ status: 'running', phase: 'weights', done: 45_000_000, total: 90_000_000 }, 'x').querySelector('[role=progressbar]').getAttribute('aria-valuenow'), '50');
});
