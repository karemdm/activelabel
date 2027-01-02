import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, Event: window.Event, KeyboardEvent: window.KeyboardEvent, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { openLightbox, lightboxPosition } = await import('../../../../src/activelabel/web/static/js/cv/images/lightbox.js');

setMessages({ 'grid.range': '{from}–{to} of {total}', 'grid.empty': 'No images', 'tag.dark': 'Dark', 'lightbox.prev': 'Previous', 'lightbox.next': 'Next',
  'uniq.value': 'Uniqueness {value}', 'lightbox.uniqueness': 'Uniqueness', 'lightbox.uniqueness_help': '0 is almost the same as another image.', 'grid.value_edit': 'Edit {target}', 'gal.labels_n_one': '{n} annotation', 'gal.labels_n_other': '{n} annotations', 'grid.value_invalid': '{target} needs a number.' }, 'en');

const images = (n) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, name: `img${i}.png`, issues: i === 0 ? ['dark'] : [] }));


/* ---- the image window: zoom keys in a field, the class list and the counter (#853) ---- */

/** Opens the window on `count` images whose labels answer has two classes; resolves with the dialog. */
async function openWithClasses(count = 3, start = 0) {
  const labels = [
    { label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] },
    { label: 'dog', bbox: [0.5, 0.5, 0.3, 0.3] },
  ];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels, classes: ['cat', 'dog'], revision: 'r', tags: [] }) });
  setMessages({ 'lightbox.annots': 'Annotations', 'lightbox.position': '{n} of {total}', 'lightbox.prev': 'Previous', 'lightbox.next': 'Next', 'lightbox.zoom_in': 'Zoom in', 'lightbox.zoom_out': 'Zoom out', 'lightbox.zoom_fit': 'Fit' }, 'en');
  openLightbox(3, images(count), start);
  const box = document.querySelector('dialog.lightbox');
  await tick(); await tick();
  return box;
}

test('the lightbox shows one image and moves with its buttons', () => {
  openLightbox(3, images(2), 0);
  const box = document.querySelector('dialog.lightbox');
  assert.ok(box.hasAttribute('open'));
  assert.equal(box.querySelector('h2').textContent, 'img0.png');
  assert.equal(box.querySelector('img').getAttribute('src'), '/api/projects/3/images/i0/file');
  assert.equal(box.querySelector('[data-nav="prev"]').disabled, true);
  box.querySelector('[data-nav="next"]').click();
  assert.equal(box.querySelector('h2').textContent, 'img1.png');
  assert.equal(box.querySelector('[data-nav="next"]').disabled, true);
  box.close();
});

test('#706: the lightbox offers "Edit in FiftyOne" for the image shown, not for an excluded one', () => {
  openLightbox(3, images(2), 0);
  const box = document.querySelector('dialog.lightbox');
  assert.equal(box.querySelector('[data-action="edit-fo"]'), null);  // no edit given: nothing offered
  box.close();
  const edited = [];
  const items = images(2);
  items[1].status = 'excluded';
  openLightbox(3, items, 0, { edit: (img) => edited.push(img.id) });
  const button = box.querySelector('[data-action="edit-fo"]');
  assert.ok(button && button.classList.contains('primary'));
  button.click();
  assert.deepEqual(edited, ['i0']);
  assert.equal(box.hasAttribute('open'), false);  // the lightbox closes: the App opens in a new tab
  openLightbox(3, items, 1, { edit: (img) => edited.push(img.id) });
  assert.equal(box.querySelector('[data-action="edit-fo"]'), null);
  box.close();
});

