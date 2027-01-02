import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { KINDS, MAX_ROWS, MAX_CLASSES, classesText, compareLine, kindText, kindsLine, shownIds, changeRow, staleDialog, openStaleImages, refreshDialog } = await import('../../../../src/activelabel/web/static/js/cv/datasets/stale_images.js');

const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const IMAGES = [
  { id: 'a1', name: 'cars/a_1.jpg', kind: 'changed_images', revision: 'r1' },
  { id: 'b2', name: 'b.jpg', kind: 'excluded', revision: 'r2' },
  { id: 'c3', name: 'c.jpg', kind: 'outside', revision: 'r3' },
];
const FOUND = { count: 3, kinds: { changed_images: 1, added: 0, removed: 0, excluded: 1, restored: 0, outside: 1 }, images: IMAGES };

function stepOf() {
  const calls = [];
  return {
    calls, projectId: 7,
    ctx: { panels: { images: { showIds: (...a) => calls.push(['ids', ...a]) } } },
    showTab: (...a) => calls.push(['tab', ...a]),
  };
}

test('every kind of change has a text in both languages', () => {
  for (const kind of KINDS) {
    assert.ok(en[`ds.changes_kind_${kind}`] && pt[`ds.changes_kind_${kind}`], kind);
  }
  assert.equal(kindText('excluded'), 'Excluded');
});

test('kindsLine counts each kind that has images, in the order of the list', () => {
  assert.equal(kindsLine(FOUND.kinds), 'Annotation edited: 1 · Excluded: 1 · New: 1');
  assert.equal(kindsLine({}), '');
});

test('shownIds leaves out the excluded images, which the gallery does not show', () => {
  assert.deepEqual(shownIds(IMAGES), ['a1', 'c3']);
});

test('a row has the thumbnail, the name and what changed', () => {
  const row = changeRow(7, IMAGES[0]);
  assert.equal(row.dataset.kind, 'changed_images');
  assert.equal(row.querySelector('img').getAttribute('src'), '/api/projects/7/images/a1/thumb');
  assert.equal(row.querySelector('.stale-image-name').textContent, 'cars/a_1.jpg');
  assert.equal(row.querySelector('.stale-kind').textContent, 'Annotation edited');
});

test('the dialog lists the images and sends the ones the gallery shows to Images', () => {
  const step = stepOf();
  const dlg = staleDialog(step, 4, FOUND);
  assert.ok(dlg.open);
  assert.equal(dlg.querySelector('h2').textContent, 'Images that changed after version 4');
  assert.equal(dlg.querySelectorAll('.stale-image').length, 3);
  assert.equal(document.activeElement, dlg.querySelector('.stale-in-images'));
  assert.equal(dlg.querySelector('.stale-hidden').textContent, en['ds.changes_not_in_gallery'], 'the excluded image is not in the gallery');
  dlg.querySelector('.stale-in-images').click();
  assert.equal(dlg.isConnected, false, 'the dialog closes');
  assert.deepEqual(step.calls, [['ids', ['a1', 'c3'], null, '2 images changed after version 4'], ['tab', 'images', true]]);
});

test('a long list draws the first rows and says how many there are', () => {
  const many = Array.from({ length: MAX_ROWS + 5 }, (_, k) => ({ id: `i${k}`, name: `${k}.png`, kind: 'excluded', revision: '' }));
  const dlg = staleDialog(stepOf(), 2, { count: many.length, kinds: { excluded: many.length }, images: many });
  assert.equal(dlg.querySelectorAll('.stale-image').length, MAX_ROWS);
  assert.match(dlg.textContent, /Showing the first 200 of 205/);
  assert.equal(dlg.querySelector('.stale-in-images'), null, 'nothing the gallery can show');
  dlg.close();
});

