import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { tick, until } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { choiceText, gain, nextImagesBlock, parseCount, runShortText, runText } = await import('../../../../src/activelabel/web/static/js/cv/annotations/next_images.js');

const EN = JSON.parse(fs.readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(EN, 'en');

const RUN = { number: 3, model: 2, model_label: 'ResNet-18', task_name: 'Task 1', finished: '2026-01-01T00:00:00+00:00', kind: 'classification', strategies: ['entropy', 'margin', 'least_confidence'], scored: 5 };
const OVERVIEW = {
  pool: 6, annotated: 2, runs: [RUN], embeddings: true, methods: ['kcenter', 'clusters', 'none'], default_count: 20, max_count: 500, review: 2,
  rounds: [{ number: 1, created: '2026-01-02T00:00:00+00:00', run: 3, model: 2, model_label: 'ResNet-18', metric: 'accuracy', value: 0.7, strategy: 'entropy', diversity: 'kcenter',
    size: 2, annotated: 1, after: { number: 3, metric: 'accuracy', value: 0.8 }, lower_is_better: false }],
};
const SUGGESTION = { items: [{ id: 'a', name: 'a.png', uncertainty: 0.9, reason: 'unsure' }, { id: 'b', name: 'b.png', uncertainty: 0.5, reason: 'looks_new' }], pool: 6, candidates: 5, kind: 'classification', strategy: 'entropy' };
const byText = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));

