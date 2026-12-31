import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { revertable, revertLines, undoneText, revertToast, undoRevert, revertImages } = await import('../../../../src/activelabel/web/static/js/cv/datasets/stale_revert.js');

const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const IMAGES = [
  { id: 'a', name: 'a.jpg', kind: 'changed_images', revision: 'ra' },
  { id: 'b', name: 'b.jpg', kind: 'removed', revision: 'rb' },
  { id: 'c', name: 'c.jpg', kind: 'excluded', revision: 'rc' },
  { id: 'd', name: 'd.jpg', kind: 'restored', revision: 'rd' },
  { id: 'e', name: 'e.jpg', kind: 'outside', revision: 're' },
];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const tick = () => new Promise((r) => setTimeout(r, 0));

test('a new image has nothing to revert', () => {
  assert.deepEqual(revertable(IMAGES).map((x) => x.id), ['a', 'b', 'c', 'd']);
});

test('the confirmation says what happens to the images, one line per way', () => {
  assert.deepEqual(revertLines(revertable(IMAGES)), [
    '2 images get the annotation of the version back', '1 excluded image is restored', '1 restored image is excluded again',
  ]);
  assert.deepEqual(revertLines([IMAGES[0]]), ['1 image gets the annotation of the version back']);
});

test('the undo says how many came back and how many were kept, as the CL', () => {
  assert.equal(undoneText({ undone: 3, kept: 0 }), '3 images are back as before.');
  assert.equal(undoneText({ undone: 1, kept: 2 }), '1 image is back as before. 2 changed since and were kept.');
});

test('the toast has Undo only when something changed', () => {
  const step = { projectId: 7 };
  assert.equal(revertToast(step, 2, { labels: 0, restored: 0, excluded: 0, undo: '' }, () => {}), en['ds.revert_nothing']);
  const node = revertToast(step, 2, { labels: 2, restored: 1, excluded: 0, undo: 'tok' }, () => {});
  assert.match(node.textContent, /^3 images are back as in version 2\./);
  assert.equal(node.querySelector('[data-act="undo"]').textContent, en['bulk.undo']);
});

test('Undo sends the token, says how it went and reads the list again', async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push([String(url), JSON.parse(init.body)]); return json({ undone: 2, kept: 1 }); };
  let done = 0;
  const button = document.createElement('button');
  await undoRevert({ projectId: 7 }, 'tok', button, () => { done += 1; });
  assert.deepEqual(sent, [['/api/projects/7/datasets/revert/undo', { token: 'tok' }]]);
  assert.equal(done, 1);
  assert.match(document.getElementById('toasts').textContent, /2 images are back as before\. 1 changed since and was kept\./);
  globalThis.fetch = async () => json({ detail: 'x', code: 'undo_not_found' }, 404);
  await undoRevert({ projectId: 7 }, 'tok', button, () => { done += 1; });
  assert.equal(button.disabled, false, 'a failed undo can be tried again');
  assert.equal(done, 1);
});

test('the revert asks first, saying how many images change, then sends the ids and the revisions read', async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push([String(url), JSON.parse(init.body)]); return json({ labels: 2, restored: 1, excluded: 1, unchanged: 0, backup: 'b', undo: 'tok' }); };
  let done = 0;
  const asked = revertImages({ projectId: 7 }, 3, IMAGES, () => { done += 1; });
  await tick();
  const dlg = document.querySelector('dialog[open]');
  assert.equal(dlg.querySelector('h2').textContent, 'Revert to version 3?');
  assert.match(dlg.textContent, /4 images will change to be as in version 3\./);
  assert.match(dlg.textContent, /1 restored image is excluded again/);
  const confirm = [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Revert 4 images');
  confirm.click();
  assert.equal(await asked, true);
  assert.deepEqual(sent, [['/api/projects/7/datasets/3/revert', { ids: ['a', 'b', 'c', 'd'], revisions: { a: 'ra', b: 'rb', c: 'rc', d: 'rd' } }]]);
  assert.equal(done, 1);
});

test('a cancelled revert sends nothing; a refused one says why and reads the list again', async () => {
  const sent = [];
  globalThis.fetch = async (url) => { sent.push(String(url)); return json({ detail: 'changed', code: 'revert_conflicts', params: { count: 1 } }, 409); };
  let done = 0;
  const cancelled = revertImages({ projectId: 7 }, 3, [IMAGES[0]], () => { done += 1; });
  await tick();
  document.querySelector('dialog[open] [data-leave], dialog[open] .form-actions .btn').click();
  assert.equal(await cancelled, false);
  assert.deepEqual(sent, []);
  const refused = revertImages({ projectId: 7 }, 3, [IMAGES[0]], () => { done += 1; });
  await tick();
  [...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === 'Revert 1 image').click();
  assert.equal(await refused, false);
  assert.equal(done, 1);
  assert.equal(await revertImages({ projectId: 7 }, 3, [IMAGES[4]], () => {}), false, 'only new images: nothing to ask');
});
