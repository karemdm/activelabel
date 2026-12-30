import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
proto.showModal = function showModal() { this.setAttribute('open', ''); };
proto.close = function close(value) { this.returnValue = value || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { MAX_CELLS, OBJECTS_VIEW, buckets, byClip, cellTitle, classView, clock, frameRange, objectChip, parseDistance, videoClipsBlock } =
  await import('../../../../src/activelabel/web/static/js/cv/explore/video_clips.js');

const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const row = (n, clip, extra = {}) => ({ id: `i${n}`, frame: n * 5, time: n / 6, status: 'active', uniqueness: null, issues: [], clip, ...extra });

test('buckets keeps one cell per frame while the video is short', () => {
  const frames = [row(0, 0, { uniqueness: 1 }), row(1, 0, { uniqueness: 0.5 }), row(2, 1, { status: 'excluded', issues: ['blurry'] })];
  const cells = buckets(frames);
  assert.equal(cells.length, 3);
  assert.deepEqual(cells.map((c) => c.clip), [0, 0, 1]);
  assert.equal(cells[2].excluded, 1);
  assert.equal(cells[2].issues, true);
  assert.equal(cells[2].uniqueness, null);
  assert.equal(cells[0].image, 'i0');
});

test('buckets merges long videos into at most MAX_CELLS cells and averages the scores', () => {
  const frames = Array.from({ length: MAX_CELLS * 3 }, (_, n) => row(n, 0, { uniqueness: n % 2 ? 1 : 0 }));
  const cells = buckets(frames);
  assert.ok(cells.length <= MAX_CELLS);
  assert.equal(cells[0].count, 3);
  assert.equal(cells[0].first, 0);
  assert.equal(cells[0].last, 10);
  assert.ok(Math.abs(cells[0].uniqueness - 1 / 3) < 1e-9);
  assert.deepEqual(buckets([]), []);
});

test('byClip groups the cells of each clip', () => {
  const cells = buckets([row(0, 0), row(1, 0), row(2, 1), row(3, 2), row(4, 2)]);
  assert.deepEqual(byClip(cells).map((g) => [g.clip, g.cells.length]), [[0, 2], [1, 1], [2, 2]]);
  assert.deepEqual(byClip([]), []);
});

test('clock, frameRange and parseDistance read as people write them', () => {
  assert.equal(clock(65), '1:05');
  assert.equal(clock(3725), '1:02:05');
  assert.equal(clock(null), '');
  assert.equal(frameRange({ first: 10, last: 40 }), '10 – 40');
  assert.equal(frameRange({ first: 7, last: 7 }), '7');
  assert.equal(frameRange({ first: null, last: null }), '');
  assert.equal(parseDistance(''), null);
  assert.equal(parseDistance('0.25'), 0.25);
  assert.ok(Number.isNaN(parseDistance('0')));
  assert.ok(Number.isNaN(parseDistance('2')));
  assert.ok(Number.isNaN(parseDistance('abc')));
});

test('cellTitle says the frames, the score, what is excluded and the issues', () => {
  const text = cellTitle({ first: 0, last: 5, count: 2, uniqueness: 0.5, excluded: 1, issues: true });
  assert.match(text, /frames 0 – 5 \(2\)/);
  assert.match(text, /0\.50/);
  assert.match(text, /1 excluded/);
  assert.match(text, /has issues/);
  assert.match(cellTitle({ first: 3, last: 3, count: 1, uniqueness: null, excluded: 0, issues: false }), /no uniqueness/);
});

const VIDEO = {
  id: 'v1', name: 'street.mp4', fps: 30, frames: 12, active: 10, excluded: 2, near_duplicates: 3, uniqueness: 0.4, basis: 'embeddings', distance: 0.1,
  clips: [
    { index: 0, image: 'i0', first: 0, last: 25, start: 0, count: 6, active: 4, excluded: 2, near_duplicates: 2, uniqueness: 0.3 },
    { index: 1, image: 'i6', first: 30, last: 55, start: 1, count: 6, active: 6, excluded: 0, near_duplicates: 1, uniqueness: 0.5 },
  ],
};

/** Runs fn with an API that answers by URL; `plan` is what the dry run of a restore says. Returns what was asked. */
async function withApi(fn, { overview = { videos: [VIDEO], scored: true }, plan = { count: 3, changed: 0 }, done = { count: 3, changed: 3 } } = {}) {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const method = (opts && opts.method) || 'GET';
    const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
    asked.push([method, url, body]);
    let answer = overview;
    if (method === 'POST') answer = body.apply ? done : plan;
    else if (url.includes('/curation/video/v1')) answer = { ...VIDEO, frames: [row(0, 0, { uniqueness: 0.9 }), row(1, 1)] };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await fn(asked); } finally { globalThis.fetch = real; }
  return asked;
}