/** Runs fn with the API answering by method and path end; returns the [method, url, body] asked. */
async function withApi(answers, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const method = (opts && opts.method) || 'GET';
    asked.push([method, url, opts && opts.body ? JSON.parse(opts.body) : undefined]);
    const key = Object.keys(answers).find((k) => `${method} ${url}`.endsWith(k));
    return { ok: true, status: 200, text: async () => JSON.stringify(key ? answers[key] : {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

function block(opened = [], project = { task: 'classification', capabilities: CAPABILITIES.classification }, modelCount = undefined) {
  const page = { ctx: { project, modelCount, openWhenDone: new Map() }, projectId: 1, jobStarted: async () => {} };
  const ways = { openImages: (ids, text) => opened.push([ids, text]), preannotate: () => opened.push(['preannotate']), train: () => opened.push(['train']), computeMap: (button) => opened.push(['map', button.id]), showOnMap: (ids) => opened.push(['on-map', ids]) };
  const made = nextImagesBlock(page, ways);
  document.body.appendChild(made.node);
  return made;
}

test('the helpers name a run, read a count, sign the gain and say the choice', () => {
  assert.equal(runText(RUN), '#3 · m2 ResNet-18 · Task 1');
  assert.equal(runShortText(RUN), '#3 · ResNet-18', 'the picker shows the short text; the whole one is its tooltip (#2281)');
  assert.equal(parseCount('20', 500), 20);
  assert.equal(parseCount('0', 500), null);
  assert.equal(parseCount('2.5', 500), null);
  assert.equal(parseCount('501', 500), null);
  assert.ok(Math.abs(gain({ value: 0.7, after: { value: 0.8 }, lower_is_better: false }) - 0.1) < 1e-9);
  assert.ok(Math.abs(gain({ value: 3, after: { value: 2 }, lower_is_better: true }) - 1) < 1e-9);
  assert.equal(gain({ value: 0.7, after: null }), null);
  assert.equal(choiceText({ run: 3, strategy: 'entropy', diversity: 'kcenter' }), 'Entropy · k-center (cover the map)');
  assert.equal(choiceText({ run: null, strategy: '', diversity: 'clusters' }), 'Diversity only · Balanced groups');
  assert.equal(choiceText({ run: 3, strategy: 'object_entropy', diversity: 'none', empty_share: 0.2 }),
    'Object entropy · None: uncertainty only · 20% without detections');
});

test('a detection run offers a share for images without detections and sends it', async () => {
  const det = { ...RUN, kind: 'detection', strategies: ['object_entropy', 'mean_confidence', 'min_confidence', 'count_disagreement'] };
  const made = block();
  const answer = { ...SUGGESTION, kind: 'detection', strategy: 'object_entropy', empty_share: 0.2, empty: 1 };
  const asked = await withApi({ '/active-learning': { ...OVERVIEW, runs: [det] }, '/active-learning/suggest': answer }, async () => {
    await made.load();
    assert.equal(made.node.querySelector('#al-strategy').value, 'object_entropy');
    const share = made.node.querySelector('#al-empty');
    assert.equal(share.value, '0');
    share.value = '0.2';
    share.dispatchEvent(new window.Event('change'));
    made.node.querySelector('#al-suggest').click();
    await tick(); await tick();
    assert.equal(made.node.querySelector('#al-empty-count').textContent, '1 of them without any detection.');
  });
  const post = asked.find(([m, url]) => m === 'POST' && url.endsWith('/suggest'));
  assert.equal(post[2].empty_share, 0.2);
  made.node.remove();
});

test('the result says how many images are not on the map yet (#3840)', async () => {
  const made = block();
  await withApi({ '/active-learning': OVERVIEW, '/active-learning/suggest': { ...SUGGESTION, off_map: 2 } }, async () => {
    await made.load();
    assert.equal(made.node.querySelector('#al-off-map'), null);
    made.node.querySelector('#al-suggest').click();
    await tick(); await tick();
    assert.equal(made.node.querySelector('#al-off-map').textContent,
      '2 images not annotated are not on the similarity map yet: compute the map again (Curation) so diversity includes them.');
  });
  made.node.remove();
});

test('a classification run has no share for images without detections', async () => {
  const made = block();
  await withApi({ '/active-learning': OVERVIEW }, () => made.load());
  assert.equal(made.node.querySelector('#al-empty'), null);
  made.node.remove();
});

test('the newest run, its first strategy and k-center are chosen, and the suggestion is asked with them', async () => {
  const opened = [];
  const made = block(opened);
  const asked = await withApi({ '/active-learning': OVERVIEW, '/active-learning/suggest': SUGGESTION, '/active-learning/rounds': { round: { number: 2, images: ['a', 'b'] }, new: true } }, async () => {
    await made.load();
    assert.equal(made.node.querySelector('#al-run').value, '3');
    assert.equal(made.node.querySelector('#al-strategy').value, 'entropy');
    assert.equal(made.node.querySelector('#al-diversity').value, 'kcenter');
    assert.equal(made.node.querySelector('#al-count').value, '20');
    made.node.querySelector('#al-suggest').click();
    await tick(); await tick();
    const thumbs = made.node.querySelectorAll('.al-grid .thumb');
    assert.equal(thumbs.length, 2);
    assert.match(thumbs[0].textContent, /1\. a\.png/);
    assert.match(thumbs[0].textContent, /uncertainty 0\.90/);
    made.node.querySelector('#al-open').click();
    await tick(); await tick();
  });
  const post = asked.find(([m, url]) => m === 'POST' && url.endsWith('/suggest'));
  assert.deepEqual(post[2], { run: 3, strategy: 'entropy', diversity: 'kcenter', count: 20 });
  const round = asked.find(([m, url]) => m === 'POST' && url.endsWith('/rounds'));
  assert.deepEqual(round[2], { images: ['a', 'b'], reasons: ['unsure', 'looks_new'], run: 3, strategy: 'entropy', diversity: 'kcenter' });
  assert.deepEqual(opened[0], [['a', 'b'], 'Round 2: 2 images']);
  made.node.remove();
});

test('with a run but no map the diversity is off for the methods that need the map', async () => {
  const made = block();
  await withApi({ '/active-learning': { ...OVERVIEW, embeddings: false, rounds: [] } }, () => made.load());
  const methods = [...made.node.querySelectorAll('#al-diversity option')];
  assert.equal(made.node.querySelector('#al-diversity').value, 'none');
  assert.ok(methods.find((o) => o.value === 'kcenter').disabled);
  assert.equal(made.node.querySelector('#al-rounds-h'), null);   // no round yet: no empty section (#2084)
  made.node.remove();
});

test('#3688: the rounds have the shared pager and another page reads its rounds from the server', async () => {
  const made = block();
  const page = (from, n) => Array.from({ length: n }, (_, i) => ({ number: from - i, created: '2026-01-01T00:00:00+00:00', size: 2, annotated: 1, after: null, strategy: 'entropy', diversity: 'none' }));
  const asked = await withApi({ '/active-learning': { ...OVERVIEW, rounds: page(60, 50), rounds_total: 60 }, 'offset=50': { ...OVERVIEW, rounds: page(10, 10), rounds_total: 60 } }, async () => {
    await made.load();
    assert.equal(made.node.querySelector('#al-rounds-h').closest('section').querySelector('.pager-range').textContent, '1–50 of 60');
    [...made.node.querySelectorAll('#al-rounds-h ~ .pager .pager-pages button')].find((b) => b.textContent === '2').click();
    await until(() => made.node.querySelector('#al-rounds-h ~ .pager .pager-range')?.textContent === '51–60 of 60', { message: 'the second page is shown' });
  });
  assert.ok(asked.some(([, url]) => url.endsWith('/active-learning?offset=50')));
  made.node.remove();
});

test('#3749: when the rounds of the page were deleted the block goes back to the last page that is left', async () => {
  const made = block();
  const page = (from, n) => Array.from({ length: n }, (_, i) => ({ number: from - i, created: '2026-01-01T00:00:00+00:00', size: 2, annotated: 1, after: null, strategy: 'entropy', diversity: 'none' }));
  const asked = await withApi({
    '/active-learning': { ...OVERVIEW, rounds: page(60, 50), rounds_total: 60 },
    'offset=50': { ...OVERVIEW, rounds: [], rounds_total: 10 },   // the second page is gone: the rounds fit in one page
  }, async () => {
    await made.load();
    [...made.node.querySelectorAll('#al-rounds-h ~ .pager .pager-pages button')].find((b) => b.textContent === '2').click();
    await tick(); await tick();
  });
  assert.deepEqual(asked.map(([, url]) => url.split('/active-learning')[1]), ['', '?offset=50', '']);
  made.node.remove();
});

test('a count out of range keeps the button off and says why', async () => {
  const made = block();
  await withApi({ '/active-learning': OVERVIEW }, async () => {
    await made.load();
    const input = made.node.querySelector('#al-count');
    input.value = '0';
    input.dispatchEvent(new window.Event('change'));
  });
  assert.ok(made.node.querySelector('#al-suggest').disabled);
  assert.equal(made.node.querySelector('#al-stop').textContent, 'Choose from 1 to 500 images.');
  made.node.remove();
});

test('#3638: a valid count typed in the field keeps the Suggest button in place, so the first click on it is not lost', async () => {
  const made = block();
  const asked = await withApi({ '/active-learning': OVERVIEW, '/active-learning/suggest': SUGGESTION }, async () => {
    await made.load();
    const button = made.node.querySelector('#al-suggest');
    const input = made.node.querySelector('#al-count');
    input.value = '10';
    input.dispatchEvent(new window.Event('change'));   // the blur of the mousedown that starts the click
    assert.equal(made.node.querySelector('#al-suggest'), button, 'the button the mouse went down on is still the one on screen');
    button.click();
    await tick(); await tick();
  });
  assert.equal(asked.find(([m, url]) => m === 'POST' && url.endsWith('/suggest'))[2].count, 10);
  made.node.remove();
});

test('the review leads to Pre-annotate, and the rounds show the model after with its gain', async () => {
  const opened = [];
  const made = block(opened);
  await withApi({ '/active-learning': OVERVIEW, '/active-learning/review': { items: [{ id: 'x', confidence: 0.2 }, { id: 'y', confidence: 0.6 }] } }, async () => {
    await made.load();
    assert.ok(made.node.querySelector('#al-review').closest('section.card'), '#2636: the review is a card, not loose text');
  });
  const review = made.node.querySelector('#al-review');
  assert.equal(review.tagName, 'BUTTON');
  assert.equal(review.textContent, EN['al.review_go'], '#3958: the review is on Pre-annotate; here the button only leads there');
  review.click();
  assert.deepEqual(opened, [['preannotate']]);
  const row = made.node.querySelector('.al-table tbody tr');
  assert.match(row.textContent, /1 \/ 2/);
  assert.match(row.textContent, /m3/);
  assert.ok(row.querySelector('.al-delta.up'));
  assert.ok(made.node.querySelector('table.dt.al-table th[aria-sort], table.dt.al-table .dt-sort'));   // #1433: the shared table, sorted by its heads
  made.node.remove();
});

test('without runs a link leads to the pre-annotation tab', async () => {
  const opened = [];
  const made = block(opened);
  await withApi({ '/active-learning': { ...OVERVIEW, runs: [] } }, () => made.load());
  byText(made.node, EN['al.go_preannotate']).click();
  assert.deepEqual(opened, [['preannotate']]);
  assert.equal(made.node.querySelector('#al-run').value, '');
  made.node.remove();
});

test('#1109: the help of the share of images without detections says they fill the batch when the others cannot', async () => {
  const det = { ...RUN, kind: 'detection', strategies: ['object_entropy'] };
  const made = block();
  await withApi({ '/active-learning': { ...OVERVIEW, runs: [det] } }, () => made.load());
  assert.match(made.node.textContent, /only enter the batch when the others cannot fill it/);
  assert.doesNotMatch(made.node.textContent, /never ranked/);
  made.node.remove();
});

test('#1098: the intro and the run line agree with the number of images not annotated', async () => {
  for (const [pool, words] of [[1, '1 image not annotated;'], [6, '6 images not annotated;']]) {
    const made = block();
    await withApi({ '/active-learning': { ...OVERVIEW, pool } }, () => made.load());
    assert.ok(made.node.textContent.includes(words), words);
    made.node.remove();
  }
  const made = block();
  await withApi({ '/active-learning': { ...OVERVIEW, pool: 1, runs: [{ ...RUN, scored: 1 }] } }, () => made.load());
  assert.ok(made.node.textContent.includes('of the 1 image not annotated'));
  made.node.remove();
});

test('with clusters on the map typical per cluster is the default, and the user choice is kept', async () => {
  const made = block();
  const overview = { ...OVERVIEW, clusters: true, methods: ['typical', 'kcenter', 'clusters', 'none'] };
  const asked = await withApi({ '/active-learning': overview, '/active-learning/suggest': SUGGESTION }, async () => {
    await made.load();
    const select = made.node.querySelector('#al-diversity');
    assert.equal(select.value, 'typical');
    assert.equal(select.querySelector('option[value="typical"]').textContent, 'Typical per cluster');
    assert.equal(made.node.querySelector('#al-go-map'), null);
    select.value = 'clusters';
    select.dispatchEvent(new window.Event('change'));
    await made.load();
    assert.equal(made.node.querySelector('#al-diversity').value, 'clusters');
  });
  assert.ok(asked.length > 0);
  made.node.remove();
});

test('without clusters typical is off with a reason and a link to the map, and k-center stays selected', async () => {
  const made = block();
  const overview = { ...OVERVIEW, clusters: false, methods: ['typical', 'kcenter', 'clusters', 'none'] };
  await withApi({ '/active-learning': overview }, () => made.load());
  const select = made.node.querySelector('#al-diversity');
  assert.equal(select.value, 'kcenter');
  assert.ok(select.querySelector('option[value="typical"]').disabled);
  assert.ok(made.node.querySelector('#al-diversity-hint').textContent.includes(EN['al.needs_clusters']));
  assert.equal(made.node.querySelector('#al-go-map').getAttribute('href'), '#curation');
  made.node.remove();
});

test('a suggestion refused for the missing map says so and reloads', async () => {
  const made = block();
  const overview = { ...OVERVIEW, clusters: true, methods: ['typical', 'kcenter', 'clusters', 'none'] };
  const real = globalThis.fetch;
  await withApi({ '/active-learning': overview }, () => made.load());
  globalThis.fetch = async (url, opts) => {
    const method = (opts && opts.method) || 'GET';
    if (method === 'POST') return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'similarity_map_needed', message: 'x' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ ...overview, clusters: false }) };
  };
  try {
    made.node.querySelector('#al-suggest').click();
    await tick(); await tick(); await tick();
  } finally { globalThis.fetch = real; }
  assert.equal(made.node.querySelector('#al-diversity').value, 'kcenter');
  assert.ok(made.node.querySelector('#al-diversity-hint').textContent.includes(EN['al.needs_clusters']));
  made.node.remove();
});

test('without a map and a pre-annotation one panel says what is missing and offers the fixes, with no form', async () => {
  const opened = [];
  const made = block(opened);
  await withApi({ '/active-learning': { ...OVERVIEW, runs: [], embeddings: false, annotated: 0 } }, () => made.load());
  assert.equal(made.node.querySelector('#al-missing p').textContent, EN['al.missing']);
  assert.equal(made.node.querySelector('#al-run'), null);
  assert.equal(made.node.querySelector('#al-diversity'), null);
  assert.equal(made.node.querySelector('#al-suggest'), null);
  made.node.querySelector('#al-compute-map').click();
  assert.equal(made.node.querySelector('#al-go-preannotate'), null, '#3542: Pre-annotate is the tab above, not a second button');
  assert.deepEqual(opened, [['map', 'al-compute-map']]);
  assert.ok(made.node.querySelector('#al-compute-map').classList.contains('primary'));
  made.node.remove();
});

test('#3041: the empty state asks to annotate "to begin" only while nothing is annotated', async () => {
  const none = block([]);
  await withApi({ '/active-learning': { ...OVERVIEW, runs: [], embeddings: false, annotated: 0 } }, () => none.load());
  assert.equal(none.node.querySelector('#al-missing p, .ds-empty p').textContent, EN['al.missing']);
  none.node.remove();
  const some = block([]);
  await withApi({ '/active-learning': { ...OVERVIEW, runs: [], embeddings: false, annotated: 12 } }, () => some.load());
  assert.equal(some.node.querySelector('#al-missing p, .ds-empty p').textContent, EN['al.missing_annotated']);
  assert.ok(!EN['al.missing_annotated'].includes('annotate a few'));
  some.node.remove();
});

test('#2358: a regression project without a model is led to Train, not to a Pre-annotate that has no model to use', async () => {
  const regression = { task: 'regression', capabilities: CAPABILITIES.regression };
  const opened = [];
  const made = block(opened, regression, 0);
  await withApi({ '/active-learning': { ...OVERVIEW, runs: [], embeddings: false } }, () => made.load());
  assert.equal(made.node.querySelector('#al-missing p, .ds-empty p').textContent, 'To suggest the next images, compute the map or train a model first.');
  assert.equal(made.node.querySelector('#al-go-preannotate'), null);
  made.node.querySelector('#al-go-train').click();
  assert.deepEqual(opened, [['train']]);
  made.node.remove();
  const trained = block([], regression, 1);   // with a model, Pre-annotate is the tab
  await withApi({ '/active-learning': { ...OVERVIEW, runs: [], embeddings: false } }, () => trained.load());
  assert.equal(trained.node.querySelector('#al-go-train'), null);
  trained.node.remove();
});

test('#3958: a regression project without a model has one Train control, with or without the map', async () => {
  const regression = { task: 'regression', capabilities: CAPABILITIES.regression };
  for (const embeddings of [false, true]) {
    const opened = [];
    const made = block(opened, regression, 0);
    await withApi({ '/active-learning': { ...OVERVIEW, runs: [], embeddings } }, () => made.load());
    const trains = [...made.node.querySelectorAll('button')].filter((b) => b.textContent === EN['al.train']);
    assert.equal(trains.length, 1, `one Train control (map ${embeddings})`);
    assert.equal(trains[0].id, 'al-go-train');
    trains[0].click();
    assert.deepEqual(opened, [['train']]);
    made.node.remove();
  }
});

test('a round can be annotated in the app, from the table and from a fresh suggestion', async () => {
  const made = block();
  await withApi({ '/active-learning': OVERVIEW, '/active-learning/suggest': SUGGESTION }, async () => {
    await made.load();
    assert.match(made.node.querySelector('.al-table').textContent, /Open in annotator/);
    made.node.querySelector('#al-suggest').click();
    await tick(); await tick();
    assert.equal(made.node.querySelector('#al-annotate').textContent, 'Open in annotator');
  });
  made.node.remove();
});

test('"View on map" sends the suggested images, or those of a round, to the map; without a map it is not offered (#1409)', async () => {
  const opened = [];
  const made = block(opened);
  await withApi({ '/active-learning': OVERVIEW, '/active-learning/suggest': SUGGESTION, '/active-learning/rounds/1': { images: ['x', 'y', 'z'] } }, async () => {
    await made.load();
    made.node.querySelector('#al-suggest').click();
    await tick(); await tick();
    made.node.querySelector('#al-on-map').click();
    made.node.querySelector('.al-table .menu-wrap button').click();   // the menu of the round: Open the images, View on map
    byText(made.node.querySelector('.al-table'), EN['al.on_map']).click();
    await tick(); await tick();
  });
  assert.deepEqual(opened, [['on-map', ['a', 'b']], ['on-map', ['x', 'y', 'z']]]);
  made.node.remove();
  const bare = block();
  await withApi({ '/active-learning': { ...OVERVIEW, embeddings: false } }, () => bare.load());
  assert.equal(bare.node.querySelector('#al-on-map'), null);
  assert.equal(byText(bare.node, EN['al.on_map']), undefined);
  bare.node.remove();
});

test('with nothing to review, no round and no way to rank the images, the tab is one empty state with the primary action (#2084)', async () => {
  const opened = [];
  const made = block(opened);
  await withApi({ '/active-learning': { ...OVERVIEW, runs: [], embeddings: false, rounds: [], review: 0 } }, () => made.load());
  assert.equal(made.node.querySelectorAll('.ds-empty').length, 1);
  assert.equal(made.node.querySelector('.ds-empty-title').textContent, EN['al.title']);
  assert.equal(made.node.querySelector('#al-review-h'), null);
  assert.equal(made.node.querySelector('#al-rounds-h'), null);
  assert.ok(made.node.querySelector('#al-compute-map').classList.contains('primary'));
  made.node.remove();
});

test('#3542: the empty state of the Rounds has no button with the name of a tab right above it: the text names the tabs', async () => {
  const empty = { ...OVERVIEW, runs: [], embeddings: false, rounds: [], review: 0 };
  const made = block();
  await withApi({ '/active-learning': empty }, () => made.load());
  assert.equal(made.node.querySelector('#al-annotate-self'), null);
  assert.equal(made.node.querySelector('#al-go-preannotate'), null);
  assert.deepEqual([...made.node.querySelectorAll('.ds-empty-actions .btn')].map((x) => x.id), ['al-compute-map'], 'computing the map stays the only button');
  assert.match(made.node.querySelector('.ds-empty p').textContent, /Pre-annotate tab/, 'the text points to the tab');
  made.node.remove();
});
