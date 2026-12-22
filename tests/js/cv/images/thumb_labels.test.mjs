import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { AT_ONCE, PER_REQUEST, fitBox, labelsOn, thumbLabels } = await import('../../../../src/activelabel/web/static/js/cv/images/thumb_labels.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A card as the grid draws it: the button with the thumbnail. */
function card(id) {
  const li = document.createElement('li');
  li.dataset.id = id;
  const button = document.createElement('button');
  button.className = 'thumb-btn';
  li.append(button);
  document.body.append(li);
  return li;
}

/** Answers the labels call with one box of `car` (classes car, bus) for each image; returns the image ids asked. */
function withLabels() {
  const asked = [];
  globalThis.fetch = async (url) => {
    const ids = new URL(String(url), 'http://x').searchParams.get('ids').split(',');
    asked.push(...ids);
    const images = Object.fromEntries(ids.map((id) => [id, [{ label: 'car', bbox: [0.1, 0.2, 0.3, 0.4] }, { label: 'bus' }]]));
    const body = { images, classes: ['car', 'bus'], keypoints: null, attributes: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return asked;
}

test('#863: the layer sits on the whole image, centred in the square thumbnail', () => {
  assert.deepEqual(fitBox(200, 200), { left: 0, top: 0, width: 100, height: 100 });
  assert.deepEqual(fitBox(400, 200), { left: 0, top: 25, width: 100, height: 50 });   // a wide image: bars above and below
  assert.deepEqual(fitBox(200, 400), { left: 25, top: 0, width: 50, height: 100 });
  assert.deepEqual(fitBox(0, 0), { left: 0, top: 0, width: 100, height: 100 });       // no size known: the square
});

test('#863: a card with labels gets its shapes in the colour of the class; a card without labels asks nothing', async () => {
  localStorage.clear();
  const real = globalThis.fetch;
  const asked = withLabels();
  try {
    const thumbs = thumbLabels({ projectId: 3 });
    const li = card('a');
    thumbs.decorate(li, { id: 'a', labels: 2, width: 400, height: 200 });
    thumbs.decorate(card('b'), { id: 'b', labels: 0, width: 10, height: 10 });
    await tick(); await tick();
    assert.deepEqual(asked, ['a']);
    const layer = li.querySelector('.thumb-labels');
    assert.equal(layer.getAttribute('style'), 'left:0%;top:25%;width:100%;height:50%');
    const rect = layer.querySelector('rect');
    assert.equal(rect.getAttribute('style'), '--c:var(--cat-1-dark)');
    assert.equal(layer.querySelectorAll('.lb-corner').length, 0);   // a class of the whole image is not drawn on the thumbnail
  } finally {
    globalThis.fetch = real;
    document.body.innerHTML = '';
  }
});

test('#863: off, the cards wait; turned on, they are drawn, and each image is read once', async () => {
  localStorage.clear();
  const real = globalThis.fetch;
  const asked = withLabels();
  try {
    const thumbs = thumbLabels({ projectId: 3 });
    thumbs.setOn(false);
    assert.equal(labelsOn(), false);                                  // remembered
    const li = card('a');
    thumbs.decorate(li, { id: 'a', labels: 1 });
    await tick();
    assert.deepEqual(asked, []);
    thumbs.setOn(true);
    await tick(); await tick();
    assert.deepEqual(asked, ['a']);
    assert.ok(li.querySelector('.thumb-labels'));
    const again = card('a');
    thumbs.decorate(again, { id: 'a', labels: 1 });                   // the same image on the next page draw
    await tick(); await tick();
    assert.deepEqual(asked, ['a']);
    assert.ok(again.querySelector('.thumb-labels'));
  } finally {
    globalThis.fetch = real;
    document.body.innerHTML = '';
  }
});

test('#1957: the cards that come into view together are read in one request, one request at a time', async () => {
  localStorage.clear();
  const real = globalThis.fetch;
  let running = 0;
  let most = 0;
  const urls = [];
  const release = [];
  globalThis.fetch = (url) => {
    urls.push(String(url));
    running += 1;
    most = Math.max(most, running);
    const ids = new URL(String(url), 'http://x').searchParams.get('ids').split(',');
    const images = Object.fromEntries(ids.map((id) => [id, [{ label: 'car', bbox: [0.1, 0.1, 0.2, 0.2] }]]));
    return new Promise((resolve) => release.push(() => { running -= 1; resolve({ ok: true, status: 200, text: async () => JSON.stringify({ images, classes: ['car'] }) }); }));
  };
  try {
    const thumbs = thumbLabels({ projectId: 3 });
    const cards = [];
    for (let i = 0; i < PER_REQUEST + 5; i += 1) { cards.push(card(`i${i}`)); thumbs.decorate(cards[i], { id: `i${i}`, labels: 1 }); }
    await tick();
    assert.equal(urls.length, 1);                                     // the first 60 in one request
    assert.match(urls[0], /^\/api\/projects\/3\/labels\?ids=i0,i1,/);
    assert.equal(new URL(urls[0], 'http://x').searchParams.get('ids').split(',').length, PER_REQUEST);
    while (release.length) { release.shift()(); await tick(); await tick(); }
    assert.equal(urls.length, 2);                                     // then the other 5
    assert.equal(most, AT_ONCE);
    assert.equal(running, 0);
    assert.ok(cards.every((li) => li.querySelector('.thumb-labels')));
  } finally {
    globalThis.fetch = real;
    document.body.innerHTML = '';
  }
});

test('#1957: a failed read leaves the thumbnails as they are and the next cards are still read', async () => {
  localStorage.clear();
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { ok: false, status: 500, text: async () => '{"detail":"down"}' }; };
  try {
    const thumbs = thumbLabels({ projectId: 3 });
    const li = card('a');
    thumbs.decorate(li, { id: 'a', labels: 1 });
    await tick(); await tick();
    assert.equal(li.querySelector('.thumb-labels'), null);
    const asked = withLabels();
    thumbs.decorate(card('b'), { id: 'b', labels: 1 });
    await tick(); await tick();
    assert.equal(calls, 1);
    assert.deepEqual(asked, ['b']);
  } finally {
    globalThis.fetch = real;
    document.body.innerHTML = '';
  }
});
