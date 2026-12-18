import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const JS = '../../../../src/activelabel/web/static/js/';


const { repeatButton, replicasButton } = await import(JS + 'cv/training/training_actions.js');

const state = { projectId: 5, ctx: { weightless: new Set() }, modelOf: () => undefined, load: async () => {} };

test('repeatButton: the button of a run opens the new-run dialog filled with it', () => {
  const button = repeatButton(state, { number: 3 });
  assert.equal(button.dataset.act, 'again');
  assert.equal(button.textContent, 'Repeat');
});

test('replicasButton: only a finished single run offers to repeat with several seeds', () => {
  assert.equal(replicasButton(state, { number: 3, status: 'running', mode: 'single' }), null);
  assert.equal(replicasButton(state, { number: 3, status: 'done', mode: 'grid' }), null);
  assert.equal(replicasButton(state, { number: 3, status: 'done', mode: 'single', config_error: 'broken' }), null);
  const button = replicasButton(state, { number: 3, status: 'done', mode: 'single' });
  assert.equal(button.dataset.act, 'replicas');
});
