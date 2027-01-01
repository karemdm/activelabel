import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createGeometryStrip, ignoreSign, issueText, shapeOf, shownIssues } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/geometry_strip.js');

setMessages({
  'shapes.geo_name': '{label} #{n}', 'shapes.geo_count': '{index} of {total}', 'shapes.geo_tiny': '{name}: very small, {area} (limit {limit}).',
  'shapes.geo_duplicate': '{name}: almost the same as {other} (overlap {iou}).', 'shapes.geo_self_intersection': '{name}: the outline crosses itself.',
  'shapes.geo_ignored': 'Ignored: {name}.', 'shapes.geo_undo': 'Undo',
}, 'en');

const size = { width: 100, height: 100 };
const toasts = document.createElement('div');
toasts.id = 'toasts';

/** A strip over an editor with a duplicate pair and a tiny box; `kept` is what the images ignore. */
function make(labels = null, kept = {}) {
  const shown = { labels: labels ?? [{ label: 'car', bbox: [0.1, 0.1, 0.4, 0.4] }, { label: 'car', bbox: [0.1, 0.1, 0.4, 0.4] }, { label: 'dog', bbox: [0.9, 0.9, 0.01, 0.01] }], selected: null };
  const layers = { errors: document.createElement('div') };
  const element = document.createElement('div');
  const strip = createGeometryStrip({ projectId: 7, shapes: { labels: () => shown.labels, select: (place) => { shown.selected = place; } }, canvas: { layer: (name) => layers[name], element }, ignored: (id) => kept[id] ?? [], onIgnored: (id, list) => { kept[id] = list; } });
  document.body.replaceChildren(strip.element, element, toasts);
  return { strip, shown, kept, layer: layers.errors };
}

/** A server that keeps the ignores as the strip sends them, and the calls it got. */
function server(fail = false) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push([url, body]);
    if (fail) return { ok: false, status: 500, text: async () => JSON.stringify({ detail: 'down' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ ignored: body.on ? [{ kind: body.kind, shape: body.shape, at: 'now' }] : [] }) };
  };
  return calls;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const click = (selector) => document.querySelector(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

test('#4079: the strip shows one finding at a time, with its place in the list, and marks the object', () => {
  localStorage.clear();
  const { strip, layer } = make();
  assert.ok(strip.element.hidden, 'nothing before an image');
  strip.refresh('img1', size);
  assert.ok(!strip.element.hidden);
  assert.equal(document.querySelector('.geo-text').textContent, 'car #2: almost the same as car #1 (overlap 1.00).');
  assert.equal(document.querySelector('.geo-count').textContent, '1 of 2');
  assert.equal(layer.querySelectorAll('.geo-line').length, 2, 'the object and, dashed, the other one of the pair');
  assert.equal(layer.querySelectorAll('.geo-other').length, 2);
  click('.geo-next');
  assert.match(document.querySelector('.geo-text').textContent, /^dog #3: very small/);
  assert.equal(layer.querySelectorAll('.geo-line').length, 1);
  click('.geo-next');
  assert.equal(document.querySelector('.geo-count').textContent, '1 of 2', 'the arrow goes round');
});

test('#4079: Fix selects the object; the X hides the strip for this image only', () => {
  localStorage.clear();
  const { strip, shown, layer } = make();
  strip.refresh('img1', size);
  click('.geo-fix');
  assert.equal(shown.selected, 1);
  click('.geo-close');
  assert.ok(strip.element.hidden);
  assert.equal(layer.querySelectorAll('path').length, 0);
  strip.refresh('img2', size);
  assert.ok(!strip.element.hidden, 'another image shows it again');
  strip.refresh('img1', size);
  assert.ok(strip.element.hidden);
});

test('#4079: Ignore this is kept on the server with the image while the object does not change, and Undo brings it back', async () => {
  const calls = server();
  const { strip, shown, kept } = make();
  strip.refresh('img1', size);
  click('.geo-ignore');
  assert.equal(strip.issues().length, 1, 'the finding goes at once');
  assert.equal(document.querySelector('.geo-count').hidden, true, 'no count for one finding');
  const undo = [...document.querySelectorAll('.toast button')].find((b) => b.textContent === 'Undo');
  assert.ok(undo, 'the message offers Undo');
  await settle();
  assert.deepEqual(calls[0], ['/api/projects/7/geometry-ignored', { id: 'img1', kind: 'duplicate', shape: shapeOf(shown.labels[1]), on: true }]);
  assert.equal(kept.img1.length, 1, 'the image keeps what the server answered');
  const again = make(shown.labels, kept);
  again.strip.refresh('img1', size);
  assert.equal(again.strip.issues().length, 1, 'read from the image');
  shown.labels[1] = { label: 'car', bbox: [0.1, 0.1, 0.4, 0.41] };
  again.strip.refresh('img1', size);
  assert.equal(again.strip.issues().length, 2, 'a changed object is checked again');
  shown.labels[1] = { label: 'car', bbox: [0.1, 0.1, 0.4, 0.4] };
  strip.refresh('img1', size);
  undo.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle();
  assert.equal(calls[1][1].on, false);
  assert.equal(strip.issues().length, 2);
  assert.deepEqual(kept.img1, []);
});

test('#4079: an ignore the server refuses comes back on the strip', async () => {
  server(true);
  const { strip, kept } = make();
  strip.refresh('img1', size);
  click('.geo-ignore');
  assert.equal(strip.issues().length, 1);
  await settle();
  await settle();
  assert.equal(strip.issues().length, 2, 'the finding shows again');
  assert.deepEqual(kept.img1, []);
});

test('#4079: a finding counts unless ignored, and an ignore names the object at the stored precision', () => {
  const labels = [{ label: 'car', bbox: [0.1, 0.1, 0.01, 0.01], holes: [] }];
  assert.equal(shownIssues(labels, size, undefined).length, 1);
  assert.equal(ignoreSign({ kind: 'tiny' }, labels[0]), 'tiny:["car",[0.1,0.1,0.01,0.01],null,null]');
  assert.deepEqual(shownIssues(labels, size, undefined, [{ kind: 'tiny', shape: ['car', [0.1000000001, 0.1, 0.01, 0.01], null, []] }]), [], 'an empty part is none; six decimals');
  assert.equal(shownIssues(labels, size, undefined, [{ kind: 'duplicate', shape: shapeOf(labels[0]) }]).length, 1, 'another kind');
});

test('#4079: the words of a finding name the object by class and number', () => {
  assert.equal(issueText({ place: 0, kind: 'self_intersection', values: {} }, [{ label: 'road' }]), 'road #1: the outline crosses itself.');
  const strip = make([{ label: 'a', bbox: [0.1, 0.1, 0.3, 0.3] }]).strip;
  strip.refresh('img1', size);
  assert.ok(strip.element.hidden, 'no finding, no strip');
});
