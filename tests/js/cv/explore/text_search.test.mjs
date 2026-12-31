import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { COUNTS, filterText, gridQuery, percent, statusText, stillShown, textSearchBlock, unavailableText } = await import('../../../../src/activelabel/web/static/js/cv/explore/text_search.js');

setMessages({
  'ts.title': 'Text search',
  'ts.intro': 'Find images by text.',
  'ts.needs_map': 'Compute the map with OpenCLIP or SigLIP first.',
  'ts.needs_text_model': 'The map was made with {model}, which does not read text.',
  'ts.model_used': 'Model of the map: {model}.',
  'ts.search_title': 'Search by description',
  'ts.query_label': 'Describe the images',
  'ts.query_placeholder': 'a dog at night',
  'ts.query_hint': 'English works best.',
  'ts.count_label': 'Images',
  'ts.search': 'Search',
  'ts.cancel': 'Cancel',
  'error.text_query_empty': 'Type what the images should show.',
  'ts.started': 'Search queued.',
  'ts.search_done_one': '“{query}”: {n} image ranked.', 'ts.search_done_other': '“{query}”: {n} images ranked.',
  'ts.search_grid_one': '“{query}”: {n} of {total} images in the grid.', 'ts.search_grid_other': '“{query}”: {n} of {total} images in the grid.',
  'ts.show': 'Show in the grid',
  'ts.open_fo': 'Open in FiftyOne',
  'ts.filter_query': 'Best images for “{query}”',
  'ts.filter_class': 'Images suggested as {name}',
  'ts.filter_clear': 'Show all',
  'ts.zs_title': 'Classify without training',
  'ts.template_label': 'Sentence of each class',
  'ts.template_hint': '{} is the class name. Classes: {classes}.',
  'ts.zs_start': 'Classify',
  'ts.zs_started': 'Classification queued.',
  'ts.zs_done_one': '{n} image has a suggested class.', 'ts.zs_done_other': '{n} images have a suggested class.',
  'ts.zs_filter': 'Suggested class',
  'ts.zs_class_help': 'Mean confidence {confidence}',
  'ts.zs_apart': 'Kept apart from the annotations.',
  'ts.zs_needs_classes': 'Needs two classes.',
  'queue.waiting': 'Waiting', 'queue.position': 'Waiting · #{n}',
  'ts.phase.text': 'Reading the texts',
  'ts.phase.embedding': 'Embedding with {model}: {done} of {total}',
  'ts.backbone_label': 'Model', 'ts.backbone_of_map': '{model} (the map\'s)',
  'ts.backbone_first_one': 'The first search with {model} reads {n} image.', 'ts.backbone_first_other': 'The first search with {model} reads {n} images.',
  'ts.backbone_download': 'It downloads {mb} MB ({licence}).',
  'ts.phase.scoring': 'Comparing',
  'ts.phase.fiftyone': 'Sending to FiftyOne',
  'ts.search_failed': 'Search failed: {error}',
  'ts.zs_failed': 'Classification failed: {error}',
  'ts.interrupted': 'closed',
  'ts.cancelled': 'Cancelled',
  'ts.outdated': 'Made with another model.',
  'ts.fo_failed': 'FiftyOne: {error}',
  'error.text_environment_needed': 'The training environment lacks {missing}.',
  'ts.recompute': 'Recompute the map with OpenCLIP',
  'sim.compute': 'Compute map',
  'ts.map_queued': 'The map is queued.', 'ts.map_running': 'The map is being computed.',
  'sim.phase.embedding': 'Reading the images…', 'sim.details': 'See details',
  'ts.zs_diverging': 'Differs from the label ({n})',
  'ts.zs_diverging_help': 'The first to review.',
  'ts.filter_diverging': 'Suggestion differs from the label',
  'ts.zs_preannotate_one': 'Pre-annotate {n} image', 'ts.zs_preannotate_other': 'Pre-annotate {n} images',
  'ts.zs_preannotate_help': 'Labelled images do not change.',
  'ts.zs_preannotated_one': '{n} image pre-annotated.', 'ts.zs_preannotated_other': '{n} images pre-annotated.',
}, 'en');

const button = (root, label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label);
const READY = { ready: true, search_ready: true, reason: '', model: 'clip_vit_b32', label: 'OpenCLIP ViT-B/32', classes: ['cat', 'dog'], template: 'a photo of a {}.' };