test('#339: the lightbox reads the labels of each image it shows, once, and draws them over the image', async () => {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.4, 0.4] }], classes: ['cat'], revision: 'r', tags: [] }) };
  };
  setMessages({ 'lightbox.annots': 'Annotations', 'lightbox.annot_show': 'Show annotations' }, 'en');
  try {
    openLightbox(3, images(2), 0);
    const box = document.querySelector('dialog.lightbox');
    await tick(); await tick();
    assert.deepEqual(asked, ['/api/projects/3/images/i0/labels']);
    assert.ok(box.querySelector('.lb-frame img') && box.querySelector('.lb-host rect'));
    box.querySelector('[data-nav="next"]').click();
    await tick(); await tick();
    assert.deepEqual(asked, ['/api/projects/3/images/i0/labels', '/api/projects/3/images/i1/labels']);
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#864: the image window opens with the focus on the next image and has one primary action at most', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [] }) });
  try {
    openLightbox(3, images(2), 0, { edit: () => {}, similar: () => {}, changed: () => {} });
    const box = document.querySelector('dialog.lightbox');
    assert.equal(document.activeElement, box.querySelector('[data-nav="next"]'));
    assert.equal(box.querySelectorAll('.btn.primary').length, 1);
    box.close();
    openLightbox(3, images(1), 0);
    assert.equal(document.activeElement, box.querySelector('.lightbox-head .icon-btn'));   // one image: Close
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#864: the image window zooms with its buttons, and the arrow keys still move to the next image', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [] }) });
  try {
    openLightbox(3, images(2), 0);
    const box = document.querySelector('dialog.lightbox');
    const view = box.querySelector('.lb-view');
    Object.defineProperty(view, 'clientWidth', { value: 400 });
    Object.defineProperty(view, 'clientHeight', { value: 200 });
    const button = (z) => box.querySelector(`.lb-zoom-bar [data-zoom="${z}"]`);
    assert.ok(button('−').disabled && button('fit').disabled && !button('+').disabled);
    button('+').click();
    assert.match(box.querySelector('.lb-zoom').style.transform, /scale\(1\.5\)/);
    assert.ok(!button('−').disabled && !button('fit').disabled);
    button('fit').click();
    assert.equal(box.querySelector('.lb-zoom').style.transform, '');
    button('+').click();
    const key = (k) => box.dispatchEvent(new window.KeyboardEvent('keydown', { key: k }));
    key('0');
    assert.equal(box.querySelector('.lb-zoom').style.transform, '');   // 0 fits the image
    key('+');
    assert.match(box.querySelector('.lb-zoom').style.transform, /scale\(1\.5\)/);
    key('-');
    assert.equal(box.querySelector('.lb-zoom').style.transform, '');
    assert.equal(button('+').getAttribute('aria-keyshortcuts'), '+');
    key('+');
    key('ArrowRight');
    assert.equal(box.querySelector('h2').textContent.replace(/\u200b/g, ''), 'img1.png');
    assert.equal(box.querySelector('.lb-zoom').style.transform, '');   // the next image opens whole
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#853: the zoom keys do nothing in a field or with Ctrl, Alt or Meta, and 0 and + work without them', async () => {
  const real = globalThis.fetch;
  try {
    const box = await openWithClasses();
    const transform = () => box.querySelector('.lb-zoom').style.transform;
    const field = document.createElement('input');
    box.append(field);
    const press = (target, key, extra = {}) => target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, ...extra }));
    press(field, '+');
    assert.equal(transform(), '', 'a field keeps its keys');
    for (const extra of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      press(box, '+', extra);
      assert.equal(transform(), '', `no zoom with ${Object.keys(extra)[0]}`);
    }
    press(box, '=');
    assert.match(transform(), /scale\(1\.5\)/, '= is + without Shift');
    press(box, '+');
    assert.match(transform(), /scale\(2\.25\)/);
    press(box, '0');
    assert.equal(transform(), '');
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#853: a class checkbox in the list hides and shows that class on the image, not the others', async () => {
  const real = globalThis.fetch;
  try {
    const box = await openWithClasses();
    const boxes = [...box.querySelectorAll('.lb-legend input[type="checkbox"]')];
    assert.equal(boxes.length, 2);
    assert.ok(boxes.every((b) => b.checked));
    const cat = () => box.querySelector('.lb-host [data-label="cat"]');
    const dog = () => box.querySelector('.lb-host [data-label="dog"]');
    boxes[0].checked = false;
    boxes[0].dispatchEvent(new window.Event('change'));
    assert.ok(cat().classList.contains('is-cls-off'));
    assert.equal(dog().classList.contains('is-cls-off'), false);
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new window.Event('change'));
    assert.equal(cat().classList.contains('is-cls-off'), false);
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#853: the counter follows the arrows, and the buttons stop at the first and the last image', async () => {
  const real = globalThis.fetch;
  try {
    const box = await openWithClasses(3, 0);
    const counter = () => box.querySelector('.lb-position').textContent;
    const prev = () => box.querySelector('[data-nav="prev"]');
    const next = () => box.querySelector('[data-nav="next"]');
    assert.equal(counter(), '1 of 3');
    assert.equal(prev().disabled, true);
    next().click();
    await tick(); await tick();
    assert.equal(counter(), '2 of 3');
    box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await tick(); await tick();
    assert.equal(counter(), '3 of 3');
    assert.equal(next().disabled, true);
    box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
    assert.equal(counter(), '3 of 3', 'the last image has no next');
    box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    await tick(); await tick();
    assert.equal(counter(), '2 of 3');
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#339: the lightbox says the position among all the images and the Task of the image', () => {
  assert.deepEqual(lightboxPosition(60, 8, 60, 105), { n: 69, total: 105 });   // the second page, the ninth image
  assert.deepEqual(lightboxPosition(0, 2, 5), { n: 3, total: 5 });              // no total given: the images it holds
  setMessages({ 'lightbox.position': '{n} of {total}', 'lightbox.task': 'Task' }, 'en');
  const items = images(2).map((x) => ({ ...x, task: { id: 4, name: 'Streets' } }));
  openLightbox(3, items, 1, { offset: 60, total: 105 });
  const box = document.querySelector('dialog.lightbox');
  assert.equal(box.querySelector('.lb-position').textContent, '62 of 105');
  assert.match(box.querySelector('.lb-task').textContent, /Task: Streets/);
  box.close();
  openLightbox(3, images(2), 0);
  assert.equal(box.querySelector('.lb-position').textContent, '1 of 2');
  assert.equal(box.querySelector('.lb-task'), null);
  box.close();
});

