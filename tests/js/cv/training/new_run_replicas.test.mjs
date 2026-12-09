import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { REPLICAS, drawReplicas, presetReplicas, readReplicas, replicaFields } = await import('../../../../src/activelabel/web/static/js/cv/training/new_run_replicas.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

test('readReplicas: the seeds follow the seed of the hyperparameters, inside the limits', () => {
  assert.deepEqual(readReplicas('3', 42), { seeds: [42, 43, 44] });
  assert.deepEqual(readReplicas(' 2 ', undefined), { seeds: [0, 1] });
  assert.match(readReplicas('1', 0).error, /2.*50/);
  assert.ok(readReplicas('', 0).error && readReplicas('2.5', 0).error && readReplicas(String(REPLICAS.max + 1), 0).error);
  assert.match(readReplicas('5', REPLICAS.seedMax).error, /2,147,483,643/);
});

test('replicaFields and drawReplicas: typing keeps the text and tells the dialog; the seeds or the problem are said', () => {
  let changes = 0;
  const fm = { st: { replicas: '5' }, onChange: () => { changes += 1; } };
  const box = replicaFields(fm);
  assert.ok(box.hidden);
  const input = box.querySelector('#tr-replicas');
  assert.equal(input.value, '5');
  input.value = '4';
  input.dispatchEvent(new Event('input'));
  assert.equal(fm.st.replicas, '4');
  assert.equal(changes, 1);
  drawReplicas(fm, readReplicas('4', 10));
  assert.match(fm.replicaSeeds.textContent, /10 to 13/);
  assert.equal(fm.replicaErr.textContent, '');
  drawReplicas(fm, readReplicas('0', 10));
  assert.equal(fm.replicaSeeds.textContent, '');
  assert.ok(fm.replicaErr.textContent);
});

test('presetReplicas: the number asked, the seeds of repeated replicas, else the default', () => {
  assert.equal(presetReplicas(null), String(REPLICAS.preset));
  assert.equal(presetReplicas({ replicas: 7 }), '7');
  assert.equal(presetReplicas({ grid: { seed: [1, 2, 3] } }), '3');
  assert.equal(presetReplicas({ grid: { lr: [0.1] } }), String(REPLICAS.preset));
});
