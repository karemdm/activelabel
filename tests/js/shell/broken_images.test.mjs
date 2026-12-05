import test from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, messages } from '../helpers/load-app.mjs';
import { setMessages } from '../../../src/activelabel/web/static/js/shell/i18n.js';
import { el } from '../../../src/activelabel/web/static/js/shell/dom.js';
import {
  isProjectImage, brokenImage, failureReason, replaceBroken, watchBrokenImages,
} from '../../../src/activelabel/web/static/js/shell/broken_images.js';

await loadApp('pt');
const pt = messages('pt');
const MISSING = { code: 'image_file_missing', detail: 'gone', params: { name: 'a.png' } };

/** Answers every fetch with `status` and `body` (JSON). */
function stubFetch(status, body) {
  globalThis.fetch = async () => ({ ok: status < 400, status, json: async () => body });
}

test('only the thumb and file routes of a project image count', () => {
  assert.equal(isProjectImage(el('img', { src: '/api/projects/3/images/abc/thumb' })), true);
  assert.equal(isProjectImage(el('img', { src: '/api/projects/3/images/abc/file' })), true);
  assert.equal(isProjectImage(el('img', { src: '/api/projects/3/images/abc/labels' })), false);
  assert.equal(isProjectImage(el('img', { src: '/static/logo.png' })), false);
  assert.equal(isProjectImage(el('span')), false);
});

test('the placeholder keeps the image classes and shows the translated label', () => {
  setMessages(pt, 'pt');
  const box = brokenImage(el('img', { class: 'vclip-thumb' }));
  assert.equal(box.className, 'img-missing vclip-thumb');
  assert.equal(box.textContent, pt['grid.image_unavailable']);
  assert.equal(box.getAttribute('role'), 'img');
});

test('the reason is the translated error of the server answer, empty when the image loads or the server is down', async () => {
  setMessages(pt, 'pt');
  stubFetch(404, MISSING);
  assert.equal(await failureReason('/api/projects/1/images/x/thumb'), pt['error.image_file_missing'].replace('{name}', 'a.png'));
  stubFetch(200, null);
  assert.equal(await failureReason('/api/projects/1/images/x/thumb'), '');
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  assert.equal(await failureReason('/api/projects/1/images/x/thumb'), '');
});

test('a project image that fails to load is replaced by the placeholder with the reason as tooltip', async () => {
  setMessages(pt, 'pt');
  stubFetch(404, MISSING);
  const img = el('img', { src: '/api/projects/1/images/x/thumb' });
  const card = el('div', null, img);
  const box = await replaceBroken(img);
  assert.equal(card.firstChild, box);
  assert.match(box.title, /a\.png/);
  assert.equal(box.getAttribute('aria-label'), box.title);
});

test('the watcher reacts to the error of project images only', async () => {
  setMessages(pt, 'pt');
  stubFetch(404, MISSING);
  const root = el('div', null, el('img', { src: '/api/projects/1/images/x/thumb' }), el('img', { src: '/static/logo.png' }));
  watchBrokenImages(root);
  for (const img of [...root.querySelectorAll('img')]) img.dispatchEvent(new window.Event('error'));
  assert.equal(root.querySelectorAll('.img-missing').length, 1);
  assert.equal(root.querySelectorAll('img').length, 1);
});
