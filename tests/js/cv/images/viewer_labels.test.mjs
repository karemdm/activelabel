import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const {
  containedRect, shapesOf, anchorOf, legendOf, chipText, annotationLayer, legendList, showClass, placeLayer,
  mountAnnotations, showAnnotations, rememberShow, attributeList,
} = await import('../../../../src/activelabel/web/static/js/cv/images/viewer_labels.js');

setMessages({
  'lightbox.annots': 'Annotations', 'lightbox.annot_show': 'Show annotations', 'lightbox.annot_hide': 'Hide annotations', 'lightbox.annot_pref': 'For every image', 'lightbox.annot_none': 'No annotations on this image.',
  'lightbox.attributes': 'Attributes', 'lightbox.attr_default': 'Default value', 'attr.yes': 'yes', 'attr.no': 'no',
  'lightbox.annot_error': 'Could not load.', 'lightbox.annot_pre': '{n} pre-annotated', 'lightbox.annot_pre_key': 'Dashed means pre-annotation.',
}, 'en');

const CLASSES = ['cat', 'dog'];

test('#339: the image is drawn inside its box like object-fit: contain, and the layer covers just that', () => {
  assert.deepEqual(containedRect(400, 400, 200, 100), { x: 0, y: 100, w: 400, h: 200 });   // wide image: bars above and below
  assert.deepEqual(containedRect(400, 200, 100, 200), { x: 150, y: 0, w: 100, h: 200 });   // tall image: bars at the sides
  assert.deepEqual(containedRect(0, 0, 10, 10), { x: 0, y: 0, w: 0, h: 0 });               // not laid out yet
  assert.deepEqual(containedRect(300, 150, 0, 0), { x: 0, y: 0, w: 300, h: 150 });         // size unknown: the whole box
});

test('#339: coordinates are relative 0..1 and become percent of the image, clamped to it', () => {
  const [box] = shapesOf([{ label: 'cat', bbox: [0.1, 0.2, 0.5, 0.9] }], CLASSES);
  assert.equal(box.kind, 'box');
  assert.deepEqual(box.bbox, { x: 10, y: 20, w: 50, h: 80 });   // 0.9 high from 0.2 fits: 80 left, not 90
  const [out] = shapesOf([{ label: 'cat', bbox: [0.8, 0.5, 0.5, 0.2] }], CLASSES);
  assert.deepEqual(out.bbox, { x: 80, y: 50, w: 20, h: 20 });   // cut at the right edge
  const [poly] = shapesOf([{ label: 'dog', polygons: [[[0, 0], [1.5, 0], [0.5, 0.25]]] }], CLASSES);
  assert.equal(poly.kind, 'polygon');
  assert.deepEqual(poly.rings, [[[0, 0], [100, 0], [50, 25]]]);
  assert.equal(poly.colour, 'var(--cat-2-dark)');   // the photo is a dark ground
  assert.equal(poly.swatch, 'var(--cat-2)');         // the legend follows the theme
});

test('#339: keypoints keep hidden and visible points and drop the ones not labeled', () => {
  const [kp] = shapesOf([{ label: 'person', keypoints: [[0.1, 0.1, 2], [0.2, 0.3, 1], [0.9, 0.9, 0]] }], ['person']);
  assert.equal(kp.kind, 'keypoints');
  assert.deepEqual(kp.points, [{ x: 10, y: 10, v: 2 }, { x: 20, y: 30, v: 1 }]);
  assert.equal(kp.bbox, null);
  assert.deepEqual(anchorOf(kp), { x: 10, y: 10 });
});

test('#339: a classification label has no geometry, a regression value is not drawn, a score marks a pre-annotation', () => {
  const shapes = shapesOf([{ label: 'cat' }, { label: 'height', value: 1.8 }, { label: 'dog', bbox: [0, 0, 0.1, 0.1], score: 0.874, model: 'm1' }], CLASSES);
  assert.deepEqual(shapes.map((s) => [s.kind, s.pre]), [['class', false], ['box', true]]);
  assert.equal(anchorOf(shapes[0]), null);
  assert.equal(chipText(shapes[0]), 'cat');
  assert.equal(chipText(shapes[1]), 'dog 87%');
  assert.deepEqual(shapesOf(null, CLASSES), []);
});

test('#339: the legend counts per class, most frequent first, and counts the pre-annotations', () => {
  const shapes = shapesOf([
    { label: 'dog', bbox: [0, 0, 0.1, 0.1] }, { label: 'cat', bbox: [0.2, 0, 0.1, 0.1] }, { label: 'cat', bbox: [0.4, 0, 0.1, 0.1], score: 0.5 }], CLASSES);
  assert.deepEqual(legendOf(shapes).map((e) => [e.name, e.count, e.pre]), [['cat', 2, 1], ['dog', 1, 0]]);
  const list = legendList(shapes);
  assert.match(list.textContent, /cat\s*× 2\s*1 pre-annotated/);
  assert.equal(list.querySelectorAll('li').length, 2);
});