/** Runs fn with the API answering `answer(method, url)` (or the refusal `refuse` to the POSTs); returns what was asked. */
async function withApi(answer, fn, refuse = null) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const method = (opts && opts.method) || 'GET';
    asked.push([method, url, opts && opts.body ? JSON.parse(opts.body) : undefined]);
    if (refuse && method === 'POST') return { ok: false, status: refuse.status, text: async () => JSON.stringify(refuse.body) };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer(method, url)) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('the status line follows the job', () => {
  assert.equal(statusText({ status: 'queued' }, 'search'), 'Waiting');
  assert.equal(statusText({ status: 'running', phase: 'scoring' }, 'search'), 'Comparing');
  assert.equal(statusText({ status: 'running' }, 'zs'), 'Reading the texts');
  assert.equal(statusText({ status: 'failed', error: 'interrupted' }, 'zs'), 'Classification failed: closed');
  assert.equal(statusText({ status: 'failed', error: 'boom' }, 'search'), 'Search failed: boom');
  assert.equal(statusText({ status: 'done' }, 'search'), '');
  assert.equal(statusText({}, 'search'), '');
});

test('the grid query of a search or of a class, and the confidence as a percentage', () => {
  assert.equal(gridQuery(null), null);
  assert.deepEqual(gridQuery({ textQuery: 'a dog', textCount: 48 }), { status: 'active', textQuery: 'a dog', textCount: 48 });
  assert.deepEqual(gridQuery({ zeroShot: 'cat' }), { status: 'active', zeroShot: 'cat' });
  assert.equal(percent(0.874), '87%');
  assert.ok(COUNTS.includes(48));
});

test('without a map of an image-text model the block says what to do', async () => {
  assert.equal(unavailableText(READY), '');
  assert.match(unavailableText({ ready: false, reason: 'similarity_map_needed' }), /OpenCLIP or SigLIP first/);
  assert.match(unavailableText({ ready: false, reason: 'text_model_needed', label: 'DINOv2 small' }), /made with DINOv2 small/);
  assert.match(unavailableText({ ready: false, reason: 'text_model_needed', label: '', model: '' }), /OpenCLIP or SigLIP first/, 'a provisional map has no model to name (#2955)');
  const block = textSearchBlock({ projectId: 3 });
  await withApi(() => ({ available: { ready: false, reason: 'text_model_needed', label: 'MobileNetV3 small', classes: [] }, search: {}, zero_shot: {} }), () => block.load());
  assert.match(block.node.textContent, /made with MobileNetV3 small, which does not read text/);
  assert.equal(button(block.node, 'Search'), undefined);
});

test('a search is posted, followed, and its result filters the grid', async () => {
  const filters = [];
  const block = textSearchBlock({ projectId: 3, onFilter: (q) => filters.push(q) });
  document.body.append(block.node, block.filterLine);   // a form submits only inside the page
  let state = { available: READY, search: {}, zero_shot: {} };
  const asked = await withApi((method) => (method === 'POST' ? { status: 'queued', asked: 'a dog' } : state), async () => {
    await block.load();
    const input = block.node.querySelector('#ts-query');
    assert.equal(input.getAttribute('placeholder'), 'a dog at night');
    assert.equal(block.node.querySelectorAll('p.muted').length, 1);   // the model is named in the text of the block (#1741)
    assert.match(block.node.querySelector('p.muted').textContent, /^Find images by text\. Model of the map: OpenCLIP/);
    assert.equal(button(block.node, 'Search').classList.contains('primary'), false);   // an optional tool: secondary
    input.value = 'a dog';
    input.dispatchEvent(new window.Event('input'));
    button(block.node, 'Search').click();
    await tick(); await tick();
    assert.match(block.node.textContent, /Waiting/);
    assert.equal(button(block.node, 'Search').disabled, true);
    state = { available: READY, search: { status: 'done', query: 'a dog', images: 9 }, zero_shot: {} };
    await block.load();
  });
  assert.deepEqual(asked.find((a) => a[0] === 'POST'), ['POST', '/api/projects/3/curation/text-search', { query: 'a dog', backbone: '' }]);
  assert.deepEqual(filters.at(-1), { status: 'active', textQuery: 'a dog', textCount: 48 });
  assert.match(block.node.textContent, /“a dog”: 9 images ranked\./);
  block.shown(5);   // the grid read the search, within the scope of the map (#1741)
  assert.match(block.node.textContent, /“a dog”: 5 of 9 images in the grid\./);
  assert.equal(block.filterLine.hidden, false);
  assert.match(block.filterLine.textContent, /Best images for “a dog”/);
  button(block.filterLine, 'Show all').click();
  assert.equal(filters.at(-1), null);
  assert.equal(block.filterLine.hidden, true);
  button(block.node, 'Show in the grid').click();
  assert.equal(filters.at(-1).textQuery, 'a dog');
  block.clear();   // the step chose another filter: no new request of the grid
  assert.equal(block.filter(), null);
  assert.equal(filters.at(-1).textQuery, 'a dog');
});