/** jsdom does not submit a method=dialog form: closing the dialog with the value of its OK button does the same. */
const confirmOk = () => ({ click: () => document.querySelector('dialog').close('ok') });

test('a project without video frames shows nothing', async () => {
  await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    assert.equal(block.node.hidden, true);
    assert.equal(block.node.children.length, 0);
  }, { overview: { videos: [], scored: false } });
});

test('each video shows its stats and a row per clip', async () => {
  await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    assert.equal(block.node.hidden, false);
    const text = block.node.textContent;
    assert.match(text, /street\.mp4/);
    assert.match(text, /12 frames \(10 active, 2 excluded\) · 2 clips · 3 near duplicates/);
    assert.equal(block.node.querySelectorAll('tbody tr').length, 2);
    assert.equal(block.node.querySelector('.vclip-thumb').getAttribute('src'), '/api/projects/1/images/i0/thumb');
  });
});

test('opening the timeline loads the frames and draws one cell per frame inside its clip', async () => {
  const asked = await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    const details = block.node.querySelector('details');
    details.open = true;
    details.dispatchEvent(new window.Event('toggle'));
    await tick();
    assert.equal(block.node.querySelectorAll('.vstrip-clip').length, 2);
    assert.equal(block.node.querySelectorAll('.vcell').length, 2);
    assert.equal(block.node.querySelector('.vcell').style.getPropertyValue('--u'), '0.9');
    assert.ok(block.node.querySelector('.vcell.no-score'));
  });
  assert.ok(asked.some(([, url]) => url === '/api/projects/1/curation/video/v1'));
});

test('there is no thinning left: no frame count field, no thin buttons', async () => {
  await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    assert.equal(block.node.querySelector('.vclip-every'), null);
    assert.equal(block.node.querySelector('select.tr-select'), null);
    const labels = [...block.node.querySelectorAll('button')].map((b) => b.textContent);
    assert.ok(!labels.some((x) => /^Thin/.test(x)), labels.join(', '));
  });
});

test('restoring a video previews the frames excluded by an earlier thinning, confirms, applies and tells the grid', async () => {
  let changed = 0;
  const asked = await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1, onChange: () => { changed += 1; } });
    await block.load();
    [...block.node.querySelectorAll('.vclip-controls button')].find((b) => b.textContent === 'Restore the thinned ones').click();
    await tick(); await tick();
    assert.match(document.querySelector('dialog').textContent, /3 frames excluded by thinning come back/);
    confirmOk().click();
    await tick(); await tick(); await tick();
  });
  const posts = asked.filter(([m]) => m === 'POST').map(([, url, body]) => [url, body.apply, body.clip]);
  assert.deepEqual(posts, [
    ['/api/projects/1/curation/video/v1/restore', false, null],
    ['/api/projects/1/curation/video/v1/restore', true, null],
  ]);
  assert.equal(changed, 1);
});

test('cancelling the confirmation restores nothing', async () => {
  const asked = await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    [...block.node.querySelectorAll('.vclip-controls button')].find((b) => b.textContent === 'Restore the thinned ones').click();
    await tick(); await tick();
    [...document.querySelectorAll('dialog button')].find((b) => b.textContent === en['common.cancel']).click();
    await tick(); await tick();
  });
  assert.deepEqual(asked.filter(([m, , body]) => m === 'POST' && body.apply), []);
});

test('when no frame was excluded by thinning it says so without asking', async () => {
  const asked = await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    [...block.node.querySelectorAll('.vclip-controls button')].find((b) => b.textContent === 'Restore the thinned ones').click();
    await tick(); await tick();
    assert.equal(document.querySelector('dialog'), null);
  }, { plan: { count: 0, changed: 0 } });
  assert.equal(asked.filter(([m]) => m === 'POST').length, 1);
});

test('the restore button of a clip appears only when the clip has excluded frames and restores', async () => {
  const asked = await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    const rows = block.node.querySelectorAll('tbody tr');
    assert.ok([...rows[0].querySelectorAll('button')].some((b) => b.textContent === 'Restore'));
    assert.ok(![...rows[1].querySelectorAll('button')].some((b) => b.textContent === 'Restore'));
    [...rows[0].querySelectorAll('button')].find((b) => b.textContent === 'Restore').click();
    await tick(); await tick();
    assert.match(document.querySelector('dialog').textContent, /3 frames excluded by thinning come back/);
    confirmOk().click();
    await tick(); await tick(); await tick();
  });
  assert.deepEqual(asked.filter(([m]) => m === 'POST').map(([, , body]) => [body.apply, body.clip]), [[false, 0], [true, 0]]);
});

