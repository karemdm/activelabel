import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { differencePanel, differenceText, readPair, signed } = await import('../../../../src/activelabel/web/static/js/cv/models/compare_difference.js');
const read = (lang) => JSON.parse(readFileSync(new URL(`../../../../src/activelabel/i18n/${lang}.json`, import.meta.url), 'utf8'));
const pt = read('pt');
const en = read('en');

/** The answer of the server for the seed's classification runs #1 and #2 (checked by hand and with scipy). */
const SEED = { a: 1, b: 2, metric: 'accuracy', discordant: { b_only: 1, a_only: 1, floor: 6, p_value: 1.0 }, verdict: 'no_clear_difference', blocked: false, lower: false,
  difference: { value: 0, low: -0.375, high: 0.375, level: 0.95, resamples: 200, discarded: 0, seed: 0, images: 8 } };
const names = { a: '#1', b: '#2' };

test('signed: the sign of a difference is always written', () => {
  setMessages(en, 'en');
  assert.equal(signed(0.125), '+0.125');
  assert.equal(signed(-0.25), '−0.250');
  assert.equal(signed(0), '0.000');
});

test('differenceText: no clear difference, with the interval and McNemar, in pt and en', () => {
  setMessages(pt, 'pt');
  const said = differenceText(SEED, names);
  assert.equal(said.kind, 'none');
  assert.equal(said.verdict, '#2 e #1: sem diferença clara com estas imagens.');
  assert.deepEqual(said.details, [
    'Diferença (Acurácia, #2 − #1): 0,000 (IC 95 %: −0,375 a +0,375).',
    'Imagens que só #2 acertou: 1; só #1: 1. Teste de McNemar: p = 1,000.',
  ]);
  setMessages(en, 'en');
  assert.equal(differenceText(SEED, names).verdict, '#2 and #1: no clear difference with these images.');
});

test('differenceText: better, worse, held back and the reasons without a verdict', () => {
  setMessages(en, 'en');
  const better = { ...SEED, verdict: 'better', difference: { ...SEED.difference, value: 0.5, low: 0.3, high: 0.7 }, discordant: { b_only: 20, a_only: 0, floor: 6, p_value: 2 / 2 ** 20 } };
  assert.deepEqual([differenceText(better, names).kind, differenceText(better, names).verdict], ['better', '#2 is better than #1.']);
  assert.match(differenceText(better, names).details[1], /p = < 0\.001/);
  assert.equal(differenceText({ ...better, verdict: 'worse' }, names).verdict, '#2 is worse than #1.');
  const held = { ...better, verdict: 'no_clear_difference', blocked: true, discordant: { b_only: 5, a_only: 0, floor: 6, p_value: 0.0625 } };
  assert.match(differenceText(held, names).details[2], /only 5 images had a different result \(at least 6/);
  for (const reason of ['too_small', 'no_stats', 'other_data', 'other_metric']) {
    const said = differenceText({ a: 1, b: 2, verdict: 'unavailable', reason }, names);
    assert.equal(said.kind, 'unavailable');
    assert.equal(said.verdict, en[`cmpd.reason_${reason}`].replace('{b}', '#2').replace('{a}', '#1'));
  }
  assert.equal(differenceText(null, names).verdict, en['cmpd.reason_no_stats'].replace('{b}', '#2').replace('{a}', '#1'));
});

test('differencePanel: one line per column after the first, a column without an address says why', () => {
  setMessages(en, 'en');
  assert.equal(differencePanel({ cols: [{ n: 1 }], nameOf: (c) => `#${c.n}`, urlOf: () => null }), null);
  const panel = differencePanel({ cols: [{ n: 1 }, { n: 2 }, { n: 3 }], nameOf: (c) => `#${c.n}`, urlOf: () => null });
  assert.equal(panel.querySelector('h4').textContent, en['cmpd.title']);
  assert.equal(panel.querySelector('.tr-note').textContent, en['cmpd.help'].replace('{a}', '#1'));
  const rows = [...panel.querySelectorAll('.cmpd-row')];
  assert.equal(rows.length, 2);
  assert.match(rows[1].textContent, /^#3 and #1: the result of each test image is missing/);
});

test('readPair: reads an address once and tries a failed read again', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response(JSON.stringify(SEED), { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  const first = await readPair('/projects/2/runs/1/paired/2');
  await readPair('/projects/2/runs/1/paired/2');
  assert.equal(first.verdict, 'no_clear_difference');
  assert.equal(calls, 1);
  globalThis.fetch = async () => { calls += 1; throw new Error('offline'); };
  assert.equal(await readPair('/projects/2/runs/1/paired/3'), null);
  assert.equal(await readPair('/projects/2/runs/1/paired/3'), null);
  assert.equal(calls, 3);
});