test('the search opened with a result shows it in the grid once, only while it is on screen (#3642)', async () => {
  const filters = [];
  let open = false;
  const block = textSearchBlock({ projectId: 3, onFilter: (q) => filters.push(q), isOpen: () => open });
  const state = { available: READY, search: { status: 'done', query: 'a dog', images: 9 }, zero_shot: {} };
  await withApi(() => state, () => block.load());
  assert.deepEqual(filters, [], 'another tab is open: its grid keeps the map');
  open = true;
  block.showLast();
  assert.deepEqual(filters, [{ status: 'active', textQuery: 'a dog', textCount: 48 }]);
  block.shown(9);
  assert.match(block.node.textContent, /“a dog”: 9 of 9 images in the grid\./);
  assert.equal(button(block.node, 'Show in the grid'), undefined);
  button(block.filterLine, 'Show all').click();
  block.showLast();
  await withApi(() => state, () => block.load());
  assert.equal(filters.at(-1), null, 'after Show all the result waits for a click');
});

test('an empty description is not sent', async () => {
  document.getElementById('toasts').replaceChildren();
  const block = textSearchBlock({ projectId: 3 });
  document.body.append(block.node);
  const asked = await withApi(() => ({ available: READY, search: {}, zero_shot: {} }), async () => {
    await block.load();
    button(block.node, 'Search').click();
    await tick();
  });
  assert.equal(asked.filter((a) => a[0] === 'POST').length, 0);
  assert.match(document.getElementById('toasts').textContent, /Type what the images should show/);
});

test('the zero-shot classification posts the template and its classes filter the grid', async () => {
  const filters = [];
  const block = textSearchBlock({ projectId: 3, onFilter: (q) => filters.push(q) });
  document.body.append(block.node, block.filterLine);   // a form submits only inside the page
  const done = { status: 'done', template: 'a photo of a {}.', images: 5, summary: [{ name: 'cat', images: 3, confidence: 0.9 }, { name: 'dog', images: 0, confidence: 0 }], outdated: true };
  const asked = await withApi((method) => (method === 'POST' ? { status: 'queued' } : { available: READY, search: {}, zero_shot: done }), async () => {
    await block.load();
    assert.equal(block.node.querySelector('#ts-template').value, 'a photo of a {}.');
    assert.match(block.node.textContent, /\{\} is the class name\. Classes: cat, dog\./);
    button(block.node, 'Classify').click();
    await tick(); await tick();
  });
  assert.deepEqual(asked.find((a) => a[0] === 'POST'), ['POST', '/api/projects/3/curation/zero-shot', { template: 'a photo of a {}.' }]);
  await withApi(() => ({ available: READY, search: {}, zero_shot: done }), () => block.load());
  assert.match(block.node.textContent, /5 images have a suggested class\./);
  assert.match(block.node.textContent, /Made with another model\./);
  const chips = [...block.node.querySelectorAll('[data-act="ts-class"]')];
  assert.deepEqual(chips.map((c) => c.dataset.class), ['cat', 'dog']);
  assert.equal(chips[1].getAttribute('aria-disabled'), 'true');   // no image got this class
  assert.equal(chips[0].title, 'Mean confidence 90%');
  chips[0].click();
  assert.deepEqual(filters.at(-1), { status: 'active', zeroShot: 'cat' });
  assert.match(block.filterLine.textContent, /Images suggested as cat/);
  assert.equal(block.node.querySelector('[data-act="ts-class"]').getAttribute('aria-pressed'), 'true');
});

test('a project without two classes cannot be classified, a refusal is said in plain words', async () => {
  document.getElementById('toasts').replaceChildren();
  const block = textSearchBlock({ projectId: 3 });
  await withApi(() => ({ available: { ...READY, classes: [] }, search: {}, zero_shot: {} }), () => block.load());
  assert.match(block.node.textContent, /Needs two classes\./);
  assert.equal(button(block.node, 'Classify'), undefined);
  const other = textSearchBlock({ projectId: 3 });
  document.body.append(other.node);
  await withApi(() => ({ available: READY, search: {}, zero_shot: {} }), async () => {
    await other.load();
    const input = other.node.querySelector('#ts-query');
    input.value = 'x';
    input.dispatchEvent(new window.Event('input'));
    button(other.node, 'Search').click();
    await tick(); await tick();
  }, { status: 409, body: { code: 'text_environment_needed', params: { missing: ['transformers'] } } });
  assert.match(document.getElementById('toasts').textContent, /lacks transformers/);
});