test('the lightbox says the time and the frame of an image that comes from a video, and nothing for the others', () => {
  setMessages({ 'lightbox.position': '{n} of {total}', 'video.frame_alt': 'Frame {n}' }, 'en');
  const frames = [{ id: 'f0', name: 'v/frame_000075.jpg', issues: [], video: 'abc', frame: 75, time: 125 }, ...images(1)];
  openLightbox(3, frames, 0);
  const box = document.querySelector('dialog.lightbox');
  assert.equal(box.querySelector('.lb-time').textContent, ' · 2:05 · Frame 75');
  box.close();
  openLightbox(3, frames, 1);
  assert.equal(box.querySelector('.lb-time'), null);
  box.close();
});

test('#339: Exclude and Include in the lightbox use the exclude and restore calls, then tell the panel', async () => {
  setMessages({ 'lightbox.exclude': 'Exclude', 'lightbox.include': 'Include again' }, 'en');
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/labels')) calls.push([url, init && init.body]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ changed: 1, labels: [], classes: [], revision: 'r', tags: [] }) };
  };
  let told = 0;
  try {
    openLightbox(3, images(2), 0);
    const box = document.querySelector('dialog.lightbox');
    assert.equal(box.querySelector('[data-action="exclusion"]'), null);   // only where the panel can follow the change
    box.close();
    openLightbox(3, images(2), 0, { changed: () => { told += 1; } });
    const button = () => box.querySelector('[data-action="exclusion"]');
    assert.equal(button().textContent, 'Exclude');
    button().click();
    await tick(); await tick();
    assert.deepEqual(calls[0], ['/api/projects/3/images/exclude', JSON.stringify({ ids: ['i0'], reason: 'manual' })]);
    assert.equal(button().textContent, 'Include again');
    button().click();
    await tick(); await tick();
    assert.deepEqual(calls[1], ['/api/projects/3/images/restore', JSON.stringify({ ids: ['i0'] })]);
    assert.equal(button().textContent, 'Exclude');
    assert.equal(told, 2);
    box.close();
  } finally { globalThis.fetch = real; }
});

