import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { pairedComparison, pairedPanel, pText, seedsNeeded, verdictText } = await import('../../../../src/activelabel/web/static/js/cv/models/paired.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const rep = (seeds, values, test = null) => ({
  seeds,
  val: { accuracy: { values } },
  test: test ? { accuracy: { values: test } } : {},
});
const A = rep([0, 1, 2, 3, 4, 5], [0.80, 0.82, 0.81, 0.79, 0.83, 0.80], [0.7, 0.7, 0.7, 0.7, 0.7, 0.7]);
const B = rep([5, 4, 3, 2, 1, 0], [0.85, 0.88, 0.84, 0.86, 0.87, 0.85], [0.71, 0.69, 0.7, 0.72, 0.68, 0.7]);

test('pairedComparison: pairs the values by seed, whatever their order, and corrects by Holm', () => {
  const cmp = pairedComparison(A, B);
  assert.equal(cmp.rows.length, 2);
  const val = cmp.rows[0];
  // seed 0: 0.85 − 0.80, seed 1: 0.87 − 0.82 … seed 5: 0.85 − 0.80
  assert.ok(Math.abs(val.mean - 0.05) < 1e-9);
  assert.equal(val.n, 6);
  assert.ok(val.significant && val.pT < 0.05);
  assert.equal(cmp.rows[1].significant, false);
  // 6 seeds: 2 / 64 = 0.03125, but Holm over the 2 rows doubles it past 5 %; 7 seeds are needed
  assert.ok(Math.abs(cmp.minP - 0.0625) < 1e-12);
  assert.equal(cmp.need, 7);
  const one = pairedComparison(rep(A.seeds, A.val.accuracy.values), rep(B.seeds, B.val.accuracy.values));
  assert.ok(one.minP < 0.05);
  assert.equal(one.need, 6);
});

test('seedsNeeded: the seeds for 2 / 2^n times the rows to fall under 5 %', () => {
  assert.equal(seedsNeeded(1), 6);
  assert.equal(seedsNeeded(2), 7);
  assert.equal(seedsNeeded(6), 8);
});

test('pairedComparison: refuses runs whose seeds differ', () => {
  assert.equal(pairedComparison(A, rep([0, 1, 2, 3, 4, 9], [1, 1, 1, 1, 1, 1])).error, 'seeds');
  assert.equal(pairedComparison(A, rep([0, 1], [1, 1])).error, 'seeds');
});

test('pText and verdictText: never "no effect", only significant or not', () => {
  assert.equal(pText(null), '—');
  assert.equal(pText(0.0001), '< 0.001');
  assert.equal(pText(0.0421), '0.042');
  assert.equal(verdictText({ pT: null }), '—');
  assert.equal(verdictText({ pT: 0.01, significant: true }), 'Significant difference');
  assert.match(verdictText({ pT: 0.3, significant: false }), /not significant/);
});

test('pairedPanel: only for two replicas runs; warns on mismatched or few seeds', () => {
  const head = (c) => [`#${c.n}`, Object.assign(document.createElement('span'), { textContent: 'ResNet' })];
  const of = (c) => c.results;
  assert.equal(pairedPanel([{ n: 1, results: { replicas: A } }], of, head), null);
  assert.equal(pairedPanel([{ n: 1, results: {} }, { n: 2, results: { replicas: B } }], of, head), null);
  const panel = pairedPanel([{ n: 1, results: { replicas: A } }, { n: 2, results: { replicas: B } }], of, head);
  assert.equal(panel.querySelectorAll('tbody tr').length, 2);
  assert.ok(panel.textContent.includes('#2 ResNet minus #1 ResNet'));
  assert.ok(panel.querySelector('tbody tr').classList.contains('pc-significant'));
  const few = pairedPanel([{ n: 1, results: { replicas: rep([0, 1, 2], [1, 2, 3]) } }, { n: 2, results: { replicas: rep([0, 1, 2], [2, 3, 5]) } }], of, head);
  assert.match(few.textContent, /With 3 seeds, the Wilcoxon test corrected by Holm .* at least 6 seeds/);
  assert.match(panel.textContent, /With 6 seeds, .* at least 7 seeds/);
  const differ = pairedPanel([{ n: 1, results: { replicas: A } }, { n: 2, results: { replicas: rep([7], [1]) } }], of, head);
  assert.match(differ.textContent, /not trained on the same seeds/);
});