test('a map that cannot read text offers to compute it again with an image-text model (#1741)', async () => {
  const asked = [];
  const block = textSearchBlock({ projectId: 3, recompute: (b) => { asked.push(b.dataset.act); } });
  await withApi(() => ({ available: { ready: false, reason: 'text_model_needed', label: 'DINOv2 small', classes: [] }, search: {}, zero_shot: {} }), () => block.load());
  button(block.node, 'Recompute the map with OpenCLIP').click();
  await tick();
  assert.deepEqual(asked, ['ts-recompute']);
});

test('without a map the button says Compute, and while the map is made the tab says so with a link to Activity (#2368)', async () => {
  const block = textSearchBlock({ projectId: 3, recompute: () => {} });
  await withApi(() => ({ available: { ready: false, reason: 'similarity_map_needed', classes: [] }, search: {}, zero_shot: {} }), () => block.load());
  assert.ok(button(block.node, 'Compute map'), '#3537: the same button as the other tabs');
  assert.equal(button(block.node, 'Recompute the map with OpenCLIP'), undefined);
  await withApi(() => ({ available: { ready: false, reason: 'similarity_map_needed', map_job: { status: 'queued' }, classes: [] }, search: {}, zero_shot: {} }), () => block.load());
  assert.match(block.node.textContent, /The map is queued/);
  assert.equal(block.node.querySelector('[data-act="ts-recompute"]'), null);
  assert.equal(block.node.querySelector('a[href="/activity"]').textContent, 'See details');
  await withApi(() => ({ available: { ready: false, reason: 'similarity_map_needed', map_job: { status: 'running', phase: 'embedding' }, classes: [] }, search: {}, zero_shot: {} }), () => block.load());
  assert.match(block.node.textContent, /Reading the images/);
});

test('a poll that brings nothing new keeps the field being typed in (#1741)', async () => {
  const block = textSearchBlock({ projectId: 3 });
  document.body.append(block.node);
  const answer = () => ({ available: READY, search: {}, zero_shot: {} });
  await withApi(answer, () => block.load());
  const input = /** @type {HTMLInputElement} */ (block.node.querySelector('#ts-query'));
  input.focus();
  input.value = 'a red flower';
  input.dispatchEvent(new window.Event('input'));
  input.setSelectionRange(2, 5);
  await withApi(answer, () => block.load());
  assert.equal(block.node.querySelector('#ts-query'), input);   // not drawn again
  await withApi(() => ({ available: READY, search: { status: 'queued' }, zero_shot: {} }), () => block.load());
  const again = /** @type {HTMLInputElement} */ (block.node.querySelector('#ts-query'));
  assert.notEqual(again, input);
  assert.equal(document.activeElement, again);
  assert.deepEqual([again.value, again.selectionStart, again.selectionEnd], ['a red flower', 2, 5]);
  block.node.remove();
});

test('the suggestions that differ from the labels filter the grid, the unlabelled ones become pre-annotations (#1741)', async () => {
  const filters = [];
  let changed = 0;
  const block = textSearchBlock({ projectId: 3, onFilter: (q) => filters.push(q), changed: () => { changed += 1; } });
  document.body.append(block.node, block.filterLine);
  const zs = { status: 'done', images: 5, summary: [{ name: 'cat', images: 5, confidence: 0.9 }], diverging: 2, unlabeled: 3 };
  const asked = await withApi((method) => (method === 'POST' ? { images: 3 } : { available: READY, search: {}, zero_shot: zs }), async () => {
    await block.load();
    const chip = block.node.querySelector('[data-act="ts-diverging"]');
    assert.equal(chip.textContent, 'Differs from the label (2)');
    chip.click();
    assert.deepEqual(filters.at(-1), { status: 'active', zeroShotDiverges: true });
    assert.equal(block.filterLine.textContent.startsWith('Suggestion differs from the label'), true);
    assert.equal(block.node.querySelector('[data-act="ts-diverging"]').getAttribute('aria-pressed'), 'true');
    block.clear();
    assert.equal(block.node.querySelector('[data-act="ts-diverging"]').getAttribute('aria-pressed'), 'false');
    button(block.node, 'Pre-annotate 3 images').click();
    await tick(); await tick();
  });
  assert.ok(asked.some((a) => a[0] === 'POST' && a[1] === '/api/projects/3/curation/zero-shot/preannotate'));
  assert.equal(changed, 1);
  assert.equal(gridQuery({ zeroShotDiverges: true }).zeroShotDiverges, true);
  block.node.remove(); block.filterLine.remove();
});

