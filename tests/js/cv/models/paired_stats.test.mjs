import test from 'node:test';
import assert from 'node:assert/strict';

const { betaFraction, holm, incompleteBeta, logGamma, pairedT, ranks, t95, tPValue, wilcoxon } = await import('../../../../src/activelabel/web/static/js/cv/models/paired_stats.js');

const close = (a, b, tol = 1e-4) => assert.ok(Math.abs(a - b) < tol, `${a} != ${b}`);

test('t95 and logGamma: table values, the normal beyond 30, Γ(5) = 24', () => {
  assert.equal(t95(1), 12.706);
  assert.equal(t95(40), 1.96);
  close(Math.exp(logGamma(5)), 24, 1e-8);
  assert.ok(Number.isFinite(betaFraction(2, 3, 0.4)));
});

test('incompleteBeta: bounds and known values', () => {
  assert.equal(incompleteBeta(0, 2, 3), 0);
  assert.equal(incompleteBeta(1, 2, 3), 1);
  close(incompleteBeta(0.5, 1, 1), 0.5);
  close(incompleteBeta(0.3, 2, 2), 0.216);   // 3x² − 2x³
  close(incompleteBeta(0.9, 2, 2), 0.972);
});

test('tPValue: Student t two-sided p-values', () => {
  close(tPValue(2.776, 4), 0.05, 1e-3);
  close(tPValue(12.706, 1), 0.05, 1e-3);
  close(tPValue(0, 5), 1);
  assert.equal(tPValue(Infinity, 3), 0);
});

test('pairedT: mean difference, interval and p (as scipy.stats.ttest_1samp)', () => {
  const r = pairedT([0.01, 0.02, 0.015, 0.03, 0.025]);
  close(r.mean, 0.02);
  close(r.p, 0.0048127, 1e-6);
  assert.ok(r.low > 0 && r.high > r.mean);
  assert.deepEqual(pairedT([0.1]), { n: 1, mean: 0.1, low: null, high: null, p: null });
  assert.equal(pairedT([0, 0, 0]).p, 1);
  assert.equal(pairedT([0.1, 0.1]).p, 0);
  assert.equal(pairedT([]).mean, null);
});

test('ranks: ties take their mean rank', () => {
  assert.deepEqual(ranks([3, 1, 3, 2]), [3.5, 1, 3.5, 2]);
});

test('wilcoxon: exact two-sided p, zeros left out, the smallest p of n differences', () => {
  const all = wilcoxon([1, 2, 3, 4, 5, 6]);
  close(all.p, 0.03125);   // 2 / 2^6
  close(all.minP, 0.03125);
  close(wilcoxon([1, -2, 3, 4, 5]).p, 0.1875);   // scipy.stats.wilcoxon, exact
  assert.equal(wilcoxon([0, 1, 2]).n, 2);
  assert.deepEqual(wilcoxon([0, 0]), { n: 0, p: null, minP: null });
  close(wilcoxon([1, 1, -1, 2]).p, 0.5);   // ties: ranks 2, 2, 2, 4; W+ = 8 of 10
});

test('holm: step-down adjustment, monotone, nulls kept', () => {
  assert.deepEqual(holm([0.01, 0.04, null, 0.03]), [0.03, 0.06, null, 0.06]);
  assert.deepEqual(holm([0.5, 0.9]), [1, 1]);
});
