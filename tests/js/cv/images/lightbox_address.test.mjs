import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/3?lang=pt#images' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { if (this.hasAttribute('open')) { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); } };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { imageInSearch, withImageParam } = await import('../../../../src/activelabel/web/static/js/cv/images/lightbox_address.js');
const { openLightbox, lightboxIsOpen } = await import('../../../../src/activelabel/web/static/js/cv/images/lightbox.js');

setMessages({ 'lightbox.position': '{n} of {total}', 'lightbox.prev': 'Previous', 'lightbox.next': 'Next', 'lightbox.analyze': 'Analyze in Curation', 'lightbox.not_analyzed': 'Not analyzed yet.', 'lightbox.issues': 'Problems' }, 'en');
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [], revision: 'r', tags: [] }) });
const images = (n) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, name: `img${i}.png`, issues: [] }));
const where = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const box = () => document.querySelector('dialog.lightbox');

test('the address helpers read and set the image and keep the other parameters', () => {
  assert.equal(imageInSearch('?lang=pt&image=a1'), 'a1');
  assert.equal(imageInSearch(''), '');
  assert.equal(withImageParam('http://localhost/p/3?lang=pt#images', 'a1'), '/p/3?lang=pt&image=a1#images');
  assert.equal(withImageParam('http://localhost/p/3?lang=pt&image=a1#images', ''), '/p/3?lang=pt#images');
});

test('a gallery lightbox puts the image in the address, follows the arrows in the same entry and Back closes it', async () => {
  const before = window.history.length;
  openLightbox(3, images(3), 0, { gallery: true });
  assert.equal(where(), '/projects/3?lang=pt&image=i0#images');
  assert.equal(window.history.length, before + 1);
  box().querySelector('[data-nav="next"]').click();
  assert.equal(where(), '/projects/3?lang=pt&image=i1#images');
  assert.equal(window.history.length, before + 1);   // moving between images adds no Back stop
  window.history.back();
  await until(() => !lightboxIsOpen() && !window.location.search.includes('image='));   // the address follows Back a turn after the window closes
  assert.equal(where(), '/projects/3?lang=pt#images');
});

test('closing the window goes back over its entry, and an address opened by F5 just loses the parameter', async () => {
  openLightbox(3, images(2), 0, { gallery: true });
  box().close();
  await until(() => !window.location.search.includes('image='));
  assert.equal(where(), '/projects/3?lang=pt#images');
  window.history.replaceState(null, '', '/projects/3?lang=pt&image=i1#images');   // F5 or a shared link
  const length = window.history.length;
  openLightbox(3, images(2), 1, { gallery: true });
  assert.equal(window.history.length, length);
  box().close();
  assert.equal(where(), '/projects/3?lang=pt#images');
});

test('an image not analyzed links to Curation only in the gallery', () => {
  openLightbox(3, images(1), 0, { gallery: true });
  assert.equal(box().querySelector('[data-action="analyze"]').getAttribute('href'), '#curation');
  box().close();
  openLightbox(3, images(1), 0);
  assert.equal(box().querySelector('[data-action="analyze"]'), null);
  box().close();
});