test('the text of a filter names what the grid shows (#1741)', () => {
  assert.equal(filterText(null), '');
  assert.equal(filterText({ textQuery: 'a dog', textCount: 48 }), 'Best images for “a dog”');
  assert.equal(filterText({ zeroShot: 'cat' }), 'Images suggested as cat');
  assert.equal(filterText({ zeroShotDiverges: true }), 'Suggestion differs from the label');
});

test('Cancel stops the running search or classification by its job and reads the block again', async () => {
  const block = textSearchBlock({ projectId: 3 });
  document.body.append(block.node);
  const running = { available: READY, search: { status: 'running', job: 'js', query: 'a dog' }, zero_shot: { status: 'running', job: 'jz' } };
  const asked = await withApi(() => running, async () => {
    await block.load();
    const cancels = [...block.node.querySelectorAll('button')].filter((b) => b.textContent === 'Cancel');
    assert.equal(cancels.length, 2);
    cancels[0].click();
    await tick(); await tick();
    cancels[1].click();
    await tick(); await tick();
  });
  const stopped = asked.filter((a) => a[0] === 'POST').map((a) => a[1]);
  assert.deepEqual(stopped, ['/api/jobs/js/cancel', '/api/jobs/jz/cancel']);
});

test('with a map of an image-only model the search reads the images with the model chosen, and the map can still be recomputed', async () => {
  const block = textSearchBlock({ projectId: 3, recompute: () => {} });
  document.body.append(block.node);
  const backbones = { default: 'clip_vit_b32', map: 'mobilenet_v3_small', options: [
    { model: 'clip_vit_b32', label: 'OpenCLIP ViT-B/32', licence: 'MIT', images: 6, embedded: 6, download_mb: 0 },
    { model: 'siglip_base', label: 'SigLIP base', licence: 'Apache-2.0', images: 6, embedded: 0, download_mb: 815 },
  ] };
  const available = { ready: false, search_ready: true, reason: 'text_model_needed', model: 'mobilenet_v3_small', label: 'MobileNetV3 small', classes: ['cat', 'dog'] };
  let search = {};
  const asked = await withApi((method, url) => {
    if (method === 'POST') return { status: 'queued', asked: 'a dog', asked_backbone: 'siglip_base' };
    return url.endsWith('/backbones') ? backbones : { available, search, zero_shot: {} };
  }, async () => {
    await block.load();
    await tick(); await tick();
    const select = block.node.querySelector('#ts-backbone');
    assert.equal(select.value, 'clip_vit_b32');   // the one that read the most images
    assert.equal(block.node.querySelector('[data-act="ts-first"]'), null);   // it read every image: nothing to say
    assert.ok(block.node.querySelector('[data-act="ts-recompute"]'), 'Recompute the map with OpenCLIP stays');
    select.value = 'siglip_base';
    select.dispatchEvent(new window.Event('change'));
    assert.equal(block.node.querySelector('[data-act="ts-first"]').textContent, 'The first search with SigLIP base reads 6 images. It downloads 815 MB (Apache-2.0).');
    const input = block.node.querySelector('#ts-query');
    input.value = 'a dog';
    input.dispatchEvent(new window.Event('input'));
    button(block.node, 'Search').click();
    await tick(); await tick();
    search = { status: 'running', phase: 'embedding', done: 2, total: 6, asked_backbone: 'siglip_base' };
    await block.load();
    await tick(); await tick();
  });
  assert.deepEqual(asked.find((a) => a[0] === 'POST')[2], { query: 'a dog', backbone: 'siglip_base' });
  assert.match(block.node.textContent, /Embedding with SigLIP base: 2 of 6/);
  assert.equal(block.node.querySelector('#ts-backbone').disabled, true);   // the model stays while it runs
  block.node.remove();
});

test('a search stays in the grid when the map changes, a suggested class does not', () => {
  assert.equal(stillShown({ textQuery: 'a dog' }, { ready: false, search_ready: true }), true);
  assert.equal(stillShown({ zeroShot: 'cat' }, { ready: false, search_ready: true }), false);
  assert.equal(stillShown({ zeroShot: 'cat' }, { ready: true, search_ready: true }), true);
  assert.equal(stillShown({ textQuery: 'a dog' }, { ready: false, search_ready: false }), false);
});