test('the viewer shows the class of a classification image under its own heading, and nothing for an image without one (#2093)', () => {
  setMessages({ 'lightbox.classes': 'Classes' }, 'en');
  openLightbox(3, [{ id: 'k0', name: 'a.png', issues: [], classes: ['cat', 'tabby'] }, { id: 'k1', name: 'b.png', issues: [], classes: [] }], 0);
  const box = document.querySelector('dialog.lightbox');
  const heading = [...box.querySelectorAll('.lightbox-side h3')].find((h) => h.textContent === 'Classes');
  assert.ok(heading, 'the heading names the classes');
  assert.deepEqual([...heading.nextElementSibling.querySelectorAll('.chip')].map((c) => c.textContent), ['cat', 'tabby']);
  box.querySelector('[data-nav="next"]').click();
  assert.ok(![...box.querySelectorAll('.lightbox-side h3')].some((h) => h.textContent === 'Classes'), 'no classes: no heading');
  box.close();
});

test('#2269: the classes of the image are not repeated when the annotations list them, and Exclude sits apart after the facts', async () => {
  setMessages({ 'lightbox.classes': 'Classes', 'lightbox.annots': 'Annotations', 'lightbox.exclude': 'Exclude' }, 'en');
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.4, 0.4] }], classes: ['cat'], revision: 'r', tags: [] }) });
  try {
    openLightbox(3, [{ id: 'k0', name: 'a.png', issues: [], classes: ['cat'] }], 0, { changed: () => {}, annotate: true });
    const box = document.querySelector('dialog.lightbox');
    assert.equal(box.querySelector('.lb-classes').hidden, false, 'until the annotations are listed the classes show');
    await tick(); await tick();
    assert.equal(box.querySelector('.lb-classes').hidden, true, 'the list of annotations names the class once');
    assert.equal(box.querySelector('.lightbox-actions [data-action="exclusion"]'), null, 'not among the actions');
    const danger = box.querySelector('.lightbox-side > .lightbox-danger');
    assert.ok(danger && danger === box.querySelector('.lightbox-side').lastElementChild, 'at the end of the panel');
    assert.ok(danger.querySelector('.danger-outline[data-action="exclusion"]'));
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#1483: a project of a type the annotator labels gets "Open in annotator" in the lightbox, a link to the annotator on the image shown', async () => {
  document.querySelectorAll('dialog.lightbox').forEach((old) => old.remove());   // a test above took the lightbox out of the page: the window makes itself again
  setMessages({ 'lightbox.annotate': 'Open in annotator' }, 'en');
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [], revision: 'r', tags: [] }) });
  try {
    const items = images(2);
    items[1].status = 'excluded';
    openLightbox(3, items, 0, { annotate: true });
    const box = document.querySelector('dialog.lightbox');
    assert.equal(box.querySelector('[data-action="edit-fo"]'), null);
    const link = box.querySelector('[data-action="annotate"]');
    assert.equal(link.getAttribute('href'), '/projects/3/annotate?image=i0');
    assert.equal(link.textContent, 'Open in annotator');
    box.close();
    box.close();
    openLightbox(3, items, 0, { annotate: true, edit: () => {} });   // the annotator is the main action, FiftyOne the secondary one (#1678)
    assert.ok(box.querySelector('[data-action="annotate"]').classList.contains('primary'));
    assert.ok(!box.querySelector('[data-action="edit-fo"]').classList.contains('primary'));
    box.close();
    openLightbox(3, items, 1, { annotate: true });   // an excluded image is not annotated
    assert.equal(box.querySelector('[data-action="annotate"]'), null);
    box.close();
    openLightbox(3, items, 0);   // a project that is not keypoints: no link
    assert.equal(box.querySelector('[data-action="annotate"]'), null);
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#2016: the open window is drawn again when the language changes (its labels name the zoom, the numbers and the tags)', async () => {
  document.querySelectorAll('dialog.lightbox').forEach((old) => old.remove());
  setMessages({ 'lightbox.position': '{n} of {total}', 'lightbox.zoom_fit': 'Fit' }, 'en');
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [], revision: 'r', tags: [] }) });
  openLightbox(3, images(2), 0);
  const box = document.querySelector('dialog.lightbox');
  assert.equal(box.querySelector('[data-zoom="fit"]').textContent, 'Fit');
  setMessages({ 'lightbox.zoom_fit': 'Ajustar', 'lightbox.annots': 'Anotações', 'lightbox.position': '{n} de {total}', 'lightbox.prev': 'Anterior', 'lightbox.next': 'Próxima', 'lightbox.zoom_in': 'Aumentar', 'lightbox.zoom_out': 'Diminuir' }, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(box.querySelector('[data-zoom="fit"]').textContent, 'Ajustar');
  assert.match(box.querySelector('.lb-position').textContent, /1 de 2/);
  box.close();
});