test('#4599: the class of the whole image is listed without a count; a class with objects keeps it', () => {
  const shapes = shapesOf([{ label: 'cat' }, { label: 'dog', bbox: [0, 0, 0.1, 0.1] }], CLASSES);
  assert.deepEqual(legendOf(shapes).map((e) => [e.name, e.whole]), [['cat', true], ['dog', false]]);
  const items = [...legendList(shapes).querySelectorAll('li')].map((li) => li.textContent);
  assert.deepEqual(items, ['cat', 'dog× 1']);
});

test('#864: given the layer, each class of the list has a checkbox that hides its objects on the image', () => {
  const shapes = shapesOf([{ label: 'dog', bbox: [0, 0, 0.1, 0.1] }, { label: 'cat', bbox: [0.2, 0, 0.1, 0.1] }, { label: 'cat', bbox: [0.4, 0, 0.1, 0.1] }], CLASSES);
  const host = document.createElement('div');
  host.append(annotationLayer(shapes));
  const list = legendList(shapes, host);
  const boxes = [...list.querySelectorAll('input[type="checkbox"]')];
  assert.deepEqual(boxes.map((b) => [b.checked, list.querySelector(`label[for="${b.id}"]`).textContent]), [[true, 'cat× 2'], [true, 'dog× 1']]);
  boxes[0].checked = false;
  boxes[0].dispatchEvent(new window.Event('change'));
  const off = [...host.querySelectorAll('.is-cls-off')].map((n) => n.getAttribute('data-label'));
  assert.ok(off.length >= 2 && off.every((name) => name === 'cat'));   // both boxes and their names
  showClass(host, 'cat', true);
  assert.equal(host.querySelectorAll('.is-cls-off').length, 0);
  assert.equal(legendList(shapes).querySelector('input'), null);   // no layer: a plain list
});

test('#339: the layer draws boxes, polygons and keypoints, dashed when pre-annotated, with named chips', () => {
  const layer = annotationLayer(shapesOf([
    { label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] },
    { label: 'dog', polygons: [[[0.5, 0.5], [0.9, 0.5], [0.7, 0.9]]], score: 0.9 },
    { label: 'cat', keypoints: [[0.3, 0.3, 2], [0.4, 0.4, 1]] },
    { label: 'cat' }], CLASSES));
  assert.equal(layer.querySelectorAll('rect.lb-shape').length, 1);
  assert.equal(layer.querySelector('rect').getAttribute('width'), '30');
  const polygon = layer.querySelector('polygon');
  assert.equal(polygon.getAttribute('points'), '50,50 90,50 70,90');
  assert.ok(polygon.getAttribute('class').includes('is-pre'));
  assert.equal(layer.querySelectorAll('.lb-dot').length, 2);
  assert.equal(layer.querySelectorAll('.lb-dot.is-hidden').length, 1);
  assert.deepEqual([...layer.querySelectorAll('.lb-chip')].map((c) => c.textContent), ['cat', 'dog 90%', 'cat', 'cat']);
  assert.ok(layer.querySelector('.lb-corner .lb-chip.static'));   // the class of the whole image
  assert.equal(layer.getAttribute('aria-hidden'), 'true');
  assert.equal(layer.querySelector('rect').getAttribute('style'), '--c: var(--cat-1-dark);');
});

test('#339: the layer is placed over the drawn image, not over its letterboxed box', () => {
  const photo = document.createElement('img');
  const host = document.createElement('div');
  Object.defineProperty(photo, 'clientWidth', { value: 400 });
  Object.defineProperty(photo, 'clientHeight', { value: 400 });
  placeLayer(photo, host, { w: 200, h: 100 });
  assert.deepEqual([host.style.left, host.style.top, host.style.width, host.style.height], ['0px', '100px', '400px', '200px']);
});

test('#339: the choice to show the annotations is remembered, on by default', () => {
  localStorage.clear();
  assert.equal(showAnnotations(4), true);
  rememberShow(4, false);
  assert.equal(showAnnotations(4), false);
  assert.equal(showAnnotations(5), true);   // another project keeps its own choice (#1686)
  rememberShow(4, true);
  assert.equal(showAnnotations(4), true);
});


async function mountWith(answer) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = JSON.stringify(answer);
    return { ok: true, status: 200, text: async () => body };
  };
  const host = document.createElement('div');
  const panel = document.createElement('div');
  try { mountAnnotations(4, 'abc', host, panel); await tick(); await tick(); } finally { globalThis.fetch = real; }
  return { asked, host, panel };
}

