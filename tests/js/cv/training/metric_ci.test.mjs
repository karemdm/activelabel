import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const m = await import('../../../../src/activelabel/web/static/js/cv/training/metric_ci.js');
const { ciNote, ciOf, ciText } = m;
const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
setMessages(pt, 'pt');

const CI = { metric: 'map50', level: 0.95, low: 0.61, high: 0.7, resamples: 200, discarded: 0, images: 30 };

test('the interval belongs to its metric; a result without one has none', () => {
  assert.equal(ciOf({ ci: CI }, 'map50'), CI);
  assert.equal(ciOf({ ci: CI }, 'map50_95'), null);
  assert.equal(ciOf({}, 'map50'), null);
  assert.equal(ciOf(null, 'map50'), null);
  assert.equal(ciOf({ ci: { metric: 'map50' } }, 'map50'), null);
});

test('an interval per metric (#4235): `cis` first, then the test metric of `ci`', () => {
  const own = { low: 0.6, high: 0.8, resamples: 200, images: 16, part: 'val' };
  assert.equal(ciOf({ cis: { macro_f1: own }, ci: CI }, 'macro_f1'), own);
  assert.equal(ciOf({ cis: { macro_f1: own }, ci: CI }, 'map50'), CI);
  assert.equal(ciOf({ cis: { macro_f1: { low: null } } }, 'macro_f1'), null);
  assert.match(ciNote(own), /^Intervalo de confiança por bootstrap: as 16 imagens de validação sorteadas de novo 200 vezes/);
});

test('every validation metric of a classification, mAP and mIoU read with their interval and n (#4235)', () => {
  const val = { accuracy: 0.75, macro_f1: 0.756, images: 16, cis: { macro_f1: { low: 0.52, high: 0.93, resamples: 200, images: 16, part: 'val' } } };
  const f1 = m.partReading(val, 'macro_f1');
  assert.deepEqual([f1.interval, f1.low, f1.high, f1.n], ['bootstrap', 0.52, 0.93, 16]);
  assert.match(m.readingNode(f1).textContent, /^0,756 \(0,520 a 0,930\) n 16/);
  assert.match(m.readingNode(f1).getAttribute('title'), /16 imagens de validação/);
  const det = m.partReading({ map50: 0.61, map50_95: 0.4, images: 30, cis: { map50: { low: 0.5, high: 0.7 }, map50_95: { low: 0.3, high: 0.5 } } }, 'map50_95');
  assert.deepEqual([det.interval, det.low, det.high], ['bootstrap', 0.3, 0.5]);
  const seg = m.partReading({ miou: 0.55, images: 6, cis: { miou: { low: 0.4, high: 0.7 } } }, 'miou');
  assert.deepEqual([seg.interval, seg.short], ['bootstrap', true]);
  assert.match(m.readingText(seg), /^Dados insuficientes \(n 6\) · 0,550 \(0,400 a 0,700\)/);
  const steady = m.partReading({ macro_f1: 1, images: 24, cis: { macro_f1: { low: 0.86, high: 1, bound: 'wilson' } } }, 'macro_f1');
  assert.deepEqual([steady.interval, steady.low], ['wilson', 0.86]);
});

test('the texts in Portuguese, with the decimal comma', () => {
  assert.equal(ciText(CI), 'IC 95%: 0,610–0,700');
  assert.match(ciNote(CI), /^Intervalo de confiança por bootstrap: as 30 imagens de teste sorteadas de novo 200 vezes/);
  assert.doesNotMatch(ciNote(CI), /descartad/);
  assert.match(ciNote({ ...CI, discarded: 1 }), /1 sorteio sem alguma das classes \(ou alvos\) do teste foi descartado\.$/);
});

test('the Wilson interval of a share, as the server gives it', () => {
  const w = m.wilson(0.75, 24);
  assert.ok(Math.abs(w.low - 0.5509) < 1e-3 && Math.abs(w.high - 0.8803) < 1e-3);
  assert.equal(m.wilson(0, 8).low, 0);
  assert.equal(m.wilson(1, 8).high, 1);
});

test('the n of a part: its images, else the sum of its confusion matrix', () => {
  assert.equal(m.partImages({ images: 8 }), 8);
  assert.equal(m.partImages({ confusion_matrix: [[2, 1], [0, 3]] }), 6);
  assert.equal(m.partImages({}), null);
  assert.equal(m.partImages({ miou: 0.5, pixel_accuracy: 0.9, confusion_matrix: [[900, 5], [3, 92]] }), null, 'a pixel matrix gives no n');
});

test('an accuracy gets a Wilson interval, a recorded bootstrap wins, a macro F1 has only its n', () => {
  const acc = m.partReading({ accuracy: 0.75, confusion_matrix: [[12, 0], [6, 6]] }, 'accuracy');
  assert.equal(acc.interval, 'wilson');
  assert.equal(acc.n, 24);
  assert.equal(acc.short, false);
  const boot = m.partReading({ accuracy: 0.875, images: 8, ci: { metric: 'accuracy', low: 0.625, high: 1, resamples: 200, images: 8 } }, 'accuracy');
  assert.deepEqual([boot.interval, boot.low, boot.high, boot.short], ['bootstrap', 0.625, 1, true]);
  const f1 = m.partReading({ macro_f1: 0.7, images: 30 }, 'macro_f1');
  assert.deepEqual([f1.interval, f1.low], [null, null]);
  assert.equal(m.partReading({}, 'accuracy'), null);
});

test('above the floor: the value, its interval and n', () => {
  const node = m.readingNode(m.readingOf(0.78, 24, { metric: 'accuracy' }));
  assert.match(node.textContent, /^0,780 \(0,\d{3} a 0,\d{3}\) n 24/);
  assert.match(node.getAttribute('title'), /Wilson/);
  assert.equal(m.readingNode(null), '—');
});

test('under the floor: "Dados insuficientes (n 8)" first, the value and its interval still beside it, the floor in the tooltip', () => {
  const r = m.readingOf(0, 8, { metric: 'accuracy' });
  const node = m.readingNode(r);
  assert.equal(node.dataset.short, 'true');
  assert.equal(node.querySelector('.ci-short').textContent, 'Dados insuficientes (n 8)');
  assert.match(node.querySelector('.ci-grey').textContent, /^0,000 \(0,000 a 0,3\d\d\)$/);
  assert.match(node.getAttribute('title'), /Abaixo de 10 imagens/);
  assert.match(m.readingText(r), /^Dados insuficientes \(n 8\) · 0,000/);
});

test('a class: the recall is a share of its support, the precision of what the model gave it, the F1 only n', () => {
  const row = { precision: 0.5, recall: 1, f1: 0.667, support: 4 };
  assert.equal(m.classReading(row, 'recall').interval, 'wilson');
  assert.equal(m.classReading(row, 'precision').interval, 'wilson');
  assert.equal(m.classReading(row, 'f1').interval, null);
  assert.equal(m.classReading(row, 'f1').short, true);
  const node = m.readingNode(m.classReading({ ...row, support: 40 }, 'recall'), { n: false });
  assert.equal(node.querySelector('.ci-n'), null);
});