test('#2545: the window of the worst images of a model asks the evaluation, not the labels, for each image', async () => {
  await tick(); await tick();   // what an earlier test left in flight is done
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = url.includes('/evaluation/') ? { kind: 'classification', note: { truth: 'a', prediction: 'b', score: 0.4 } } : { labels: [], classes: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  openLightbox(3, images(2), 0, { evaluation: 5 });
  const box = document.querySelector('dialog.lightbox');
  await tick(); await tick(); await tick();
  const evaluated = () => asked.filter((url) => url.includes('/evaluation/'));   // a window of an earlier test may still ask for labels
  assert.deepEqual(evaluated(), ['/api/projects/3/models/5/evaluation/images/i0']);
  box.close();
  openLightbox(3, images(2), 1, { evaluation: 5 });
  await tick(); await tick(); await tick();
  assert.deepEqual(evaluated().slice(-1), ['/api/projects/3/models/5/evaluation/images/i1']);
  box.close();
});

test('#3331: pressing an arrow keeps it under the pointer: the press nudge adds to its centring instead of replacing it', () => {
  const css = (name) => readFileSync(new URL(`../../../../src/activelabel/web/static/css/${name}`, import.meta.url), 'utf8');
  const press = css('components.css').split('\n').find((line) => line.startsWith('.btn:active'));
  assert.ok(press, 'a rule for a pressed button');
  assert.doesNotMatch(press.split('/*')[0], /transform:/, 'a transform on press would replace translateY(-50%) and drop the arrow half its height');
  assert.match(press, /translate: 0 0\.5px/);
  assert.match(css('dialogs.css'), /\.lightbox-stage \.lb-nav \{[^}]*transform: translateY\(-50%\)/);
});

test('#4120: opened from a grid, the foot edits the tags of the image shown and ends with Close and Open in annotator; the grid is told a tag changed', async () => {
  document.querySelectorAll('dialog.lightbox').forEach((old) => old.remove());
  setMessages({ 'common.close': 'Close', 'lightbox.annotate': 'Open in annotator', 'tags.title': 'Tags', 'tags.count': '{n} of {total}', 'tags.added_one': 'Tag {name} added to {n} image.', 'tags.added_other': 'Tag {name} added to {n} images.' }, 'en');
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    if (init && init.method === 'POST') asked.push([String(url), JSON.parse(init.body)]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [], revision: 'r', tags: [], total: 1, changed: 1 }) };
  };
  try {
    const items = images(2);
    items[0].tags = ['night'];
    const closed = [];
    openLightbox(3, items, 0, { annotate: true, onClose: (shown) => closed.push(shown) });
    const box = document.querySelector('dialog.lightbox');
    const foot = box.querySelector(':scope > .lightbox-foot');
    assert.ok(foot && box.querySelector(':scope > .lightbox-body').nextElementSibling === foot, 'under the image and its panel');
    assert.equal(box.querySelector('.lb-tags'), null, 'the tags are not listed twice');
    assert.deepEqual([...foot.querySelectorAll('.tag-chip .tag-name')].map((b) => b.textContent.trim().split(/\s/)[0]), ['night']);
    const actions = foot.querySelector('.lightbox-foot-actions');
    assert.deepEqual([...actions.children].map((b) => b.dataset.action), ['close', 'annotate'], 'Close, then the main action');
    assert.ok(actions.querySelector('[data-action="annotate"]').classList.contains('primary'));
    assert.equal(box.querySelector('.lightbox-side [data-action="annotate"]'), null, 'no longer at the top of the panel');

    const input = foot.querySelector('.tag-input');
    input.value = 'blurry';
    foot.querySelector('.tag-add').requestSubmit();
    await tick(); await tick();
    assert.deepEqual(asked.at(-1), ['/api/projects/3/curation/scope/tag', { ids: ['i0'], tag: 'blurry' }]);
    assert.deepEqual(items[0].tags, ['night', 'blurry'], 'the image shown has the tag at once');

    input.focus();
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.match(box.getAttribute('aria-label'), /img0\.png$/, 'an arrow in the tag box moves its caret, not the image');
    assert.equal(box.querySelector('.lightbox-foot .tag-input'), input, 'the window is not drawn again');

    actions.querySelector('[data-action="close"]').click();
    box.dispatchEvent(new window.Event('close'));
    assert.equal(box.open, false);
    assert.deepEqual(closed, [{ position: 0, id: 'i0', tagged: true }], 'the grid reads its page again and focuses the thumbnail');
  } finally { globalThis.fetch = real; }
});