test('openStaleImages reads the list of the version, or says what failed', async () => {
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(String(url)); return new Response(JSON.stringify(FOUND), { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  const dlg = await openStaleImages(stepOf(), 4);
  assert.deepEqual(asked, ['/api/projects/7/datasets/4/changes']);
  assert.equal(dlg.querySelectorAll('.stale-image').length, 3);
  dlg.close();
  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'gone' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  assert.equal(await openStaleImages(stepOf(), 9), null);
});

test('with a way to revert, a row offers it, and a new image says it has nothing to revert', () => {
  const asked = [];
  const row = changeRow(7, IMAGES[0], (list) => asked.push(list));
  assert.equal(row.querySelector('.stale-revert').textContent, en['ds.revert_one']);
  row.querySelector('.stale-revert').click();
  assert.deepEqual(asked, [[IMAGES[0]]]);
  const fresh = changeRow(7, IMAGES[2], () => {});
  assert.equal(fresh.querySelector('.stale-revert'), null);
  assert.equal(fresh.textContent.includes(en['ds.revert_none']), true);
  assert.equal(changeRow(7, IMAGES[0]).querySelector('.stale-revert'), null, 'no way to revert: no button');
});

test('the dialog offers to revert every image that can go back', () => {
  const dlg = staleDialog(stepOf(), 4, FOUND);
  assert.equal(dlg.querySelector('.stale-revert-all').textContent, 'Revert the 2 images to the version');
  assert.equal(dlg.querySelectorAll('.stale-revert').length, 2);
  dlg.close();
  const onlyNew = staleDialog(stepOf(), 4, { count: 1, kinds: { outside: 1 }, images: [IMAGES[2]] });
  assert.equal(onlyNew.querySelector('.stale-revert-all'), null);
  onlyNew.close();
});

test('after a revert the list and the counts are read again; an empty list says nothing else changed', async () => {
  const step = stepOf();
  let reloads = 0;
  step.reload = () => { reloads += 1; };
  const dlg = staleDialog(step, 4, FOUND);
  globalThis.fetch = async () => new Response(JSON.stringify({ count: 0, kinds: {}, images: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  await refreshDialog(step, 4, dlg);
  assert.equal(reloads, 1);
  assert.equal(dlg.querySelector('.stale-none').textContent, en['ds.changes_none']);
  assert.equal(dlg.querySelectorAll('.stale-image').length, 0);
  assert.equal(dlg.querySelector('.stale-revert-all'), null);
  dlg.close();
});

test('drawn again after a revert, the dialog keeps its title with the X and the counts of the page are read again', async () => {
  const step = stepOf();
  let counts = 0;
  step.refreshCounts = () => { counts += 1; };
  const dlg = staleDialog(step, 4, FOUND);
  const head = dlg.querySelector('.dlg-head');
  assert.ok(head && head.querySelector('[data-act="close"]'));
  globalThis.fetch = async () => new Response(JSON.stringify({ ...FOUND, count: 1, images: IMAGES.slice(0, 1) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  await refreshDialog(step, 4, dlg);
  assert.equal(counts, 1);
  assert.equal(dlg.querySelectorAll('.dlg-head').length, 1);
  assert.equal(dlg.querySelector('.dialog-body').firstElementChild, head);
  assert.ok(dlg.querySelector('.dlg-head [data-act="close"]'));
  assert.equal(dlg.querySelectorAll('h2').length, 1);
  assert.equal(dlg.querySelectorAll('.stale-image').length, 1);
  dlg.close();
});

test('classesText names the classes of a side, the most common first, and counts the rest', () => {
  assert.equal(classesText([]), 'no annotation');
  assert.equal(classesText([{ label: 'person', count: 2 }, { label: 'car', count: 1 }]), '2 person, 1 car');
  const many = Array.from({ length: MAX_CLASSES + 2 }, (_, k) => ({ label: `c${k}`, count: 1 }));
  assert.match(classesText(many), /, \+2 more$/);
  setMessages(pt, 'pt');
  assert.equal(classesText([]), 'sem anotação');
  setMessages(en, 'en');
});

test('a row whose labels changed shows its classes in the version and now', () => {
  const edited = { ...IMAGES[0], version: [{ label: 'person', count: 2 }], now: [{ label: 'airplane', count: 1 }] };
  const row = changeRow(7, edited);
  assert.deepEqual([...row.querySelectorAll('.stale-compare > span')].map((x) => x.textContent),
    ['In the version: 2 person', 'Now: 1 airplane']);
  const moved = { ...edited, now: edited.version };
  assert.match(compareLine(moved).textContent, /the same classes, with other shapes or values/);
  const removed = { ...edited, now: [] };
  assert.match(compareLine(removed).textContent, /Now: no annotation/);
  assert.equal(compareLine(IMAGES[1]), null, 'an excluded image has nothing to compare');
  assert.equal(changeRow(7, IMAGES[1]).querySelector('.stale-compare'), null);
});