test('#339: opening an image makes one request and fills the layer and the panel, and the toggle hides the layer', async () => {
  localStorage.clear();
  const { asked, host, panel } = await mountWith({ labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2] }], classes: CLASSES, revision: 'r', tags: [] });
  assert.deepEqual(asked, ['/api/projects/4/images/abc/labels']);
  assert.ok(host.querySelector('rect'));
  assert.match(panel.textContent, /Annotations/);
  assert.match(panel.textContent, /cat\s*× 1/);
  const button = panel.querySelector('[data-action="toggle-annotations"]');
  assert.equal(button.textContent, 'Hide annotations');   // the name says what a click does (#1099)
  assert.equal(button.title, 'For every image');
  button.click();
  assert.equal(button.textContent, 'Show annotations');
  assert.ok(host.classList.contains('is-off'));
  assert.equal(showAnnotations(4), false);
  button.click();
  assert.equal(button.textContent, 'Hide annotations');
  assert.equal(host.classList.contains('is-off'), false);
  assert.equal(panel.querySelector('.lb-pre-key'), null);   // no pre-annotation: no key
});

test('#339: pre-annotations get a key in the panel; an image without labels says so; regression only shows nothing', async () => {
  const pre = await mountWith({ labels: [{ label: 'cat', bbox: [0, 0, 0.5, 0.5], score: 0.7, model: 'm1' }], classes: CLASSES });
  assert.match(pre.panel.querySelector('.lb-pre-key').textContent, /pre-annotation/);
  const none = await mountWith({ labels: [], classes: CLASSES });
  assert.match(none.panel.textContent, /No annotations on this image/);
  assert.equal(none.host.childNodes.length, 0);
  const regression = await mountWith({ labels: [{ label: 'height', value: 1.8 }], classes: ['height'] });
  assert.equal(regression.panel.textContent, '');
});

test('#339: a failed request is said in the panel, a cancelled one is silent', async () => {
  const real = globalThis.fetch;
  const host = document.createElement('div');
  const panel = document.createElement('div');
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
  try { mountAnnotations(4, 'abc', host, panel); await tick(); await tick(); } finally { globalThis.fetch = real; }
  assert.match(panel.textContent, /Could not load/);
  const quiet = document.createElement('div');
  globalThis.fetch = async (url, init) => { init.signal.throwIfAborted(); return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))); };
  try { mountAnnotations(4, 'abc', host, quiet).abort(); await tick(); await tick(); } finally { globalThis.fetch = real; }
  assert.equal(quiet.textContent, '');
});

const FACE = { names: ['nose', 'left_eye', 'right_eye'], flip_pairs: [[1, 2]], skeleton: [[0, 1], [0, 2], [1, 2]] };

test('#315: the skeleton lines join the labeled points the project says, and a line to a missing point is left out', () => {
  const [kp] = shapesOf([{ label: 'cat', keypoints: [[0.2, 0.2, 2], [0.4, 0.2, 1], [0.9, 0.9, 0]] }], CLASSES, FACE);
  assert.deepEqual(kp.lines, [{ from: { x: 20, y: 20, v: 2, name: 'nose' }, to: { x: 40, y: 20, v: 1, name: 'left_eye' } }]);
  assert.deepEqual(kp.points.map((p) => p.name), ['nose', 'left_eye']);   // the point not labeled is not drawn
});

test('#315: without a schema (an old project) there are no lines and no names, as before', () => {
  const labels = [{ label: 'cat', keypoints: [[0.2, 0.2, 2], [0.4, 0.2, 1]] }];
  for (const schema of [undefined, null, { names: [], skeleton: [] }]) {
    const [kp] = shapesOf(labels, CLASSES, schema);
    assert.deepEqual(kp.lines, []);
    assert.deepEqual(kp.points, [{ x: 20, y: 20, v: 2 }, { x: 40, y: 20, v: 1 }]);
  }
});

test('#315: the layer draws one line per skeleton line (dashed for a pre-annotation) and names the dots', () => {
  const layer = annotationLayer(shapesOf([
    { label: 'cat', keypoints: [[0.2, 0.2, 2], [0.4, 0.2, 2], [0.3, 0.5, 2]] },
    { label: 'dog', keypoints: [[0.6, 0.6, 2], [0.7, 0.6, 2], [0.65, 0.8, 2]], score: 0.8 }], CLASSES, FACE));
  const lines = [...layer.querySelectorAll('line.lb-line')];
  assert.equal(lines.length, 6);
  assert.deepEqual(['x1', 'y1', 'x2', 'y2'].map((a) => lines[0].getAttribute(a)), ['20', '20', '40', '20']);
  assert.equal(lines[0].getAttribute('style'), '--c: var(--cat-1-dark);');
  assert.ok(lines.slice(3).every((l) => l.getAttribute('class').includes('is-pre')));
  assert.equal(lines[0].getAttribute('vector-effect'), 'non-scaling-stroke');
  assert.deepEqual([...layer.querySelectorAll('.lb-dot')].slice(0, 3).map((d) => d.getAttribute('title')), ['nose', 'left_eye', 'right_eye']);
});