test('a wrong distance is explained and not sent; a right one reloads the clips with it', async () => {
  const asked = await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    const field = block.node.querySelector('#vclip-distance');
    field.value = '5';
    block.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(block.node.querySelector('#vclip-distance').getAttribute('aria-invalid'), 'true');
    block.node.querySelector('#vclip-distance').value = '0.3';
    block.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick(); await tick();
  });
  const gets = asked.filter(([m]) => m === 'GET').map(([, url]) => url);
  assert.deepEqual(gets, ['/api/projects/1/curation/video', '/api/projects/1/curation/video?distance=0.3']);
});

const OBJECTS = [
  { label: 'car', ids: ['i0', 'i1', 'i2'], image: 'i0', first: 0, last: 10, start: 0, count: 3, objects: 4, preannotations: 1 },
  { label: 'person', ids: ['i5'], image: 'i5', first: 25, last: 25, start: 4.2, count: 1, objects: 1, preannotations: 0 },
];

test('objectChip and classView name a clip with objects', () => {
  assert.equal(objectChip({ name: 'street.mp4' }, OBJECTS[0]), 'car in street.mp4, frames 0 – 10: 3 frames');
  assert.equal(classView('car'), 'video - clips - car');
});

test('the clips with objects are listed and open their frames in the gallery', async () => {
  const opened = [];
  await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1, openImages: (ids, text) => opened.push([ids, text]) });
    await block.load();
    const part = block.node.querySelector('.vclip-objects');
    assert.match(part.querySelector('summary').textContent, /Clips with objects \(2\)/);
    const rows = part.querySelectorAll('tbody tr');
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent, /car.*0 – 10 · 0:00.*4 · 1 pre-annotation/);
    rows[0].querySelector('[data-act="vclip-gallery"]').click();
  }, { overview: { videos: [{ ...VIDEO, objects: OBJECTS }], scored: true } });
  assert.deepEqual(opened, [[['i0', 'i1', 'i2'], 'car in street.mp4, frames 0 – 10: 3 frames']]);
});

test('the FiftyOne buttons open the video views of the clips', async () => {
  const asked = await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1, openImages: () => {} });
    await block.load();
    const buttons = [...block.node.querySelectorAll('button')];
    buttons.find((b) => b.textContent === 'Clips with objects in FiftyOne').click();
    await tick();
    block.node.querySelector('.vclip-objects tbody tr:nth-child(2) button[title]').click();
    await tick();
  }, { overview: { videos: [{ ...VIDEO, objects: OBJECTS }], scored: true } });
  const posts = asked.filter(([method]) => method === 'POST').map(([, url, body]) => [url, body.view]);
  assert.deepEqual(posts, [
    ['/api/projects/1/curation/video/fiftyone', OBJECTS_VIEW],
    ['/api/projects/1/curation/video/fiftyone', 'video - clips - person'],
  ]);
});

test('without objects the list says so and the clips button is off', async () => {
  await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1 });
    await block.load();
    assert.match(block.node.querySelector('.vclip-objects').textContent, /No active frame of this video has annotations/);
    const clips = [...block.node.querySelectorAll('button')].find((b) => b.textContent === 'Clips with objects in FiftyOne');
    assert.equal(clips.disabled, true);
  });
});

test('the list of clips with objects stays open when the block is drawn again', async () => {
  await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1, openImages: () => {} });
    await block.load();
    const part = block.node.querySelector('.vclip-objects');
    part.open = true;
    part.dispatchEvent(new window.Event('toggle'));
    await block.load();
    assert.equal(block.node.querySelector('.vclip-objects').open, true);
  }, { overview: { videos: [{ ...VIDEO, objects: OBJECTS }], scored: true } });
});

test('the frames button opens the video of every frame in FiftyOne', async () => {
  const asked = await withApi(async () => {
    const block = videoClipsBlock({ projectId: 1, openImages: () => {} });
    await block.load();
    [...block.node.querySelectorAll('.vclip-controls button')][0].click();
    await tick();
  });
  const posts = asked.filter(([method]) => method === 'POST').map(([, url, body]) => [url, body.view]);
  assert.deepEqual(posts, [['/api/projects/1/curation/video/fiftyone', 'video - frames']]);
});
