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
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { openLightbox } = await import('../../../../src/activelabel/web/static/js/cv/images/lightbox.js');

const images = (n) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, name: `img${i}.png`, issues: [] }));

test('#3573: the window of a regression project has a field for each target, and asks for no annotations', async () => {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push(`${init && init.method || 'GET'} ${url}`);
    return { ok: true, status: 200, text: async () => JSON.stringify({ values: { brightness: 0.5 }, revision: 'r2' }) };
  };
  setMessages({ 'lightbox.values': 'Values', 'grid.value_enter': 'Enter {target}' }, 'en');
  let saved = 0;
  try {
    openLightbox(3, images(1), 0, { targets: ['brightness'], onValue: () => { saved += 1; } });
    const box = document.querySelector('dialog.lightbox');
    await tick();
    assert.deepEqual(asked, []);
    assert.equal(box.querySelector('.lightbox-side h3').textContent, 'Values');
    const button = box.querySelector('.value-btn.is-empty');
    assert.equal(button.textContent, 'Enter brightness');
    button.click();
    const field = box.querySelector('.value-input');
    field.value = '0.5';
    field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick(); await tick();
    assert.deepEqual(asked, ['PUT /api/projects/3/images/i0/values']);
    assert.equal(saved, 1);
    box.close();
  } finally { globalThis.fetch = real; }
});
