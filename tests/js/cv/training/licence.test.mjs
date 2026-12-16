import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { openLicence } = await import('../../../../src/activelabel/web/static/js/cv/training/licence.js');

setMessages({
  'tr.licence_accept': 'Accept', 'tr.licence_title': '{name} for {package}', 'tr.licence_confirm': 'I accept {name}',
  'tr.licence_link': 'Read {name}', 'tr.licence_accepted': '{name} accepted for {family}', 'tr.family.ultralytics': 'Ultralytics',
}, 'en');

const licence = { id: 'ultralytics', name: 'AGPL-3.0', package: 'ultralytics', url: 'https://example.org/agpl' };

test('openLicence: Accept stays off until the box is ticked, then posts the acceptance and hands the saved licence back', async () => {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'ultralytics', accepted: true }) };
  };
  try {
    let saved = null;
    openLicence(licence, (value) => { saved = value; });
    const dlg = document.querySelector('dialog');
    assert.ok(dlg.hasAttribute('open'));
    const accept = dlg.querySelector('button[type="submit"]');
    assert.equal(accept.disabled, true);
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 0, 'nothing is sent without the confirmation');
    const check = dlg.querySelector('#lic-confirm');
    check.checked = true;
    check.dispatchEvent(new window.Event('change'));
    assert.equal(accept.disabled, false);
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(calls, [{ url: '/api/training/licences/ultralytics/accept', method: 'POST', body: { accept: true } }]);
    assert.deepEqual(saved, { id: 'ultralytics', accepted: true });
    assert.equal(document.querySelector('dialog'), null, 'the dialog is gone once accepted');
  } finally {
    globalThis.fetch = real;
  }
});

test('openLicence: the title names the licence (with a non-breaking hyphen) and the link points at its text', () => {
  openLicence(licence, () => {});
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.querySelector('h2').textContent, 'AGPL\u20113.0 for Ultralytics');
  assert.equal(dlg.querySelector('a').getAttribute('href'), 'https://example.org/agpl');
  dlg.close();
});