test('#315: the viewer reads the schema from the labels answer and draws the skeleton', async () => {
  const { host } = await mountWith({ labels: [{ label: 'cat', keypoints: [[0.2, 0.2, 2], [0.4, 0.2, 2], [0.3, 0.5, 2]] }], classes: CLASSES, keypoints: FACE });
  assert.equal(host.querySelectorAll('line.lb-line').length, 3);
  const old = await mountWith({ labels: [{ label: 'cat', keypoints: [[0.2, 0.2, 2], [0.4, 0.2, 2]] }], classes: CLASSES });
  assert.equal(old.host.querySelectorAll('line.lb-line').length, 0);
  assert.equal(old.host.querySelectorAll('.lb-dot').length, 2);
});

const ATTRIBUTES = [
  { name: 'color', type: 'choice', options: ['red', 'blue'], default: 'red', classes: ['cat'] },
  { name: 'parked', type: 'bool', default: false, classes: [] },
];

test('#702: a shape has the values of the attributes of its class, the defaults filled in', () => {
  const [cat, dog] = shapesOf([{ label: 'cat', bbox: [0, 0, 0.1, 0.1], attributes: { color: 'blue' } }, { label: 'dog', bbox: [0, 0, 0.1, 0.1] }], CLASSES, null, ATTRIBUTES);
  assert.deepEqual(cat.values, [{ name: 'color', value: 'blue', isDefault: false }, { name: 'parked', value: false, isDefault: true }]);
  assert.deepEqual(dog.values, [{ name: 'parked', value: false, isDefault: true }]);
  assert.deepEqual(shapesOf([{ label: 'cat' }], CLASSES)[0].values, []);   // an old project, or an answer without attributes
});

test('#702: the attribute list names each object ("cat 1"), writes the values and mutes the default ones', () => {
  const shapes = shapesOf([
    { label: 'cat', bbox: [0, 0, 0.1, 0.1], attributes: { color: 'blue', parked: true } },
    { label: 'dog' },
    { label: 'cat', bbox: [0, 0.5, 0.1, 0.1] }], CLASSES, null, ATTRIBUTES);
  const list = attributeList(shapes);
  assert.equal(list.querySelector('h4').textContent, 'Attributes');
  const items = [...list.querySelectorAll('li')];
  assert.deepEqual(items.map((li) => li.querySelector('strong').textContent), ['cat 1', 'dog 1', 'cat 2']);
  assert.deepEqual([...items[0].querySelectorAll('.lb-attr')].map((n) => n.textContent), ['color: blue', 'parked: yes']);
  assert.equal(items[0].querySelectorAll('.is-default').length, 0);
  const last = [...items[2].querySelectorAll('.lb-attr')];
  assert.deepEqual(last.map((n) => [n.textContent, n.classList.contains('is-default'), n.getAttribute('title')]),
    [['color: red', true, 'Default value'], ['parked: no', true, 'Default value']]);
});

test('#702: no attribute list when no object has an attribute', () => {
  assert.equal(attributeList(shapesOf([{ label: 'cat', bbox: [0, 0, 0.1, 0.1] }], CLASSES, null, [])), null);
  assert.equal(attributeList([]), null);
});

test('#702: the viewer shows the attributes the labels answer carries, and nothing without them', async () => {
  const { panel } = await mountWith({ labels: [{ label: 'cat', bbox: [0, 0, 0.5, 0.5], attributes: { color: 'blue' } }], classes: CLASSES, attributes: ATTRIBUTES });
  assert.match(panel.querySelector('.lb-attrs').textContent, /cat 1.*color: blue.*parked: no/);
  const plain = await mountWith({ labels: [{ label: 'cat', bbox: [0, 0, 0.5, 0.5] }], classes: CLASSES });
  assert.equal(plain.panel.querySelector('.lb-attrs'), null);
});

test('#1503: the shapes and the legend use the colour the project gave the class', () => {
  const shapes = shapesOf([{ label: 'cat', bbox: [0, 0, 0.5, 0.5] }, { label: 'dog', bbox: [0, 0, 0.5, 0.5] }], CLASSES, null, [], { cat: '#aabbcc', dog: 'cat-5' });
  assert.deepEqual(shapes.map((s) => [s.colour, s.swatch]), [['#aabbcc', '#aabbcc'], ['var(--cat-5-dark)', 'var(--cat-5)']]);
  assert.deepEqual(legendOf(shapes).map((e) => e.swatch), ['#aabbcc', 'var(--cat-5)']);
});