test('#4120: a window not opened from a grid lists the tags without editing them, and still closes from its foot', async () => {
  document.querySelectorAll('dialog.lightbox').forEach((old) => old.remove());
  setMessages({ 'common.close': 'Close', 'lightbox.tags': 'Tags' }, 'en');
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [], revision: 'r', tags: [] }) });
  try {
    const items = images(1);
    items[0].tags = ['night'];
    openLightbox(3, items, 0);
    const box = document.querySelector('dialog.lightbox');
    assert.equal(box.querySelector('.tag-editor'), null);
    assert.equal(box.querySelector('.lb-tags .tag-user').textContent, 'night');
    assert.deepEqual([...box.querySelectorAll('.lightbox-foot-actions > *')].map((b) => b.dataset.action), ['close']);
    box.querySelector('[data-action="close"]').click();
    assert.equal(box.open, false);
  } finally { globalThis.fetch = real; }
});

test('#4531: after Exclude in the window, the next page starts one image earlier, so no image is skipped', async () => {
  setMessages({ 'lightbox.exclude': 'Exclude', 'lightbox.include': 'Include again' }, 'en');
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ changed: 1, labels: [], classes: [], revision: 'r', tags: [] }) });
  const fetchPage = async (offset) => { asked.push(offset); return { items: images(2), total: 5 }; };
  try {
    openLightbox(3, images(2), 1, { changed: () => {}, fetchPage, size: 2, offset: 0, total: 6, listStatus: 'active' });
    const box = document.querySelector('dialog.lightbox');
    box.querySelector('[data-action="exclusion"]').click();
    await tick(); await tick();
    box.querySelector('[data-nav="next"]').click();
    await tick(); await tick();
    assert.deepEqual(asked, [1], 'the image after the excluded one is now at offset 1, not 2');
    box.close();
    openLightbox(3, images(2), 1, { changed: () => {}, fetchPage, size: 2, offset: 0, total: 6, listStatus: 'all' });
    box.querySelector('[data-action="exclusion"]').click();
    await tick(); await tick();
    box.querySelector('[data-nav="next"]').click();
    await tick(); await tick();
    assert.deepEqual(asked, [1, 2], 'a list of every status keeps the excluded image: no shift');
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#4599: the foot flags the image for review above its tags; an ignored image has no flag and says so in the head', async () => {
  document.querySelectorAll('dialog.lightbox').forEach((old) => old.remove());
  setMessages({ 'annotator.flag_title': 'Flag for review', 'grid.excluded': 'Ignored', 'lightbox.position': '{n} of {total}' }, 'en');
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [], revision: 'r', tags: [] }) });
  try {
    const items = images(2);
    items[1].status = 'excluded';
    openLightbox(3, items, 0, { onClose: () => {} });
    const box = document.querySelector('dialog.lightbox');
    const extra = box.querySelector('.lightbox-foot > .lightbox-extra');
    assert.deepEqual([...extra.children].map((c) => c.className), ['lightbox-flag', 'lightbox-tags'], 'the flag, then the tags, as in the CL');
    assert.equal(box.querySelector('.lb-where .tag-excluded'), null);
    box.querySelector('[data-nav="next"]').click();
    assert.equal(box.querySelector('.lightbox-flag'), null, 'the server flags only images in the project');
    assert.ok(box.querySelector('.lb-where .tag-excluded'), 'the badge is in the head line');
    assert.equal(box.querySelector('.lightbox-side > p > .tag-excluded'), null, 'not among the facts');
    box.close();
  } finally { globalThis.fetch = real; }
});
